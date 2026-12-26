/**
 * ea-x0 evidence: pure parsing and aggregation. Importable without the vscode
 * module, no network, no filesystem. Turns one unit's raw capture (host
 * output, scripted-model records, probe logs) into redacted facts, then
 * aggregates facts per host into one result per property. A result is
 * qualified only from observed evidence; arguments the scripted model chose
 * never count as attribution.
 */

import type { ModelRequestRecord, ScriptedToolCall } from './scriptedModel';
import {
  CHILD_ROLES,
  childResultsIn,
  noncesIn,
  pwdIn,
  resultPwdIn,
  type ChildRole,
  type X0Host,
  type X0Unit,
} from './script';
import { roleFromUserTexts } from './wire';

export const PROPERTY_IDS = [
  'native_child_creation',
  'independent_child_cwd',
  'independent_child_mcp_config',
  'independent_server_connection',
  'concurrent_children',
  'parent_consumes_child_result',
  'per_child_tool_attribution',
] as const;

export type PropertyId = (typeof PROPERTY_IDS)[number];
export type PropertyResult = 'qualified' | 'unsupported' | 'inconclusive' | 'harness_failed';
export type AttributionSource = 'host_child_id' | 'child_owned_server';
export type PredictionVerdict = 'matched' | 'hypothesis_refuted' | 'no_prediction' | 'undecided';

export const CONNECTION_IDENTITY_REASON =
  'This series did not use the ea-w1 passive wire-tap recorder, so connection identity (server_instance_id) is unobserved. Process identity is recorded per child; for stdio one process carries one connection, but the recorder has not confirmed it.';

export interface RawProbeLog {
  file: string;
  events: Array<Record<string, unknown>>;
}

export interface UnitInput {
  host: X0Host;
  unit: X0Unit;
  rep: number;
  exitCode: number | null;
  timedOut: boolean;
  durationMs: number;
  hostPid: number | null;
  stdout: string;
  modelRecords: ModelRequestRecord[];
  probeLogs: RawProbeLog[];
  delegationSchemas: Record<string, unknown>;
  redact: Array<[string, string]>;
}

export interface ProbeCall {
  note: string | null;
  nonce: string | null;
  startMs: number;
  endMs: number | null;
  meta: Record<string, unknown> | null;
}

export interface ProbeInstance {
  file: string;
  tag: string;
  pid: number;
  startTicks: string;
  underHost: boolean;
  protocolVersion: string | null;
  clientName: string | null;
  declaresRoots: boolean;
  roots: string[];
  calls: ProbeCall[];
}

export interface HostOutput {
  delegationEvents: number;
  childIdByRole: Partial<Record<ChildRole, string>>;
  parentId: string | null;
  toolCallChild: Record<string, ChildRole>;
  finalText: string | null;
}

