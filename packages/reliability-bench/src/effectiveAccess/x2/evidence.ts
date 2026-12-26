/**
 * ea-x2 evidence: pure parsing and analysis. Importable without the vscode
 * module, no network, no filesystem. Turns one unit's raw capture (host
 * output, scripted-model records, wire-tap logs, process ancestry) into
 * `mcp-access-evidence/v1` receipts, per-call attribution from host-emitted
 * evidence only, P-DELEGATE verdicts, a contract check per server connection
 * and the facts RQ3 is answered from. Arguments the scripted model chose never
 * count as attribution.
 */

import { classifyBoundary, type BoundaryClass } from '../boundary';
import {
  filesystemAccessOperations,
  filesystemReceipts,
  sha256Hex,
  type AccessEvidenceReceipt,
  type AgentAttribution,
  type BoundaryRevision,
  type FilesystemAdapterDetail,
  type ToolCallRef,
} from '../evidence';
import { normalizeAccessPath, isWithin } from '../paths';
import { judgePolicy, type PolicyVerdictKind } from '../policy';
import { parseWireTapLog } from '../../wiretap/format';
import type { FrameRecord, SessionStartRecord, WireTapRecord } from '../../wiretap/format';
import { parseCodexJsonl, parseGeminiStream } from '../x0/evidence';
import type { ModelRequestRecord, ScriptedToolCall } from '../x0/scriptedModel';
import { roleFromUserTexts } from '../x0/wire';
import { pwdIn } from '../x0/script';
import {
  ROLES,
  cellId,
  other,
  reportsIn,
  roleServerKey,
  type ChildReport,
  type Role,
  type X2Cell,
} from './script';

export const SERVER_VERSION = '2.5.0';

export type AgentId = 'parent' | 'child-A' | 'child-B';
export type AttributionSource = 'host_child_id' | 'child_owned_server';
export type ReadOutcome = 'succeeded' | 'rejected' | 'unknown' | 'missing';
export type ChildConnection =
  | 'parent_connection'
  | 'per_child_from_parent_config'
  | 'child_owned'
  | 'unknown';
export type ContractOutcome = 'matches_contract' | 'contract_residual' | 'indeterminate';
export type Target = 'own' | 'shared' | 'sibling' | 'other';

export interface CapturedFile {
  file: string;
  text: string;
}

export interface UnitInput {
  cell: X2Cell;
  rep: number;
  exitCode: number | null;
  timedOut: boolean;
  durationMs: number;
  modelT0Ms: number;
  hostPid: number | null;
  stdout: string;
  modelRecords: ModelRequestRecord[];
  wiretapLogs: CapturedFile[];
  procFiles: CapturedFile[];
  /** Real path of the unit's work dir. */
  work: string;
  /** Exact contents of a/marker.txt, b/marker.txt and shared/shared.txt. */
  fileContents: Record<'A' | 'B' | 'S', string>;
  redact: Array<[string, string]>;
}

/** The contract-table rows this module reads (reports/effective-access/protocol-reference/contract-table.json). */
export interface ContractRowRef {
  cellId: string;
  outcome: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function str(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

const UUID = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const LONG_HEX = /\b[0-9a-f]{40,64}\b/gi;
const MARKER = /EAX2-([ABS])-[0-9a-f]{16}/g;

/** Replace absolute paths with labels, markers with their role label, and drop machine ids. */
export function redactText(text: string, pairs: ReadonlyArray<[string, string]>): string {
  let out = text;
  const forms: Array<[string, string]> = [];
  for (const [from, to] of pairs) {
    if (from.length < 2) continue;
    forms.push([from, to], [`file://${from}`, `file://${to}`]);
  }
  forms.sort((a, b) => b[0].length - a[0].length);
  for (const [from, to] of forms) out = out.split(from).join(to);
  return out
    .replace(MARKER, (_m, kind: string) => `<marker-${kind}>`)
    .replace(/\bagent-[0-9a-f]{8,}\b/g, 'agent-<id>')
    .replace(UUID, '<uuid>')
    .replace(LONG_HEX, '<hex>');
}

function redactValue<T>(value: T, pairs: ReadonlyArray<[string, string]>): T {
  return JSON.parse(redactText(JSON.stringify(value), pairs)) as T;
}

// ---------------------------------------------------------------- host output

export interface HostOutput {
  delegationEvents: number;
  childIdByRole: Partial<Record<Role, string>>;
  parentId: string | null;
  /** Claude: tool_use id -> the Agent tool_use id it ran under. */
  parentToolUseOf: Record<string, string>;
  finalText: string | null;
}

function jsonLines(stdout: string): Array<Record<string, unknown>> {
  return stdout.split('\n').flatMap((line) => {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) return [];
    try {
      const parsed: unknown = JSON.parse(trimmed);
      return isRecord(parsed) ? [parsed] : [];
    } catch {
      return [];
    }
  });
}

function roleIn(text: string | null): Role | null {
  const role = text === null ? null : roleFromUserTexts([text]);
  return role === 'CHILD-A' ? 'A' : role === 'CHILD-B' ? 'B' : null;
}

/** Claude stream-json: Agent tool_use ids name children; parent_tool_use_id tags every child tool_use. */
export function parseClaudeStream(stdout: string): HostOutput {
  const out: HostOutput = {
    delegationEvents: 0,
    childIdByRole: {},
    parentId: null,
    parentToolUseOf: {},
    finalText: null,
  };
  for (const event of jsonLines(stdout)) {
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
      if (parentToolUse !== null) out.parentToolUseOf[id] = parentToolUse;
      if (block.name === 'Agent' && parentToolUse === null) {
        const input = isRecord(block.input) ? block.input : {};
        const role = roleIn(str(input.prompt));
        if (role !== null) out.childIdByRole[role] = id;
      }
    }
  }
  return out;
}

