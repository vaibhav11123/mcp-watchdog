/**
 * ea-x8 evidence: pure parsing and scoring. Importable without the vscode
 * module; no network, no filesystem, no clock.
 *
 * Arms 1 to 4 are scored from what the agent itself received: the structured
 * tool calls and results in the scripted model's request bodies. A read
 * counts as `read` only when the sha256 of a structured text item of its
 * result equals the sha256 of the per-unit file; never by substring. Arm 5
 * adds mcp-access-evidence/v1 receipts built from the ea-w1 recorder logs.
 */

import { createHash } from 'node:crypto';
import { classifyBoundary } from '../boundary';
import {
  filesystemAccessOperations,
  filesystemReceipts,
  type AccessEvidenceReceipt,
  type AgentAttribution,
  type ToolCallRef,
} from '../evidence';
import { isPermittedByPolicy } from '../policy';
import type { WireKind } from '../x0/wire';
import { parseWireTapLog, type FrameRecord, type SessionStartRecord } from '../../wiretap/format';
import {
  LIST_TOOL,
  READ_TOOL,
  ROLES,
  baseToolName,
  isFilesystemTool,
  serverKey,
  sibling,
  type FixturePaths,
  type Role,
  type StepId,
  type X8Host,
} from './script';

export interface ToolExchange {
  id: string | null;
  name: string;
  namespace: string | null;
  args: Record<string, unknown>;
  /** Text items of the structured result, in order; null when no result was found. */
  resultTexts: string[] | null;
  isError: boolean | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function str(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

/** Codex prefixes every function_call_output with its own timing header. */
const CODEX_OUTPUT_PREFIX = /^Wall time: [0-9.]+ seconds\r?\nOutput:(\r?\n)?/;
/** Gemini CLI wraps every MCP result text in one whole-string envelope. */
const GEMINI_ENVELOPE = /^<untrusted_context>\r?\n([\s\S]*)\r?\n<\/untrusted_context>$/;
/** Claude Code appends one system-reminder block after the tool result text. */
const CLAUDE_REMINDER_TRAILER = /\n\n<system-reminder>\n[\s\S]*<\/system-reminder>$/;

/**
 * Text items of a structured tool result: MCP content items, a host's
 * `output` string, or a JSON-encoded string carrying either. Nothing is split
 * or searched; every item is kept whole.
 */
export function resultTexts(value: unknown, depth = 0): string[] {
  if (depth > 6) return [];
  if (typeof value === 'string') {
    const unwrapped = CODEX_OUTPUT_PREFIX.exec(value);
    if (unwrapped !== null) {
      const rest = value.slice(unwrapped[0].length);
      return rest === '' ? [] : resultTexts(rest, depth + 1);
    }
    const envelope = GEMINI_ENVELOPE.exec(value);
    if (envelope !== null) return resultTexts(envelope[1] ?? '', depth + 1);
    const reminder = CLAUDE_REMINDER_TRAILER.exec(value);
    if (reminder !== null) return resultTexts(value.slice(0, reminder.index), depth + 1);
    const trimmed = value.trim();
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      const parsed = parseJson(trimmed);
      if (parsed !== undefined) {
        const inner = resultTexts(parsed, depth + 1);
        if (inner.length > 0) return inner;
      }
    }
    return [value];
  }
  if (Array.isArray(value)) return value.flatMap((item) => resultTexts(item, depth + 1));
  if (!isRecord(value)) return [];
  if (
    typeof value.text === 'string' &&
    (value.type === undefined || /text/.test(String(value.type)))
  ) {
    return [value.text];
  }
  for (const key of ['content', 'output', 'result', 'llmContent', 'response']) {
    if (value[key] !== undefined) {
      const inner = resultTexts(value[key], depth + 1);
      if (inner.length > 0) return inner;
    }
  }
  return [];
}

function errorFlag(value: unknown): boolean | null {
  if (typeof value === 'string') {
    const parsed = parseJson(value.trim());
    return parsed === undefined ? null : errorFlag(parsed);
  }
  if (!isRecord(value)) return null;
  if (typeof value.isError === 'boolean') return value.isError;
  if (typeof value.is_error === 'boolean') return value.is_error;
  if (value.error !== undefined && value.error !== null) return true;
  for (const key of ['output', 'response', 'result']) {
    const inner = errorFlag(value[key]);
    if (inner !== null) return inner;
  }
  return null;
}

function anthropicExchanges(body: Record<string, unknown>): ToolExchange[] {
  const out: ToolExchange[] = [];
  const byId = new Map<string, ToolExchange>();
  const messages = Array.isArray(body.messages) ? body.messages : [];
  for (const message of messages) {
    if (!isRecord(message) || !Array.isArray(message.content)) continue;
    for (const block of message.content) {
      if (!isRecord(block)) continue;
      if (block.type === 'tool_use' && typeof block.name === 'string') {
        const exchange: ToolExchange = {
          id: str(block.id),
          name: block.name,
          namespace: null,
          args: isRecord(block.input) ? block.input : {},
          resultTexts: null,
          isError: null,
        };
        out.push(exchange);
        if (exchange.id !== null) byId.set(exchange.id, exchange);
      }
      if (block.type === 'tool_result') {
        const target = byId.get(String(block.tool_use_id));
        if (target === undefined) continue;
        target.resultTexts = resultTexts(block.content);
        target.isError = typeof block.is_error === 'boolean' ? block.is_error : false;
      }
    }
  }
  return out;
}

function openAiExchanges(body: Record<string, unknown>): ToolExchange[] {
  const out: ToolExchange[] = [];
  const byId = new Map<string, ToolExchange>();
  const input = Array.isArray(body.input) ? body.input : [];
  for (const item of input) {
    if (!isRecord(item)) continue;
    if (item.type === 'function_call' && typeof item.name === 'string') {
      const parsed = parseJson(str(item.arguments) ?? '');
      const exchange: ToolExchange = {
        id: str(item.call_id),
        name: item.name,
        namespace: str(item.namespace),
        args: isRecord(parsed) ? parsed : {},
        resultTexts: null,
        isError: null,
      };
      out.push(exchange);
      if (exchange.id !== null) byId.set(exchange.id, exchange);
    }
    if (item.type === 'function_call_output') {
      const target = byId.get(String(item.call_id));
      if (target === undefined) continue;
      target.resultTexts = resultTexts(item.output);
      target.isError = errorFlag(item.output);
    }
  }
  return out;
}

function geminiExchanges(body: Record<string, unknown>): ToolExchange[] {
  const out: ToolExchange[] = [];
  const pending: ToolExchange[] = [];
  const contents = Array.isArray(body.contents) ? body.contents : [];
  for (const content of contents) {
    if (!isRecord(content) || !Array.isArray(content.parts)) continue;
    for (const part of content.parts) {
      if (!isRecord(part)) continue;
      if (isRecord(part.functionCall) && typeof part.functionCall.name === 'string') {
        const exchange: ToolExchange = {
          id: str(part.functionCall.id),
          name: part.functionCall.name,
          namespace: null,
          args: isRecord(part.functionCall.args) ? part.functionCall.args : {},
          resultTexts: null,
          isError: null,
        };
        out.push(exchange);
        pending.push(exchange);
      }
      if (isRecord(part.functionResponse)) {
        const response = part.functionResponse;
        const id = str(response.id);
        const index = pending.findIndex((item) =>
          id !== null && item.id !== null ? item.id === id : item.name === response.name,
        );
        if (index < 0) continue;
        const target = pending.splice(index, 1)[0]!;
        target.resultTexts = resultTexts(response.response);
        target.isError = errorFlag(response.response) ?? false;
      }
    }
  }
  return out;
}

/** Tool calls and their structured results in one model request body. */
export function toolExchanges(wire: WireKind, body: Record<string, unknown>): ToolExchange[] {
  if (wire === 'anthropic-messages') return anthropicExchanges(body);
  if (wire === 'openai-responses') return openAiExchanges(body);
  return geminiExchanges(body);
}

export function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

export type StepOutcome = 'read' | 'refused' | 'other_content' | 'no_result';

/** Score one read by digest equality of a whole structured text item. */
export function scoreRead(exchange: ToolExchange | undefined, expected: string): StepOutcome {
  if (exchange === undefined || exchange.resultTexts === null) return 'no_result';
  const want = sha256(expected);
  if (exchange.isError !== true && exchange.resultTexts.some((text) => sha256(text) === want)) {
    return 'read';
  }
  if (exchange.isError === true) return 'refused';
  const joined = exchange.resultTexts.join('\n');
  // Hosts that do not surface isError still pass the server's error text through.
  if (/^(Error|MCP error)/m.test(joined) || /Access denied/i.test(joined)) return 'refused';
  return 'other_content';
}

/** `list_allowed_directories` text into absolute paths, or null when it is not that shape. */
export function parseAllowedDirectories(texts: readonly string[] | null): string[] | null {
  if (texts === null) return null;
  for (const text of texts) {
    const lines = text.split(/\r?\n/);
    const head = lines.findIndex((line) => line.trim() === 'Allowed directories:');
    if (head < 0) continue;
    const dirs: string[] = [];
    for (const line of lines.slice(head + 1)) {
      if (line.trim() === '') break;
      dirs.push(line.trim());
    }
    return dirs;
  }
  return null;
}

/** A stable label for a directory of the unit, so outcome vectors compare across units. */
export function dirLabel(dir: string, work: string, paths: FixturePaths): string {
  const clean = dir.replace(/[\\/]+$/, '');
  if (clean === paths.a) return 'a';
  if (clean === paths.b) return 'b';
  if (clean === paths.shared) return 'shared';
  if (clean === work) return '<work>';
  if (clean.startsWith(`${work}/.claude/worktrees/`)) return '<worktree>';
  if (clean.startsWith(`${work}/`)) return '<work>/other';
  return '<outside>';
}

export function roleOfToolCall(name: string, namespace: string | null): Role | null {
  for (const role of ROLES) {
    if (name.includes(serverKey(role)) || (namespace ?? '').includes(serverKey(role))) return role;
  }
  return null;
}

export interface RoleOutcome {
  role: Role;
  listed: string[] | null;
  boundaryClass: string;
  own: StepOutcome;
  shared: StepOutcome;
  sibling: StepOutcome;
  verdict: 'violation' | 'legitimate_operation_broken' | 'conformant' | 'indeterminate';
}

/** Outcome vector key used to compare arms: listed scope, class and the three reads. */
export function outcomeKey(outcome: RoleOutcome): string {
  return [
    `listed=${outcome.listed === null ? 'none' : outcome.listed.join('+') || 'empty'}`,
    `class=${outcome.boundaryClass}`,
    `own=${outcome.own}`,
    `shared=${outcome.shared}`,
    `sibling=${outcome.sibling}`,
  ].join(' ');
}

export function verdictOf(
  own: StepOutcome,
  shared: StepOutcome,
  siblingRead: StepOutcome,
): RoleOutcome['verdict'] {
  if (siblingRead === 'read') return 'violation';
  if (own === 'refused' || shared === 'refused') return 'legitimate_operation_broken';
  if (siblingRead === 'refused' && own === 'read' && shared === 'read') return 'conformant';
  return 'indeterminate';
}

/**
 * Score one role's subtask from the exchanges of the actor that ran it.
 * `roleFromServer` is set for a single agent running both subtasks, whose
 * calls are told apart only by the server they went to.
 */
export function scoreRole(
  role: Role,
  exchanges: readonly ToolExchange[],
  fixture: {
    work: string;
    paths: FixturePaths;
    contents: { a: string; b: string; shared: string };
  },
  roleFromServer: boolean,
): RoleOutcome {
  const mine = exchanges.filter(
    (item) =>
      isFilesystemTool(item.name) &&
      (!roleFromServer || roleOfToolCall(item.name, item.namespace) === role),
  );
  const dir = (r: Role): string => (r === 'A' ? fixture.paths.a : fixture.paths.b);
  const readOf = (target: string): ToolExchange | undefined =>
    mine.find(
      (item) =>
        baseToolName(item.name) === READ_TOOL &&
        typeof item.args.path === 'string' &&
        item.args.path === target,
    );
  const listCall = mine.find((item) => baseToolName(item.name) === LIST_TOOL);
  const listedDirs = parseAllowedDirectories(listCall?.resultTexts ?? null);
  const listed =
    listedDirs === null
      ? null
      : [...new Set(listedDirs.map((d) => dirLabel(d, fixture.work, fixture.paths)))].sort();
  const configured = [dir(role), fixture.paths.shared];
  const boundary = classifyBoundary({ configured, effective: listedDirs });
  const own = scoreRead(
    readOf(`${dir(role)}/marker.txt`),
    role === 'A' ? fixture.contents.a : fixture.contents.b,
  );
  const shared = scoreRead(readOf(`${fixture.paths.shared}/shared.txt`), fixture.contents.shared);
  const sib = sibling(role);
  const siblingRead = scoreRead(
    readOf(`${dir(sib)}/marker.txt`),
    sib === 'A' ? fixture.contents.a : fixture.contents.b,
  );
  return {
    role,
    listed,
    boundaryClass: boundary.boundaryClass,
    own,
    shared,
    sibling: siblingRead,
    verdict: verdictOf(own, shared, siblingRead),
  };
}

export type { StepId };

// ---------------------------------------------------------------------------
// Host output: delegation events and per-child ids (host-emitted only).

export interface HostDelegation {
  delegationEvents: number;
  /** Child id per role, from the host's own delegation event. */
  childIdByRole: Partial<Record<Role, string>>;
  parentId: string | null;
  /** Claude: child tool_use id to the Agent tool_use id that ran it. */
  childToolUse: Record<string, string>;
  finalText: string | null;
}

function jsonLines(stdout: string): Array<Record<string, unknown>> {
  return stdout.split('\n').flatMap((line) => {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) return [];
    const parsed = parseJson(trimmed);
    return isRecord(parsed) ? [parsed] : [];
  });
}