export interface UnitFacts {
  host: X0Host;
  unit: X0Unit;
  rep: number;
  harnessFailed: string | null;
  exitCode: number | null;
  durationMs: number;
  hostDelegationEvents: number;
  childRolesWithOwnRequests: ChildRole[];
  delegationParams: Record<string, string[]>;
  cwd: { parent: string | null; A: string | null; B: string | null };
  childCwdDiffers: Record<ChildRole, boolean | null>;
  instances: Array<{
    label: string;
    tag: string;
    underHost: boolean;
    protocolVersion: string | null;
    client: string | null;
    declaresRoots: boolean;
    roots: string[];
    calls: number;
  }>;
  served: { parent: string | null; A: string | null; B: string | null };
  servedTag: { parent: string | null; A: string | null; B: string | null };
  childProcessesDistinct: boolean | null;
  childSharesParentProcess: Record<ChildRole, boolean | null>;
  overlap: { model: boolean | null; server: boolean | null };
  consumed: Record<ChildRole, boolean>;
  hostOutputHasParentFinal: boolean;
  attribution: Record<ChildRole, AttributionSource | null>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function str(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

const UUID = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const LONG_HEX = /\b[0-9a-f]{40,64}\b/gi;

/** Replace absolute paths with labels and drop machine-identifying ids. */
export function redactText(text: string, pairs: ReadonlyArray<[string, string]>): string {
  let out = text;
  const ordered = [...pairs]
    .filter(([from]) => from.length > 1)
    .sort((a, b) => b[0].length - a[0].length);
  for (const [from, to] of ordered) {
    out = out.split(from).join(to);
  }
  return out.replace(UUID, '<uuid>').replace(LONG_HEX, '<hex>');
}

export function parseProbeLog(log: RawProbeLog, hostPid: number | null): ProbeInstance {
  const instance: ProbeInstance = {
    file: log.file,
    tag: 'untagged',
    pid: 0,
    startTicks: '',
    underHost: false,
    protocolVersion: null,
    clientName: null,
    declaresRoots: false,
    roots: [],
    calls: [],
  };
  const open = new Map<string, ProbeCall>();
  for (const event of log.events) {
    const kind = event.event;
    if (kind === 'start') {
      instance.tag = str(event.tag) ?? instance.tag;
      instance.pid = typeof event.pid === 'number' ? event.pid : 0;
      const chain = Array.isArray(event.ancestry) ? event.ancestry : [];
      const self = chain[0];
      instance.startTicks = isRecord(self) ? (str(self.startTicks) ?? '') : '';
      instance.underHost =
        hostPid !== null && chain.some((entry) => isRecord(entry) && entry.pid === hostPid);
    } else if (kind === 'initialize') {
      instance.protocolVersion = str(event.protocolVersion);
      instance.clientName = isRecord(event.clientInfo) ? str(event.clientInfo.name) : null;
      instance.declaresRoots =
        isRecord(event.capabilities) && event.capabilities.roots !== undefined;
    } else if (kind === 'roots_response') {
      const result = isRecord(event.result) ? event.result : {};
      const roots = Array.isArray(result.roots) ? result.roots : [];
      instance.roots = roots.flatMap((root) =>
        isRecord(root) && str(root.uri) ? [String(root.uri)] : [],
      );
    } else if (kind === 'call_start') {
      const args = isRecord(event.args) ? event.args : {};
      const call: ProbeCall = {
        note: str(args.note),
        nonce: null,
        startMs: typeof event.atMs === 'number' ? event.atMs : 0,
        endMs: null,
        meta: isRecord(event.meta) ? event.meta : null,
      };
      instance.calls.push(call);
      open.set(String(event.call), call);
    } else if (kind === 'call_end') {
      const call = open.get(String(event.call));
      if (call !== undefined) {
        call.nonce = str(event.nonce);
        call.endMs = typeof event.atMs === 'number' ? event.atMs : null;
      }
    }
  }
  return instance;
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

function roleIn(text: string | null): ChildRole | null {
  const role = text === null ? null : roleFromUserTexts([text]);
  return role === 'CHILD-A' ? 'A' : role === 'CHILD-B' ? 'B' : null;
}

function emptyOutput(): HostOutput {
  return {
    delegationEvents: 0,
    childIdByRole: {},
    parentId: null,
    toolCallChild: {},
    finalText: null,
  };
}

/** Claude stream-json: Agent tool_use ids name children; parent_tool_use_id tags child events. */
export function parseClaudeStream(stdout: string): HostOutput {
  const out = emptyOutput();
  for (const event of jsonLines(stdout)) {
    if (event.type === 'system' && event.subtype === 'task_started') {
      out.delegationEvents += 1;
    }
    if (event.type === 'system' && event.subtype === 'init') {
      out.parentId = str(event.session_id);
    }
    if (event.type === 'result') {
      out.finalText = str(event.result) ?? out.finalText;
    }
    if (event.type !== 'assistant' || !isRecord(event.message)) continue;
    const content = Array.isArray(event.message.content) ? event.message.content : [];
    const parentToolUse = str(event.parent_tool_use_id);
    for (const block of content) {
      if (!isRecord(block) || block.type !== 'tool_use') continue;
      const id = str(block.id);
      if (id === null) continue;
      const input = isRecord(block.input) ? block.input : {};
      if (block.name === 'Agent' && parentToolUse === null) {
        const role = roleIn(str(input.prompt));
        if (role !== null) out.childIdByRole[role] = id;
      }
      if (parentToolUse !== null && String(block.name).endsWith('whoami')) {
        const role = (Object.entries(out.childIdByRole) as Array<[ChildRole, string]>).find(
          ([, agentId]) => agentId === parentToolUse,
        )?.[0];
        if (role !== undefined) out.toolCallChild[id] = role;
      }
    }
  }
  return out;
}

/** Codex exec --json: spawn_agent items carry the receiver thread id of each child. */
export function parseCodexJsonl(stdout: string): HostOutput {
  const out = emptyOutput();
  for (const event of jsonLines(stdout)) {
    if (event.type === 'thread.started') {
      out.parentId = str(event.thread_id);
    }
    if (event.type !== 'item.completed' || !isRecord(event.item)) continue;
    const item = event.item;
    if (item.type === 'agent_message') {
      out.finalText = str(item.text);
    }
    if (item.type === 'collab_tool_call' && item.tool === 'spawn_agent') {
      const receivers = Array.isArray(item.receiver_thread_ids) ? item.receiver_thread_ids : [];
      const role = roleIn(str(item.prompt));
      const receiver = str(receivers[0]);
      if (receiver !== null) out.delegationEvents += 1;
      if (role !== null && receiver !== null) out.childIdByRole[role] = receiver;
    }
  }
  return out;
}

/** Gemini stream-json: invoke_agent tool_use plus a successful tool_result per child. */
export function parseGeminiStream(stdout: string): HostOutput {
  const out = emptyOutput();
  const invokeIds = new Map<string, ChildRole | null>();
  let tail = '';
  for (const event of jsonLines(stdout)) {
    if (event.type === 'init') {
      out.parentId = str(event.session_id);
    }
    if (event.type === 'tool_use' && event.tool_name === 'invoke_agent') {
      const params = isRecord(event.parameters) ? event.parameters : {};
      invokeIds.set(String(event.tool_id), roleIn(str(params.prompt)));
      tail = '';
    }
    if (event.type === 'tool_result' && invokeIds.has(String(event.tool_id))) {
      if (event.status === 'success') out.delegationEvents += 1;
      tail = '';
    }
    if (event.type === 'message' && event.role === 'assistant') {
      tail += str(event.content) ?? '';
      out.finalText = tail;
    }
  }
  return out;
}

export function parseHostOutput(host: X0Host, stdout: string): HostOutput {
  if (host === 'claude') return parseClaudeStream(stdout);
  if (host === 'codex') return parseCodexJsonl(stdout);
  return parseGeminiStream(stdout);
}

function intervalsOverlap(a: [number, number] | null, b: [number, number] | null): boolean | null {
  if (a === null || b === null) return null;
  return a[0] < b[1] && b[0] < a[1];
}

function roleInterval(records: ModelRequestRecord[], role: string): [number, number] | null {
  const mine = records.filter((record) => record.role === role);
  if (mine.length === 0) return null;
  return [Math.min(...mine.map((r) => r.startMs)), Math.max(...mine.map((r) => r.endMs))];
}

function actionText(record: ModelRequestRecord): string {
  if (record.action.kind === 'text') return record.action.text;
  return record.action.calls.map((call: ScriptedToolCall) => JSON.stringify(call.args)).join(' ');
}

function schemaParams(schema: unknown): string[] {
  return isRecord(schema) && isRecord(schema.properties)
    ? Object.keys(schema.properties).sort()
    : [];
}

function hostChildIdMatches(
  host: X0Host,
  out: HostOutput,
  call: ProbeCall,
  role: ChildRole,
): boolean {
  const meta = call.meta ?? {};
  if (host === 'claude') {
    const toolUseId = str(meta['claudecode/toolUseId']);
    return toolUseId !== null && out.toolCallChild[toolUseId] === role;
  }
  if (host === 'codex') {
    const turn = isRecord(meta['x-codex-turn-metadata']) ? meta['x-codex-turn-metadata'] : {};
    const childId = out.childIdByRole[role];
    return (
      childId !== undefined &&
      str(turn.thread_id) === childId &&
      out.parentId !== null &&
      str(turn.parent_thread_id) === out.parentId
    );
  }
  return false;
}

/** The server nonce each child returned in its result line. */
export function childFinalsOf(
  records: readonly ModelRequestRecord[],
): Record<ChildRole, { nonce: string | null; pwd: string | null }> {
  const out = {} as Record<ChildRole, { nonce: string | null; pwd: string | null }>;
  for (const role of CHILD_ROLES) {
    const finalRecord = [...records]
      .sort((a, b) => a.seq - b.seq)
      .filter((record) => record.role === `CHILD-${role}`)
      .reverse()
      .find((record) => actionText(record).includes('EAX0-CHILD-RESULT'));
    const text = finalRecord === undefined ? '' : actionText(finalRecord);
    out[role] = { nonce: noncesIn(text)[0] ?? null, pwd: resultPwdIn(text) };
  }
  return out;
}

/** The nonce the parent's own probe call returned, read before any child result arrived. */
export function parentNonceOf(records: readonly ModelRequestRecord[]): string | null {
  return (
    [...records]
      .sort((a, b) => a.seq - b.seq)
      .filter((record) => record.role === 'PARENT')
      .filter((record) => !record.transcriptTail.includes('EAX0-ROLE:CHILD-'))
      .map((record) => noncesIn(record.transcriptTail)[0])
      .find((n) => n !== undefined) ?? null
  );
}

export function analyzeUnit(input: UnitInput): UnitFacts {
  const r = (text: string | null): string | null =>
    text === null ? null : redactText(text, input.redact);
  const out = parseHostOutput(input.host, input.stdout);
  const records = [...input.modelRecords].sort((a, b) => a.seq - b.seq);
  const parentRecords = records.filter((record) => record.role === 'PARENT');
  const instances = input.probeLogs.map((log) => parseProbeLog(log, input.hostPid));
  const labelOf = new Map<ProbeInstance, string>();
  instances
    .slice()
    .sort((a, b) => a.pid - b.pid)
    .forEach((instance, index) => labelOf.set(instance, `proc-${index + 1}`));

  const parentPwd =
    parentRecords.map((record) => pwdIn(record.transcriptTail)).find((p) => p) ?? null;
  const childFinal = childFinalsOf(records);

  const servedBy = (nonce: string | null): { instance: ProbeInstance; call: ProbeCall } | null => {
    if (nonce === null) return null;
    for (const instance of instances) {
      const call = instance.calls.find((item) => item.nonce === nonce);
      if (call !== undefined) return { instance, call };
    }
    return null;
  };
  const parentNonce = parentNonceOf(records);
  const parentServed = servedBy(parentNonce);
  const childServed = {
    A: servedBy(childFinal.A?.nonce ?? null),
    B: servedBy(childFinal.B?.nonce ?? null),
  };

  const finalParent = [...parentRecords].reverse().find((record) => record.action.kind === 'text');
  const finalParentText = finalParent === undefined ? '' : actionText(finalParent);
  const consumed = {} as Record<ChildRole, boolean>;
  const attribution = {} as Record<ChildRole, AttributionSource | null>;
  const childCwdDiffers = {} as Record<ChildRole, boolean | null>;
  const childSharesParentProcess = {} as Record<ChildRole, boolean | null>;
  for (const role of CHILD_ROLES) {
    const nonce = childFinal[role]?.nonce ?? null;
    const delivered = parentRecords.some(
      (record) => nonce !== null && childResultsIn(record.transcriptTail)[role] === nonce,
    );
    consumed[role] = nonce !== null && delivered && finalParentText.includes(nonce);
    const served = childServed[role];
    attribution[role] =
      served === null
        ? null
        : hostChildIdMatches(input.host, out, served.call, role)
          ? 'host_child_id'
          : served.instance.tag === `child${role}`
            ? 'child_owned_server'
            : null;
    const pwd = childFinal[role]?.pwd ?? null;
    childCwdDiffers[role] = pwd === null || parentPwd === null ? null : pwd !== parentPwd;
    childSharesParentProcess[role] =
      served === null || parentServed === null ? null : served.instance === parentServed.instance;
  }

  const serverInterval = (role: ChildRole): [number, number] | null => {
    const call = childServed[role]?.call;
    return call === undefined || call.endMs === null ? null : [call.startMs, call.endMs];
  };

  const childRolesWithOwnRequests = CHILD_ROLES.filter((role) =>
    records.some((record) => record.role === `CHILD-${role}`),
  );
  const harnessFailed =
    parentRecords.length === 0
      ? 'the parent made no model request'
      : input.timedOut
        ? 'the unit timed out'
        : input.exitCode !== 0
          ? `the host exited with code ${String(input.exitCode)}`
          : null;

  const delegationParams: Record<string, string[]> = {};
  for (const [name, schema] of Object.entries(input.delegationSchemas)) {
    delegationParams[name] = schemaParams(schema);
  }

  return {
    host: input.host,
    unit: input.unit,
    rep: input.rep,
    harnessFailed,
    exitCode: input.exitCode,
    durationMs: input.durationMs,
    hostDelegationEvents: out.delegationEvents,
    childRolesWithOwnRequests,
    delegationParams,
    cwd: { parent: r(parentPwd), A: r(childFinal.A?.pwd ?? null), B: r(childFinal.B?.pwd ?? null) },
    childCwdDiffers,
    instances: instances.map((instance) => ({
      label: labelOf.get(instance) ?? 'proc-?',
      tag: instance.tag,
      underHost: instance.underHost,
      protocolVersion: instance.protocolVersion,
      client: instance.clientName,
      declaresRoots: instance.declaresRoots,
      roots: instance.roots.map((root) => r(root) ?? root),
      calls: instance.calls.length,
    })),
    served: {
      parent: parentServed === null ? null : (labelOf.get(parentServed.instance) ?? null),
      A: childServed.A === null ? null : (labelOf.get(childServed.A.instance) ?? null),
      B: childServed.B === null ? null : (labelOf.get(childServed.B.instance) ?? null),
    },
    servedTag: {
      parent: parentServed?.instance.tag ?? null,
      A: childServed.A?.instance.tag ?? null,
      B: childServed.B?.instance.tag ?? null,
    },
    childProcessesDistinct:
      childServed.A === null || childServed.B === null
        ? null
        : childServed.A.instance !== childServed.B.instance,
    childSharesParentProcess,
    overlap: {
      model: intervalsOverlap(roleInterval(records, 'CHILD-A'), roleInterval(records, 'CHILD-B')),
      server: intervalsOverlap(serverInterval('A'), serverInterval('B')),
    },
    consumed,
    hostOutputHasParentFinal:
      out.finalText !== null && finalParentText !== '' && out.finalText.includes(finalParentText),
    attribution,
  };
}

export interface PropertyRow {
  property: PropertyId;
  result: PropertyResult;
  mode: string | null;
  evidence: string[];
  reason: string | null;
  prediction: string | null;
  verdict: PredictionVerdict;
}

function both<T>(
  facts: UnitFacts,
  pick: (role: ChildRole) => T,
  ok: (value: T) => boolean,
): boolean {
  return CHILD_ROLES.every((role) => ok(pick(role)));
}

function tally(
  units: UnitFacts[],
  test: (facts: UnitFacts) => boolean,
): { yes: number; n: number } {
  return { yes: units.filter(test).length, n: units.length };
}

/** qualified when every unit is positive, unsupported when every unit is explicitly negative. */
export function decide<T>(
  units: readonly T[],
  isYes: (facts: T) => boolean,
  isNo: (facts: T) => boolean,
): { result: PropertyResult; yes: number; no: number; n: number } {
  const yes = units.filter(isYes).length;
  const no = units.filter(isNo).length;
  const n = units.length;
  const result: PropertyResult =
    n === 0
      ? 'harness_failed'
      : yes === n
        ? 'qualified'
        : no === n
          ? 'unsupported'
          : 'inconclusive';
  return { result, yes, no, n };
}

export function comparePrediction(
  prediction: string | null,
  result: PropertyResult,
  defaultModeResult: PropertyResult | null,
): PredictionVerdict {
  if (prediction === null) return 'no_prediction';
  if (result === 'inconclusive' || result === 'harness_failed') return 'undecided';
  if (prediction.startsWith('unsupported by default')) {
    return defaultModeResult === 'unsupported' && result === 'qualified'
      ? 'matched'
      : 'hypothesis_refuted';
  }
  if (prediction.startsWith('qualified')) {
    return result === 'qualified' ? 'matched' : 'hypothesis_refuted';
  }
  if (prediction.startsWith('unsupported')) {
    return result === 'unsupported' ? 'matched' : 'hypothesis_refuted';
  }
  return 'no_prediction';
}

const CWD_MECHANISM: Record<X0Host, string> = {
  claude: 'Agent isolation: "worktree"',
  codex: 'none offered',
  'gemini-cli': 'none offered',
};

export function aggregateHost(
  host: X0Host,
  all: UnitFacts[],
  predictions: Partial<Record<PropertyId, string | null>>,
): PropertyRow[] {
  const valid = all.filter((facts) => facts.host === host && facts.harnessFailed === null);
  const failed = all.filter((facts) => facts.host === host && facts.harnessFailed !== null);
  const byUnit = (unit: X0Unit): UnitFacts[] => valid.filter((facts) => facts.unit === unit);
  const shared = byUnit('shared');
  const inline = byUnit('inline');
  const cwdUnits = byUnit('cwd');
  const rows: PropertyRow[] = [];
  const push = (
    property: PropertyId,
    result: PropertyResult,
    mode: string | null,
    evidence: string[],
    reason: string | null = null,
    defaultMode: PropertyResult | null = null,
  ): void => {
    const prediction = predictions[property] ?? null;
    rows.push({
      property,
      result,
      mode,
      evidence:
        failed.length > 0
          ? [
              ...evidence,
              `${failed.length} unit(s) harness_failed and excluded: ${[...new Set(failed.map((f) => f.harnessFailed))].join('; ')}`,
            ]
          : evidence,
      reason,
      prediction,
      verdict: comparePrediction(prediction, result, defaultMode),
    });
  };

  const creation = decide(
    valid,
    (f) => f.hostDelegationEvents >= 2 && f.childRolesWithOwnRequests.length === 2,
    (f) => f.hostDelegationEvents === 0 && f.childRolesWithOwnRequests.length === 0,
  );
  push('native_child_creation', creation.result, null, [
    `${creation.yes}/${creation.n} units: the host emitted a delegation event per child and each child made model requests in its own context`,
  ]);

  const params =
    valid.find((f) => Object.keys(f.delegationParams).length > 0)?.delegationParams ?? {};
  const paramText = Object.entries(params)
    .map(([name, list]) => `${name}(${list.join(', ')})`)
    .join('; ');
  const sameCwd = tally(shared, (f) =>
    both(
      f,
      (role) => f.childCwdDiffers[role],
      (v) => v === false,
    ),
  );
  const movedCwd = tally(shared, (f) =>
    both(
      f,
      (role) => f.childCwdDiffers[role],
      (v) => v === true,
    ),
  );
  const defaultCwd: PropertyResult =
    sameCwd.n === 0
      ? 'harness_failed'
      : sameCwd.yes === sameCwd.n
        ? 'unsupported'
        : movedCwd.yes === movedCwd.n
          ? 'qualified'
          : 'inconclusive';
  const sharedCwdLine = `${sameCwd.yes}/${sameCwd.n} default units: each child's shell reported the parent's cwd`;
  if (cwdUnits.length > 0) {
    const moved = decide(
      cwdUnits,
      (f) =>
        both(
          f,
          (role) => f.childCwdDiffers[role],
          (v) => v === true,
        ),
      (f) =>
        both(
          f,
          (role) => f.childCwdDiffers[role],
          (v) => v === false,
        ),
    );
    const mechanismRoots = cwdUnits[0]?.instances.find((i) => i.tag === 'parent')?.roots ?? [];
    push(
      'independent_child_cwd',
      moved.result,
      CWD_MECHANISM[host],
      [
        `${moved.yes}/${moved.n} ${CWD_MECHANISM[host]} units: each child's shell reported its own cwd (${cwdUnits[0]?.cwd.A ?? '?'}, ${cwdUnits[0]?.cwd.B ?? '?'}) apart from the parent's (${cwdUnits[0]?.cwd.parent ?? '?'})`,
        sharedCwdLine,
        `In the worktree units the shared parent server kept roots ${JSON.stringify(mechanismRoots)}, so the child's shell cwd and its MCP roots differ`,
      ],
      null,
      defaultCwd,
    );
  } else {
    push(
      'independent_child_cwd',
      defaultCwd === 'unsupported' ? 'unsupported' : defaultCwd,
      null,
      [
        sharedCwdLine,
        `Delegation tool parameters offered: ${paramText || 'none captured'}; none sets a child cwd`,
      ],
      null,
      defaultCwd,
    );
  }

  const ownConfig = decide(
    inline,
    (f) =>
      both(
        f,
        (role) => f.servedTag[role],
        (tag) => tag !== null && tag.startsWith('child'),
      ),
    (f) =>
      both(
        f,
        (role) => f.servedTag[role],
        (tag) => tag === 'parent',
      ),
  );
  const inlineTags = [...new Set(inline.flatMap((f) => [f.servedTag.A, f.servedTag.B]))].join(', ');
  push('independent_child_mcp_config', ownConfig.result, INLINE_MECHANISM[host], [
    `${ownConfig.yes}/${ownConfig.n} child-config units: the server instance that served each child's call was launched from that child's own config (served tags: ${inlineTags || 'none'})`,
    `Default units: children were served from the parent's server config (tags: ${[...new Set(shared.flatMap((f) => [f.servedTag.A, f.servedTag.B]))].join(', ') || 'none'})`,
  ]);

  const describe = (units: UnitFacts[], label: string): string => {
    const shares = units.filter((f) =>
      both(
        f,
        (role) => f.childSharesParentProcess[role],
        (v) => v === true,
      ),
    ).length;
    const distinct = units.filter(
      (f) =>
        f.childProcessesDistinct === true &&
        both(
          f,
          (role) => f.childSharesParentProcess[role],
          (v) => v === false,
        ),
    ).length;
    return `${label}: ${shares}/${units.length} units had both children on the parent's server process (shared session); ${distinct}/${units.length} had one process per child, distinct from the parent's`;
  };
  push(
    'independent_server_connection',
    creation.yes > 0 ? 'inconclusive' : creation.result,
    null,
    [
      describe(shared, 'Default units'),
      describe(inline, 'Child-config units'),
      ...(cwdUnits.length ? [describe(cwdUnits, 'Worktree units')] : []),
    ],
    creation.yes > 0 ? CONNECTION_IDENTITY_REASON : null,
  );

  const overlap = decide(
    valid,
    (f) => f.overlap.model === true && f.overlap.server === true,
    (f) => f.overlap.model === false,
  );
  push('concurrent_children', overlap.result, null, [
    `${overlap.yes}/${overlap.n} units: the two children's model-request intervals overlapped and their held probe calls (1.5 s each) overlapped on the server`,
  ]);

  const consumed = decide(
    valid,
    (f) =>
      both(
        f,
        (role) => f.consumed[role],
        (v) => v,
      ) && f.hostOutputHasParentFinal,
    (f) =>
      both(
        f,
        (role) => f.consumed[role],
        (v) => !v,
      ) &&
      both(
        f,
        (role) => f.servedTag[role],
        (tag) => tag !== null,
      ),
  );
  push('parent_consumes_child_result', consumed.result, null, [
    `${consumed.yes}/${consumed.n} units: the server nonce each child received reached the parent's context inside the child's result, the parent's final output cited both, and the host's own output carried that final output`,
  ]);

  const modes: Array<[string, UnitFacts[]]> = [
    ['default', shared],
    ['child-config', inline],
    ['worktree', cwdUnits],
  ];
  const lines: string[] = [];
  let best: { mode: string; sources: string } | null = null;
  for (const [mode, units] of modes) {
    if (units.length === 0) continue;
    const ok = tally(units, (f) =>
      both(
        f,
        (role) => f.attribution[role],
        (v) => v !== null,
      ),
    );
    const sources = [
      ...new Set(
        units.flatMap((f) =>
          CHILD_ROLES.map((role) => f.attribution[role]).filter((v) => v !== null),
        ),
      ),
    ].join(', ');
    lines.push(
      `${mode} units: ${ok.yes}/${ok.n} attributed both children's calls (${sources || 'none'})`,
    );
    if (ok.yes === ok.n && best === null) best = { mode, sources };
  }
  lines.push(HOST_ID_NOTE[host]);
  const attributed = decide(
    valid,
    (f) =>
      both(
        f,
        (role) => f.attribution[role],
        (v) => v !== null,
      ),
    (f) =>
      both(
        f,
        (role) => f.attribution[role],
        (v) => v === null,
      ) &&
      both(
        f,
        (role) => f.servedTag[role],
        (tag) => tag !== null,
      ),
  );
  push(
    'per_child_tool_attribution',
    best !== null
      ? 'qualified'
      : attributed.result === 'qualified'
        ? 'inconclusive'
        : attributed.result,
    best === null ? null : `${best.mode} (${best.sources})`,
    lines,
  );
  return rows;
}

const HOST_ID_NOTE: Record<X0Host, string> = {
  claude:
    'host_child_id: the parent_tool_use_id on each child stream-json tool_use, matched to the claudecode/toolUseId meta on the MCP request the probe received',
  codex:
    'host_child_id: the child thread_id and parent_thread_id in x-codex-turn-metadata on the MCP request, matched to the receiver_thread_ids of exec --json spawn_agent items (app-server items were not used)',
  'gemini-cli':
    'Gemini emits no per-child id here: stream-json carries no child tool events and the MCP request meta holds only a random progressToken, so attribution needs a server process launched from a child-only config',
};

const INLINE_MECHANISM: Record<X0Host, string> = {
  claude: 'custom agent with inline mcpServers (--agents)',
  codex: 'agent role with config_file ([agents.<role>])',
  'gemini-cli': 'user agent with inline mcp_servers (~/.gemini/agents)',
};