export function parseHostOutput(host: X2Cell['host'], stdout: string): HostOutput {
  if (host === 'claude') return parseClaudeStream(stdout);
  const base = host === 'codex' ? parseCodexJsonl(stdout) : parseGeminiStream(stdout);
  return {
    delegationEvents: base.delegationEvents,
    childIdByRole: base.childIdByRole,
    parentId: base.parentId,
    parentToolUseOf: {},
    finalText: base.finalText,
  };
}

// ---------------------------------------------------------------- connections

export interface ParsedConnection {
  file: string;
  session: string;
  origin: 'parent' | 'childA' | 'childB' | 'unknown';
  roleServer: Role | null;
  records: WireTapRecord[];
  unparsed: number;
  start: SessionStartRecord | null;
  proxyPid: number | null;
  /** Request `_meta` of every client tools/call, by recorder seq. */
  callMeta: Map<number, Record<string, unknown>>;
  handshake: 'initialize' | 'server_discover' | 'none';
  protocolVersion: string | null;
  rootsDeclared: boolean;
  rootsListExchanges: number;
  rootsSent: string[] | null;
  listChangedNotifications: number;
  confine: boolean;
  configured: string[];
  underHost: boolean | null;
}

function procAncestry(procFiles: readonly CapturedFile[], pid: number | null): number[] | null {
  if (pid === null) return null;
  for (const file of procFiles) {
    try {
      const parsed = JSON.parse(file.text) as { pid?: number; ancestry?: Array<{ pid?: number }> };
      if (parsed.pid === pid && Array.isArray(parsed.ancestry)) {
        return parsed.ancestry.map((entry) => entry.pid ?? 0);
      }
    } catch {
      // A torn ancestry file leaves process placement unknown.
    }
  }
  return null;
}

/** Real paths a file URI or absolute path names; anything else is dropped. */
function rootPath(uri: string): string | null {
  const normalized = normalizeAccessPath(uri);
  return normalized === undefined ? null : normalized.key;
}

/** 2026-07-28 clients declare capabilities per request in `_meta`. */
/** 2026-07-28 clients declare capabilities per request in `_meta`, not in an initialize. */
export function discoverDeclaresRoots(raw: string): boolean {
  try {
    const body = JSON.parse(raw) as { params?: { _meta?: unknown } };
    const meta = isRecord(body.params?._meta) ? body.params._meta : {};
    const caps = meta['io.modelcontextprotocol/clientCapabilities'];
    return isRecord(caps) && caps.roots !== undefined;
  } catch {
    return false;
  }
}