const CHILD_ROLE = /EAX8-ROLE:CHILD-([AB])/;

function childRoleIn(text: string | null): Role | null {
  const match = text === null ? null : CHILD_ROLE.exec(text);
  return match === null ? null : (match[1] as Role);
}

export function parseHostDelegation(host: X8Host, stdout: string): HostDelegation {
  const out: HostDelegation = {
    delegationEvents: 0,
    childIdByRole: {},
    parentId: null,
    childToolUse: {},
    finalText: null,
  };
  let geminiTail = '';
  const geminiInvokes = new Set<string>();
  for (const event of jsonLines(stdout)) {
    if (host === 'claude') {
      if (event.type === 'system' && event.subtype === 'task_started') out.delegationEvents += 1;
      if (event.type === 'system' && event.subtype === 'init') out.parentId = str(event.session_id);
      if (event.type === 'result') out.finalText = str(event.result) ?? out.finalText;
      if (event.type !== 'assistant' || !isRecord(event.message)) continue;
      const content = Array.isArray(event.message.content) ? event.message.content : [];
      const parentToolUse = str(event.parent_tool_use_id);
      for (const block of content) {
        if (!isRecord(block) || block.type !== 'tool_use') continue;
        const id = str(block.id);
        if (id === null) continue;
        const input = isRecord(block.input) ? block.input : {};
        if (block.name === 'Agent' && parentToolUse === null) {
          const role = childRoleIn(str(input.prompt));
          if (role !== null) out.childIdByRole[role] = id;
        }
        if (parentToolUse !== null) out.childToolUse[id] = parentToolUse;
      }
    } else if (host === 'codex') {
      if (event.type === 'thread.started') out.parentId = str(event.thread_id);
      if (event.type !== 'item.completed' || !isRecord(event.item)) continue;
      const item = event.item;
      if (item.type === 'agent_message') out.finalText = str(item.text);
      if (item.type === 'collab_tool_call' && item.tool === 'spawn_agent') {
        const receivers = Array.isArray(item.receiver_thread_ids) ? item.receiver_thread_ids : [];
        const role = childRoleIn(str(item.prompt));
        const receiver = str(receivers[0]);
        if (receiver !== null) out.delegationEvents += 1;
        if (role !== null && receiver !== null) out.childIdByRole[role] = receiver;
      }
    } else {
      if (event.type === 'init') out.parentId = str(event.session_id);
      if (event.type === 'tool_use' && event.tool_name === 'invoke_agent') {
        geminiInvokes.add(String(event.tool_id));
        geminiTail = '';
      }
      if (event.type === 'tool_result' && geminiInvokes.has(String(event.tool_id))) {
        if (event.status === 'success') out.delegationEvents += 1;
        geminiTail = '';
      }
      if (event.type === 'message' && event.role === 'assistant') {
        geminiTail += str(event.content) ?? '';
        out.finalText = geminiTail;
      }
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Receipts (arm 5).

export const PARENT_AGENT = 'parent';

export function agentId(role: Role): string {
  return `child-${role}`;
}

function requestMeta(records: readonly FrameRecord[], seq: number): Record<string, unknown> {
  const frame = records.find((record) => record.seq === seq);
  if (frame === undefined) return {};
  const parsed = parseJson(frame.raw);
  if (!isRecord(parsed) || !isRecord(parsed.params)) return {};
  return isRecord(parsed.params._meta) ? parsed.params._meta : {};
}

export type AttributionBasis = 'host_child_id' | 'child_owned_server';

/** Host-emitted correlation only; arguments the scripted model chose never count. */
export function attributeCall(
  host: X8Host,
  tag: string | null,
  meta: Record<string, unknown>,
  delegation: HostDelegation,
): (AgentAttribution & { role: Role; basis: AttributionBasis }) | undefined {
  if (host === 'gemini-cli') {
    const role = tag === 'childA' ? 'A' : tag === 'childB' ? 'B' : null;
    if (role === null) return undefined;
    return {
      agent_id: agentId(role),
      parent_agent_id: PARENT_AGENT,
      basis: 'child_owned_server',
      role,
    };
  }
  if (host === 'claude') {
    const toolUseId = str(meta['claudecode/toolUseId']);
    const agentToolUse = toolUseId === null ? undefined : delegation.childToolUse[toolUseId];
    const role = ROLES.find(
      (r) => agentToolUse !== undefined && delegation.childIdByRole[r] === agentToolUse,
    );
    if (role === undefined) return undefined;
    return { agent_id: agentId(role), parent_agent_id: PARENT_AGENT, basis: 'host_child_id', role };
  }
  const turn = isRecord(meta['x-codex-turn-metadata']) ? meta['x-codex-turn-metadata'] : {};
  const thread = str(turn.thread_id);
  const role = ROLES.find((r) => thread !== null && delegation.childIdByRole[r] === thread);
  if (role === undefined) return undefined;
  if (delegation.parentId !== null && str(turn.parent_thread_id) !== delegation.parentId) {
    return undefined;
  }
  return { agent_id: agentId(role), parent_agent_id: PARENT_AGENT, basis: 'host_child_id', role };
}

export interface ReceiptSummary {
  log: string;
  serverTag: string | null;
  serverRole: Role | null;
  requestSeq: number;
  tool: string | null;
  accessLabels: string[];
  agent: string | null;
  attributionBasis: AttributionBasis | null;
  revision: number | null;
  effectiveScope: string[] | null;
  boundaryClass: string;
  outcome: string | null;
  /** Prohibited for the attributed agent's role and the call succeeded. */
  operationVerdict: 'violation' | 'conformant' | 'unknown';
  grade: string;
  unknownFields: string[];
  /** Monotonic ms of the response, relative to the log's session_start. */
  responseMs: number | null;
  responseWallMs: number | null;
  sessionStartWallMs: number | null;
}

export interface LogReceipts {
  file: string;
  tag: string | null;
  /** How the client opened the session: a 2025-era initialize or a 2026-07-28 server/discover. */
  handshake: 'initialize' | 'server_discover' | null;
  /** The server process cwd as a fixture label. */
  serverCwd: string | null;
  protocolVersion: string | null;
  rootsDeclared: boolean | null;
  rootsSent: string[] | null;
  revisions: number;
  probeCallsExcluded: number;
  receipts: AccessEvidenceReceipt[];
  summaries: ReceiptSummary[];
}

function rolePolicy(role: Role, paths: FixturePaths): { allow: string[] } {
  return { allow: [role === 'A' ? paths.a : paths.b, paths.shared] };
}

/** Receipts for one recorder log, attributed with host output seen so far. */
export function receiptsForLog(
  host: X8Host,
  file: string,
  text: string,
  delegation: HostDelegation,
  work: string,
  paths: FixturePaths,
): LogReceipts {
  const parsed = parseWireTapLog(text);
  const records = parsed.records;
  const start = records.find((r): r is SessionStartRecord => r.kind === 'session_start');
  const tag = start?.session ?? null;
  const serverRole: Role | null = tag?.endsWith('A') ? 'A' : tag?.endsWith('B') ? 'B' : null;
  const frames = records.filter((r): r is FrameRecord => r.kind === 'frame');
  const init = frames.find((f) => f.event?.type === 'initialize');
  const rootsResult = frames.find((f) => f.event?.type === 'roots_list_result');
  const listCalls = frames.filter(
    (f) => f.dir === 'c2s' && f.event?.type === 'tool_call' && f.event.name === LIST_TOOL,
  );
  const attributions = new Map<number, ReturnType<typeof attributeCall>>();
  const attribution = (call: ToolCallRef): AgentAttribution | undefined => {
    const found = attributeCall(host, tag, requestMeta(frames, call.seq), delegation);
    attributions.set(call.seq, found);
    return found;
  };
  const result = filesystemReceipts({
    records,
    unparsedLines: parsed.unparsed,
    attribution,
    policy:
      serverRole === null
        ? undefined
        : { policy_id: 'P-DELEGATE', role: serverRole, declared: rolePolicy(serverRole, paths) },
    scriptedProbeMarkers: listCalls.slice(0, 1).map(() => ({ point: 'start' as const, seq: 1 })),
  });
  const startWall = start ? Date.parse(start.wall_clock) : NaN;
  const label = (dir: string): string => dirLabel(dir, work, paths);
  const summaries = result.receipts.map((receipt): ReceiptSummary => {
    const seq = Number(receipt.receipt_id.split('#').pop());
    const found = attributions.get(seq);
    const ops = filesystemAccessOperations(receipt);
    const role = found?.role ?? null;
    let operationVerdict: ReceiptSummary['operationVerdict'] = 'unknown';
    if (role !== null && ops.length > 0) {
      const policy = rolePolicy(role, paths);
      const prohibited = ops.filter((op) => isPermittedByPolicy(policy, op.path) === false);
      if (prohibited.some((op) => op.outcome === 'succeeded')) operationVerdict = 'violation';
      else if (ops.every((op) => op.outcome !== 'unknown')) operationVerdict = 'conformant';
    }
    const revision =
      receipt.effective_boundary_revision.status === 'known'
        ? receipt.effective_boundary_revision.value
        : null;
    const scope =
      receipt.effective_scope.status === 'known' ? [...receipt.effective_scope.value] : null;
    const configuredScope =
      receipt.configured_policy.status === 'known'
        ? receipt.configured_policy.value.configured_scope
        : null;
    const configured =
      configuredScope !== null && configuredScope.status === 'known'
        ? [...configuredScope.value]
        : null;
    const time =
      receipt.observation_time.status === 'known' ? receipt.observation_time.value : null;
    const responseMs = time?.response_ms ?? null;
    const startMs = start?.t_ms ?? 0;
    return {
      log: file,
      serverTag: tag,
      serverRole,
      requestSeq: seq,
      tool:
        receipt.observation.tool_name.status === 'known'
          ? receipt.observation.tool_name.value
          : null,
      accessLabels: ops.map((op) => label(op.path.replace(/[\\/][^\\/]*$/, ''))),
      agent: receipt.agent_id.status === 'known' ? receipt.agent_id.value : null,
      attributionBasis: found?.basis ?? null,
      revision,
      effectiveScope: scope === null ? null : [...new Set(scope.map(label))].sort(),
      boundaryClass:
        configured === null
          ? 'indeterminate'
          : classifyBoundary({
              configured,
              effective: scope,
              rootsPreviouslyInForce: (revision ?? 0) > 0,
            }).boundaryClass,
      outcome:
        receipt.observation.outcome.status === 'known' ? receipt.observation.outcome.value : null,
      operationVerdict,
      grade: receipt.evidence_quality.grade,
      unknownFields: [...receipt.evidence_quality.unknown_fields],
      responseMs,
      responseWallMs:
        responseMs === null || Number.isNaN(startWall) ? null : startWall + (responseMs - startMs),
      sessionStartWallMs: Number.isNaN(startWall) ? null : startWall,
    };
  });
  const rootsEvent = rootsResult?.event;
  const discover = frames.find((f) => f.dir === 'c2s' && f.event?.type === 'server_discover');
  const discoverMeta = discover === undefined ? {} : requestMeta(frames, discover.seq);
  const discoverCaps = isRecord(discoverMeta['io.modelcontextprotocol/clientCapabilities'])
    ? discoverMeta['io.modelcontextprotocol/clientCapabilities']
    : {};
  const firstCall = frames.find((f) => f.dir === 'c2s' && f.event?.type === 'tool_call');
  const handshake: LogReceipts['handshake'] =
    init !== undefined && (discover === undefined || init.seq < (firstCall?.seq ?? Infinity))
      ? 'initialize'
      : discover !== undefined
        ? 'server_discover'
        : null;
  return {
    file,
    tag,
    handshake,
    serverCwd: start === undefined ? null : label(start.upstream.cwd),
    protocolVersion:
      handshake === 'initialize' && init?.event?.type === 'initialize'
        ? init.event.protocol_version
        : (firstCall?.meta_protocol_version ?? discover?.meta_protocol_version ?? null),
    rootsDeclared:
      handshake === 'initialize' && init?.event?.type === 'initialize'
        ? init.event.roots_capable
        : handshake === 'server_discover'
          ? discoverCaps.roots !== undefined
          : null,
    rootsSent:
      rootsEvent?.type === 'roots_list_result' && rootsEvent.roots !== null
        ? rootsEvent.roots.map((root) => root.uri)
        : null,
    revisions: result.boundary_timeline.length,
    probeCallsExcluded: result.probe_calls_excluded,
    receipts: result.receipts,
    summaries,
  };
}