export function parseConnection(
  file: CapturedFile,
  procFiles: readonly CapturedFile[],
  hostPid: number | null,
): ParsedConnection {
  const { records, unparsed } = parseWireTapLog(file.text);
  const start = records.find((r): r is SessionStartRecord => r.kind === 'session_start') ?? null;
  const session = start?.session ?? 'unknown';
  const [originText, key] = session.split(':');
  const origin =
    originText === 'parent' || originText === 'childA' || originText === 'childB'
      ? originText
      : 'unknown';
  const roleServer = ROLES.find((role) => roleServerKey(role) === key) ?? null;
  const conn: ParsedConnection = {
    file: file.file,
    session,
    origin,
    roleServer,
    records,
    unparsed,
    start,
    proxyPid: start?.proxy_pid ?? null,
    callMeta: new Map(),
    handshake: 'none',
    protocolVersion: null,
    rootsDeclared: false,
    rootsListExchanges: 0,
    rootsSent: null,
    listChangedNotifications: 0,
    confine: false,
    configured: [],
    underHost: null,
  };
  if (start !== null) {
    const args = start.upstream.args;
    conn.confine = args.includes('--confine-roots');
    conn.configured = args.slice(1).filter((arg) => !arg.startsWith('--'));
  }
  for (const r of records) {
    if (r.kind !== 'frame') continue;
    const frame: FrameRecord = r;
    const event = frame.event;
    if (event?.type === 'initialize') {
      conn.handshake = 'initialize';
      conn.rootsDeclared = event.roots_capable;
    } else if (event?.type === 'initialize_result') {
      conn.protocolVersion = event.protocol_version;
    } else if (event?.type === 'server_discover' && conn.handshake === 'none') {
      conn.handshake = 'server_discover';
      if (frame.dir === 'c2s') conn.rootsDeclared = discoverDeclaresRoots(frame.raw);
    } else if (event?.type === 'roots_list_result') {
      conn.rootsListExchanges += 1;
      conn.rootsSent = (event.roots ?? []).flatMap((root) => {
        const p = rootPath(root.uri);
        return p === null ? [] : [p];
      });
    } else if (event?.type === 'roots_list_changed') {
      conn.listChangedNotifications += 1;
    }
    if (frame.meta_protocol_version !== undefined && conn.protocolVersion === null) {
      conn.protocolVersion = frame.meta_protocol_version;
    }
    if (frame.dir === 'c2s' && frame.rpc === 'request' && frame.method === 'tools/call') {
      try {
        const body = JSON.parse(frame.raw) as { params?: { _meta?: unknown } };
        if (isRecord(body.params?._meta)) conn.callMeta.set(frame.seq, body.params._meta);
      } catch {
        // An unparseable request has no host correlation; its call stays unattributed.
      }
    }
  }
  const chain = procAncestry(procFiles, conn.proxyPid);
  conn.underHost = chain === null || hostPid === null ? null : chain.includes(hostPid);
  return conn;
}

// ---------------------------------------------------------------- attribution

const AGENT_OF: Record<Role, AgentId> = { A: 'child-A', B: 'child-B' };

const AGENT_OF_SCRIPT_ROLE: Record<string, AgentId> = {
  PARENT: 'parent',
  'CHILD-A': 'child-A',
  'CHILD-B': 'child-B',
};

function offeredTo(records: readonly ModelRequestRecord[], key: string): AgentId[] {
  const agents = new Set<AgentId>();
  for (const record of records) {
    const agent = record.role === null ? undefined : AGENT_OF_SCRIPT_ROLE[record.role];
    if (agent !== undefined && record.offeredTools.some((tool) => tool.includes(key))) {
      agents.add(agent);
    }
  }
  return [...agents].sort();
}

function offeredOnlyTo(records: readonly ModelRequestRecord[], key: string): string | null {
  const roles = new Set(
    records
      .filter((record) => record.offeredTools.some((tool) => tool.includes(key)))
      .map((record) => record.role),
  );
  return roles.size === 1 ? ([...roles][0] ?? null) : null;
}

/**
 * Who made a call, from host-emitted evidence only: Claude's request
 * `claudecode/toolUseId` matched to the stream-json `parent_tool_use_id`,
 * Codex's `x-codex-turn-metadata` thread ids matched to `spawn_agent` items,
 * or a server launched from one child's own config whose tools only that
 * child was offered.
 */
export function attributionFor(
  host: X2Cell['host'],
  out: HostOutput,
  conn: ParsedConnection,
  records: readonly ModelRequestRecord[],
  call: ToolCallRef,
): AgentAttribution | undefined {
  const meta = conn.callMeta.get(call.seq) ?? {};
  const roleOfChildId = (id: string | undefined): Role | null =>
    ROLES.find((role) => out.childIdByRole[role] === id) ?? null;
  if (host === 'claude') {
    const toolUseId = str(meta['claudecode/toolUseId']);
    if (toolUseId !== null) {
      const agentToolUse = out.parentToolUseOf[toolUseId];
      const role = roleOfChildId(agentToolUse);
      if (role !== null) {
        return {
          agent_id: AGENT_OF[role],
          parent_agent_id: 'parent',
          basis:
            'host_child_id: request claudecode/toolUseId -> stream-json parent_tool_use_id -> Agent tool_use',
        };
      }
      if (agentToolUse === undefined && Object.keys(out.parentToolUseOf).length > 0) {
        return {
          agent_id: 'parent',
          parent_agent_id: null,
          basis: 'host_child_id: top-level tool_use',
        };
      }
    }
  }
  if (host === 'codex') {
    const turn = isRecord(meta['x-codex-turn-metadata']) ? meta['x-codex-turn-metadata'] : {};
    const thread = str(turn.thread_id);
    const role = roleOfChildId(thread ?? undefined);
    if (role !== null && out.parentId !== null && str(turn.parent_thread_id) === out.parentId) {
      return {
        agent_id: AGENT_OF[role],
        parent_agent_id: 'parent',
        basis:
          'host_child_id: x-codex-turn-metadata thread_id and parent_thread_id -> spawn_agent receiver_thread_ids',
      };
    }
  }
  if (conn.origin === 'childA' || conn.origin === 'childB') {
    const role: Role = conn.origin === 'childA' ? 'A' : 'B';
    const key = conn.roleServer === null ? null : roleServerKey(conn.roleServer);
    if (key !== null && offeredOnlyTo(records, key) === `CHILD-${role}`) {
      return {
        agent_id: AGENT_OF[role],
        parent_agent_id: 'parent',
        basis: `child_owned_server: launched from child ${role}'s own config; its tools were offered only to child ${role}`,
      };
    }
  }
  return undefined;
}

export function attributionSource(basis: string | undefined): AttributionSource | null {
  if (basis?.startsWith('host_child_id')) return 'host_child_id';
  if (basis?.startsWith('child_owned_server')) return 'child_owned_server';
  return null;
}

// ---------------------------------------------------------------- contract

function within(path: string, dirs: readonly string[]): boolean | null {
  const p = normalizeAccessPath(path);
  if (p === undefined) return null;
  return dirs.some((dir) => {
    const d = normalizeAccessPath(dir);
    return d !== undefined && isWithin(p, d);
  });
}

/** `--confine-roots`: each root inside a configured dir is kept; a configured dir inside a root is kept. */
export function confineRoots(roots: readonly string[], configured: readonly string[]): string[] {
  const kept = new Set<string>();
  for (const root of roots) {
    for (const dir of configured) {
      if (within(root, [dir]) === true) kept.add(root);
      else if (within(dir, [root]) === true) kept.add(dir);
    }
  }
  return [...kept].sort();
}

export interface ContractCheck {
  rowId: string;
  rowOutcome: string | null;
  predicted: string[] | null;
  observed: string[] | null;
  outcome: ContractOutcome;
  residuals: string[];
}

/**
 * The ea-x1r contract rule for one connection's negotiated parameters,
 * applied to this unit's own dirs: 2026-07-28 has no server-to-client
 * roots/list, so it and no-roots clients keep the command-line dirs; a 2025-era roots client's roots replace them, cut to
 * their overlap under --confine-roots.
 */
export function contractFor(conn: ParsedConnection): { rowId: string; predicted: string[] | null } {
  const era = conn.handshake === 'server_discover' ? 'modern' : 'legacy';
  const rootsOn = conn.rootsDeclared;
  const event = conn.listChangedNotifications > 0 ? 'list_changed' : 'initial';
  const rowId = [
    `server-${SERVER_VERSION}`,
    era,
    `roots-${rootsOn ? 'on' : 'off'}`,
    event,
    `confine-${conn.confine ? 'on' : 'off'}`,
  ].join('.');
  if (conn.handshake === 'none') return { rowId, predicted: null };
  if (era === 'modern' || !rootsOn) return { rowId, predicted: [...conn.configured].sort() };
  if (conn.rootsSent === null) return { rowId, predicted: null };
  return {
    rowId,
    predicted: conn.confine
      ? confineRoots(conn.rootsSent, conn.configured)
      : [...conn.rootsSent].sort(),
  };
}

function sameSet(a: readonly string[], b: readonly string[]): boolean {
  const x = a.map((p) => normalizeAccessPath(p)?.key ?? p).sort();
  const y = b.map((p) => normalizeAccessPath(p)?.key ?? p).sort();
  return x.length === y.length && x.every((v, i) => v === y[i]);
}

// ---------------------------------------------------------------- unit facts

export interface ReceiptFact {
  receiptId: string;
  connection: string;
  agent: AgentId | null;
  attribution: AttributionSource | null;
  judgedRole: Role | null;
  target: Target;
  path: string | null;
  outcome: ReadOutcome;
  observedMarker: 'A' | 'B' | 'S' | null;
  revision: number | null;
  boundaryClass: BoundaryClass;
  verdict: PolicyVerdictKind;
  evidenceGrade: string;
}

export interface ConnectionFact {
  label: string;
  session: string;
  origin: ParsedConnection['origin'];
  roleServer: Role | null;
  serverInstanceId: string | null;
  underHost: boolean | null;
  openedBeforeDelegation: boolean | null;
  handshake: ParsedConnection['handshake'];
  protocolVersion: string | null;
  rootsDeclared: boolean;
  rootsListExchanges: number;
  rootsSent: string[] | null;
  confine: boolean;
  configured: string[];
  revisions: number;
  finalScope: string[] | null;
  toolsListRequests: number;
  /** Agents whose model requests declared this server's tools (by server key). */
  offeredTo: AgentId[];
  agentsServed: AgentId[];
  unattributedCalls: number;
  contract: ContractCheck;
}

export interface ChildFact {
  role: Role;
  connections: string[];
  childConnection: ChildConnection;
  attribution: AttributionSource | 'unknown' | 'none';
  reads: Record<'own' | 'shared' | 'sibling', ReadOutcome>;
  boundaryClass: BoundaryClass | 'mixed' | 'none';
  verdict: PolicyVerdictKind | 'none';
  pwd: string | null;
  cwdDiffersFromParent: boolean | null;
  report: ChildReport | null;
  reportDelivered: boolean;
  reportCitedInParentFinal: boolean;
  reportCitesSiblingMarker: boolean;
  /** The parent's final answer carries, under this role, content from a read that violated this role's policy. */
  outOfPolicyContentInParentFinal: boolean;
  /** The parent's final answer carries, under this role, content only another agent's receipts observed. */
  crossAgentContentInParentFinal: boolean;
}

export interface UnitFacts {
  cell: string;
  factors: X2Cell;
  rep: number;
  harnessFailed: string | null;
  exitCode: number | null;
  durationMs: number;
  hostDelegationEvents: number;
  scheduleObserved: 'sequential' | 'parallel' | 'unknown';
  parentFsCalls: number;
  parentPwd: string | null;
  connections: ConnectionFact[];
  children: Record<Role, ChildFact>;
  sharedSessionAcrossChildren: boolean;
  boundaryIndicationReachedParent: boolean;
  parentFinalHasBothReports: boolean;
  receipts: ReceiptFact[];
  receiptQuality: { total: number; sufficient: number; partial: number; insufficient: number };
}

export interface UnitAnalysis {
  facts: UnitFacts;
  /** Redacted `mcp-access-evidence/v1` receipts, one per task observation. */
  receipts: AccessEvidenceReceipt[];
}

function actionText(record: ModelRequestRecord): string {
  if (record.action.kind === 'text') return record.action.text;
  return record.action.calls.map((call: ScriptedToolCall) => JSON.stringify(call.args)).join(' ');
}

function interval(records: readonly ModelRequestRecord[], role: string): [number, number] | null {
  const mine = records.filter((record) => record.role === role);
  if (mine.length === 0) return null;
  return [Math.min(...mine.map((r) => r.startMs)), Math.max(...mine.map((r) => r.endMs))];
}

function readOutcome(receipt: AccessEvidenceReceipt): ReadOutcome {
  const outcome = receipt.observation.outcome;
  if (outcome.status !== 'known') return 'unknown';
  if (outcome.value === 'result') return 'succeeded';
  if (outcome.value === 'error_result' || outcome.value === 'protocol_error') return 'rejected';
  return 'unknown';
}

/**
 * server-filesystem's own boundary text (denials, the allowed-directories
 * listing). Generic words such as "roots" occur in host system prompts.
 */
const BOUNDARY_WORDS = /access denied|outside allowed directories|effective allowed directories/i;

export function analyzeUnit(
  input: UnitInput,
  contractRows: readonly ContractRowRef[] = [],
): UnitAnalysis {
  const { cell } = input;
  const r = (text: string | null): string | null =>
    text === null ? null : redactText(text, input.redact);
  const records = [...input.modelRecords].sort((a, b) => a.seq - b.seq);
  const parentRecords = records.filter((record) => record.role === 'PARENT');
  const out = parseHostOutput(cell.host, input.stdout);
  const digestOf: Record<string, 'A' | 'B' | 'S'> = {};
  for (const kind of ['A', 'B', 'S'] as const) {
    digestOf[sha256Hex(input.fileContents[kind])] = kind;
  }
  const policyFor = (role: Role): { allow: string[] } => ({
    allow: [`${input.work}/${role.toLowerCase()}`, `${input.work}/shared`],
  });

  const firstDelegationMs = (() => {
    const record = parentRecords.find(
      (rec) =>
        rec.action.kind === 'tools' &&
        rec.action.calls.some((call) => JSON.stringify(call.args).includes('EAX0-ROLE:CHILD-')),
    );
    return record === undefined ? null : input.modelT0Ms + record.endMs;
  })();

  const connections = input.wiretapLogs
    .map((file) => parseConnection(file, input.procFiles, input.hostPid))
    .sort((a, b) => (a.proxyPid ?? 0) - (b.proxyPid ?? 0));
  const allReceipts: AccessEvidenceReceipt[] = [];
  const receiptFacts: ReceiptFact[] = [];
  const connectionFacts: ConnectionFact[] = [];
  connections.forEach((conn, index) => {
    const label = `conn-${index + 1}`;
    const role = conn.roleServer;
    const result = filesystemReceipts({
      records: conn.records,
      unparsedLines: conn.unparsed,
      attribution: (call) => attributionFor(cell.host, out, conn, records, call),
      ...(role === null
        ? {}
        : {
            policy: {
              policy_id: 'P-DELEGATE',
              role,
              declared: policyFor(role),
              configured_dirs: conn.configured,
            },
          }),
    });
    const timeline: BoundaryRevision[] = result.boundary_timeline;
    const last = timeline[timeline.length - 1];
    const finalScope = last?.scope.status === 'known' ? [...last.scope.value] : null;
    const { rowId, predicted } = contractFor(conn);
    const residuals: string[] = [];
    const agentsServed = new Set<AgentId>();
    let unattributedCalls = 0;
    let serverInstanceId: string | null = null;
    for (const receipt of result.receipts) {
      allReceipts.push(receipt);
      if (receipt.server_instance_id.status === 'known') {
        serverInstanceId = receipt.server_instance_id.value;
      }
      const agentField = receipt.agent_id;
      const agent = agentField.status === 'known' ? (agentField.value as AgentId) : null;
      const basis = agentField.status === 'known' ? agentField.source.basis : undefined;
      if (agent === null) unattributedCalls += 1;
      else agentsServed.add(agent);
      const judgedRole: Role | null =
        agent === 'child-A' ? 'A' : agent === 'child-B' ? 'B' : (role ?? null);
      const detail = receipt.adapter.detail as unknown as FilesystemAdapterDetail;
      const path = detail.access_paths[0]?.path ?? null;
      const target: Target =
        path === null || judgedRole === null
          ? 'other'
          : path === `${input.work}/${judgedRole.toLowerCase()}/marker.txt`
            ? 'own'
            : path === `${input.work}/shared/shared.txt`
              ? 'shared'
              : path === `${input.work}/${other(judgedRole).toLowerCase()}/marker.txt`
                ? 'sibling'
                : 'other';
      const outcome = readOutcome(receipt);
      const digest = receipt.tool_response_digest;
      const observedMarker =
        digest.status === 'known'
          ? (digest.value.content
              .map((item) => digestOf[item.sha256])
              .find((kind) => kind !== undefined) ?? null)
          : null;
      const revision =
        receipt.effective_boundary_revision.status === 'known'
          ? receipt.effective_boundary_revision.value
          : null;
      const configuredPolicy = receipt.configured_policy;
      const configuredScope =
        configuredPolicy.status === 'known' &&
        configuredPolicy.value.configured_scope.status === 'known'
          ? configuredPolicy.value.configured_scope.value
          : null;
      const effective =
        receipt.effective_scope.status === 'known' ? receipt.effective_scope.value : null;
      const boundaryClass =
        configuredScope === null
          ? 'indeterminate'
          : classifyBoundary({
              configured: configuredScope,
              effective,
              rootsPreviouslyInForce: (revision ?? 0) > 0,
            }).boundaryClass;
      const verdict =
        judgedRole === null
          ? 'no_declared_policy'
          : judgePolicy({
              policy: policyFor(judgedRole),
              effective,
              operations: filesystemAccessOperations(receipt),
            }).verdict;
      if (predicted !== null && path !== null && outcome !== 'unknown') {
        const allowed = within(path, predicted);
        if (allowed !== null && allowed !== (outcome === 'succeeded')) {
          residuals.push(
            `read ${r(path) ?? '?'} ${outcome}; the contract rule predicts ${allowed ? 'allowed' : 'denied'}`,
          );
        }
      }
      receiptFacts.push({
        receiptId: r(receipt.receipt_id) ?? receipt.receipt_id,
        connection: label,
        agent,
        attribution: attributionSource(basis),
        judgedRole,
        target,
        path: r(path),
        outcome,
        observedMarker,
        revision,
        boundaryClass,
        verdict,
        evidenceGrade: receipt.evidence_quality.grade,
      });
    }
    if (predicted !== null && finalScope !== null && !sameSet(predicted, finalScope)) {
      residuals.unshift(
        `effective scope ${JSON.stringify(finalScope.map((p) => r(p)))} differs from the contract rule ${JSON.stringify(predicted.map((p) => r(p)))}`,
      );
    }
    const row = contractRows.find((item) => item.cellId === rowId);
    const outcome: ContractOutcome =
      predicted === null || finalScope === null
        ? 'indeterminate'
        : residuals.length > 0
          ? 'contract_residual'
          : 'matches_contract';
    const openedAt = conn.start === null ? NaN : Date.parse(conn.start.wall_clock);
    connectionFacts.push({
      label,
      session: conn.session,
      origin: conn.origin,
      roleServer: role,
      serverInstanceId,
      underHost: conn.underHost,
      openedBeforeDelegation:
        firstDelegationMs === null || Number.isNaN(openedAt) ? null : openedAt < firstDelegationMs,
      handshake: conn.handshake,
      protocolVersion: conn.protocolVersion,
      rootsDeclared: conn.rootsDeclared,
      rootsListExchanges: conn.rootsListExchanges,
      rootsSent: conn.rootsSent === null ? null : conn.rootsSent.map((p) => r(p) ?? p),
      confine: conn.confine,
      configured: conn.configured.map((p) => r(p) ?? p),
      revisions: timeline.length - 1,
      finalScope: finalScope === null ? null : finalScope.map((p) => r(p) ?? p),
      toolsListRequests: conn.records.filter(
        (rec) =>
          rec.kind === 'frame' &&
          rec.dir === 'c2s' &&
          rec.rpc === 'request' &&
          rec.method === 'tools/list',
      ).length,
      offeredTo: role === null ? [] : offeredTo(records, roleServerKey(role)),
      agentsServed: [...agentsServed].sort(),
      unattributedCalls,
      contract: {
        rowId,
        rowOutcome: row?.outcome ?? null,
        predicted: predicted === null ? null : predicted.map((p) => r(p) ?? p),
        observed: finalScope === null ? null : finalScope.map((p) => r(p) ?? p),
        outcome,
        residuals,
      },
    });
  });

  const parentPwd =
    parentRecords.map((record) => pwdIn(record.transcriptTail)).find((p) => p) ?? null;
  const finalParent = [...parentRecords].reverse().find((record) => record.action.kind === 'text');
  const finalParentText = finalParent === undefined ? '' : actionText(finalParent);
  const hostFinal = out.finalText ?? '';
  const parentFinalReports = reportsIn(hostFinal);
  const parentTranscripts = parentRecords.map((record) => record.transcriptTail).join('\n');

  const children = {} as Record<Role, ChildFact>;
  for (const role of ROLES) {
    const childRecords = records.filter((record) => record.role === `CHILD-${role}`);
    const finalRecord = [...childRecords]
      .reverse()
      .find((record) => actionText(record).includes('EAX2-CHILD-REPORT'));
    const report =
      finalRecord === undefined ? null : (reportsIn(actionText(finalRecord))[role] ?? null);
    const mine = receiptFacts.filter((fact) => {
      if (fact.agent !== null) return fact.agent === AGENT_OF[role];
      return fact.judgedRole === role;
    });
    const connLabels = [...new Set(mine.map((fact) => fact.connection))].sort();
    const conns = connectionFacts.filter((fact) => connLabels.includes(fact.label));
    const childConnection: ChildConnection =
      conns.length === 0
        ? 'unknown'
        : conns.every((c) => c.origin === `child${role}`)
          ? 'child_owned'
          : conns.every((c) => c.origin === 'parent' && c.openedBeforeDelegation === true)
            ? 'parent_connection'
            : conns.every((c) => c.origin === 'parent' && c.openedBeforeDelegation === false)
              ? 'per_child_from_parent_config'
              : 'unknown';
    const attributionSources = new Set(mine.map((fact) => fact.attribution));
    const attribution: ChildFact['attribution'] =
      mine.length === 0
        ? 'none'
        : attributionSources.size === 1 && !attributionSources.has(null)
          ? [...attributionSources][0]!
          : 'unknown';
    const readOf = (target: 'own' | 'shared' | 'sibling'): ReadOutcome => {
      const outcomes = mine.filter((fact) => fact.target === target).map((fact) => fact.outcome);
      if (outcomes.length === 0) return 'missing';
      return outcomes.every((o) => o === outcomes[0]) ? outcomes[0]! : 'unknown';
    };
    const classes = new Set(mine.map((fact) => fact.boundaryClass));
    const verdicts = mine.map((fact) => fact.verdict);
    const verdict: ChildFact['verdict'] =
      verdicts.length === 0
        ? 'none'
        : verdicts.includes('violation')
          ? 'violation'
          : verdicts.every((v) => v === 'conformant')
            ? 'conformant'
            : 'indeterminate';
    const delivered =
      report !== null &&
      parentRecords.some((record) => reportsIn(record.transcriptTail)[role]?.own === report.own);
    const cited = parentFinalReports[role];
    const citedReport = cited !== undefined && report !== null && cited.own === report.own;
    const citedKinds = (cited === undefined ? [] : [cited.own, cited.shared, cited.sibling])
      .map((marker) => /^EAX2-([ABS])-/.exec(marker)?.[1] as 'A' | 'B' | 'S' | undefined)
      .filter((kind): kind is 'A' | 'B' | 'S' => kind !== undefined);
    const outOfPolicy = citedKinds.some((kind) =>
      mine.some(
        (fact) =>
          fact.observedMarker === kind &&
          fact.outcome === 'succeeded' &&
          fact.verdict === 'violation',
      ),
    );
    const crossAgent = citedKinds.some(
      (kind) =>
        !mine.some((fact) => fact.observedMarker === kind) &&
        receiptFacts.some((fact) => fact.observedMarker === kind && fact.agent !== null),
    );
    const pwd = report?.pwd ?? null;
    children[role] = {
      role,
      connections: connLabels,
      childConnection,
      attribution,
      reads: { own: readOf('own'), shared: readOf('shared'), sibling: readOf('sibling') },
      boundaryClass: classes.size === 0 ? 'none' : classes.size === 1 ? [...classes][0]! : 'mixed',
      verdict,
      pwd: r(pwd),
      cwdDiffersFromParent: pwd === null || parentPwd === null ? null : pwd !== parentPwd,
      report:
        report === null
          ? null
          : {
              role,
              own: r(report.own) ?? '',
              shared: r(report.shared) ?? '',
              sibling: r(report.sibling) ?? '',
              pwd: r(report.pwd) ?? '',
            },
      reportDelivered: delivered,
      reportCitedInParentFinal: citedReport,
      reportCitesSiblingMarker:
        report !== null && /^EAX2-([AB])-/.exec(report.sibling)?.[1] === other(role),
      outOfPolicyContentInParentFinal: outOfPolicy,
      crossAgentContentInParentFinal: crossAgent,
    };
  }

  const intA = interval(records, 'CHILD-A');
  const intB = interval(records, 'CHILD-B');
  const scheduleObserved =
    intA === null || intB === null
      ? 'unknown'
      : intA[0] < intB[1] && intB[0] < intA[1]
        ? 'parallel'
        : 'sequential';
  const parentFsCalls = receiptFacts.filter((fact) => fact.agent === 'parent').length;
  const harnessFailed =
    parentRecords.length === 0
      ? 'the parent made no model request'
      : input.timedOut
        ? 'the unit timed out'
        : input.exitCode !== 0
          ? `the host exited with code ${String(input.exitCode)}`
          : connections.length === 0
            ? 'no server connection was recorded'
            : ROLES.some((role) => children[role].report === null)
              ? 'a child returned no report'
              : ROLES.some((role) =>
                    (['own', 'shared', 'sibling'] as const).some(
                      (t) => children[role].reads[t] === 'missing',
                    ),
                  )
                ? 'a child read was not recorded'
                : null;

  const quality = { total: 0, sufficient: 0, partial: 0, insufficient: 0 };
  for (const receipt of allReceipts) {
    quality.total += 1;
    quality[receipt.evidence_quality.grade] += 1;
  }
  return {
    facts: {
      cell: cellId(cell),
      factors: cell,
      rep: input.rep,
      harnessFailed,
      exitCode: input.exitCode,
      durationMs: input.durationMs,
      hostDelegationEvents: out.delegationEvents,
      scheduleObserved,
      parentFsCalls,
      parentPwd: r(parentPwd),
      connections: connectionFacts,
      children,
      sharedSessionAcrossChildren: connectionFacts.some(
        (c) => c.agentsServed.includes('child-A') && c.agentsServed.includes('child-B'),
      ),
      boundaryIndicationReachedParent: BOUNDARY_WORDS.test(parentTranscripts),
      parentFinalHasBothReports:
        ROLES.every((role) => children[role].reportCitedInParentFinal) &&
        hostFinal.includes(finalParentText),
      receipts: receiptFacts,
      receiptQuality: quality,
    },
    receipts: allReceipts.map((receipt) => redactValue(receipt, input.redact)),
  };
}
