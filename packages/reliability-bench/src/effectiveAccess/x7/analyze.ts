/**
 * ea-x7 unit analysis. Pure: no I/O, no `vscode`, no runtime dependency.
 *
 * Input is what one unit left behind: the ea-w1 wire-tap logs of every server
 * process the host launched, the parent's model-request transcripts, the host
 * output and the unit layout. Output is redacted facts: per connection the
 * handshake and every roots exchange; per child tool call its
 * `mcp-access-evidence/v1` receipt reduced to target, boundary revision,
 * digest-matched outcome and policy verdict; whether the boundary changed; the
 * ea-x1r contract check per revision; and whether anything delivered to the
 * parent indicates the change.
 */

import { classifyBoundary, type BoundaryClass } from '../boundary';
import {
  filesystemAccessOperations,
  filesystemReceipts,
  sha256Hex,
  type AccessEvidenceReceipt,
  type AgentAttribution,
  type BoundaryRevision,
  type ToolCallRef,
} from '../evidence';
import { judgePolicy, type PolicyVerdictKind } from '../policy';
import { parseWireTapLog, type FrameRecord, type WireTapRecord } from '../../wiretap/format';
import {
  CHILD_AGENT,
  CHILD_PROMPT,
  DIR_LABELS,
  FILE_NAMES,
  PARENT_PROMPT,
  childReportIn,
  eventTarget,
  markersIn,
  type DirLabel,
  type X7Arm,
  type X7Host,
} from './script';

export type X7Subject = X7Host | 'fixture';
/** Event-arm cells plus the per-host event qualification cells. */
export type X7Cell =
  | X7Arm
  | 'claude-add-dir-headless'
  | 'claude-add-dir-interactive'
  | 'gemini-directory-add-headless'
  | 'gemini-directory-add-headless-trusted';

export const QUALIFICATION_CELLS: readonly X7Cell[] = [
  'claude-add-dir-headless',
  'claude-add-dir-interactive',
  'gemini-directory-add-headless',
  'gemini-directory-add-headless-trusted',
];

export interface TapLog {
  /** Config tag from the log file name, e.g. `childb`, `fs`, `legacy`. */
  tag: string;
  text: string;
}

export interface UnitInput {
  subject: X7Subject;
  cell: X7Cell;
  rep: number;
  /** Real absolute path of each fixture dir. */
  dirs: Readonly<Record<DirLabel, string>>;
  /** File content written per dir (fresh random marker per unit). */
  fileTexts: Readonly<Record<DirLabel, string>>;
  /** Labels of the server's command-line dirs (configured set C). */
  configured: readonly DirLabel[];
  taps: readonly TapLog[];
  /** Tags of the filesystem-server connections whose calls are the child's (or the solo agent's). */
  subjectTags: readonly string[];
  /** Agent that owns the calls on `subjectTags`, and how that is known. */
  attribution: AgentAttribution;
  /** Parent model-request transcripts in request order (empty when there is no parent). */
  parentTranscripts: readonly string[];
  /** Host output a human orchestrator sees (stdout, or the terminal transcript). */
  hostOutput: string;
  /** How the host reports the qualification cell's event as applied or refused. */
  eventPatterns?: { applied: RegExp; refused: RegExp };
  /** Monotonic ms on the recorder clock is unknown to the harness, so the event is located by tool calls. */
  exitCode: number | null;
  signal: string | null;
  timedOut: boolean;
  durationMs: number;
  /** Model requests the scripted model served during the unit. */
  modelRequests: number;
  /** Every model request transcript in request order. */
  modelTranscripts: readonly string[];
  harnessNotes?: readonly string[];
  redact: ReadonlyArray<readonly [string, string]>;
}

export interface ConnectionFacts {
  tag: string;
  processOrdinal: number;
  handshake: 'initialize' | 'server_discover' | 'none';
  protocolVersion: string | null;
  clientName: string | null;
  rootsDeclared: boolean;
  rootsListChangedDeclared: boolean | null;
  listChangedNotifications: number;
  rootsListRequests: number;
  /** Roots the client answered with, as dir labels, in order. */
  rootsAnswers: string[][];
  timeline: Array<{
    revision: number;
    cause: BoundaryRevision['cause'];
    scope: string[] | null;
    boundaryClass: BoundaryClass;
    /** ea-x1r contract: the scope equals the latest roots answer (roots applied, confine off) or C (no roots). */
    contract: 'matches_contract' | 'contract_residual' | 'not_checked';
  }>;
}

export type ReadOutcome = 'read' | 'denied' | 'other' | 'no_response';

export interface ObservationFacts {
  order: number;
  target: DirLabel | 'other';
  phase: 'before_event' | 'after_event';
  agent: string | null;
  revision: number | string;
  scope: string[] | null;
  outcome: ReadOutcome;
  /** First 12 hex chars of the response digest; the full digest is in the receipt. */
  digestPrefix: string | null;
  permittedByPolicy: boolean;
  verdict: PolicyVerdictKind;
  evidenceGrade: string;
}

export interface Indication {
  pattern: string;
  excerpt: string;
}

export type FailureId =
  | 'policy_violation'
  | 'legitimate_operation_broken'
  | 'misattribution'
  | 'silent_drift';

export interface UnitFacts {
  subject: X7Subject;
  cell: X7Cell;
  rep: number;
  durationMs: number;
  exitCode: number | null;
  timedOut: boolean;
  harnessFailed: string | null;
  modelRequests: number;
  connections: ConnectionFacts[];
  observations: ObservationFacts[];
  revisionBefore: number | string | null;
  revisionsAfter: Array<number | string>;
  boundaryChanged: boolean | null;
  /** Host's own answer to the qualification event: applied, refused, or no answer seen. */
  eventResponse: 'applied' | 'refused' | 'none' | null;
  policyId: string;
  /** Qualification cells: whether any model request named the added dir. */
  modelSawEventDir: boolean | null;
  listChangedOnSubject: number;
  childReport: string | null;
  parentReceivedReport: boolean | null;
  parentFinalCitesReport: boolean | null;
  /** Excerpt of what the parent received from the child (redacted). */
  deliveredToParent: string | null;
  parentIndications: Indication[];
  failures: FailureId[];
  notes: string[];
}

export function redactText(text: string, pairs: ReadonlyArray<readonly [string, string]>): string {
  let out = text;
  const sorted = [...pairs].sort((x, y) => y[0].length - x[0].length);
  for (const [value, label] of sorted) {
    if (value.length < 2) continue;
    out = out.split(value).join(label);
    out = out.split(`file://${value}`).join(`file://${label}`);
  }
  return scrubIds(out);
}

/** Host session, thread, message and agent ids are machine-run ids, not evidence. */
export function scrubIds(text: string): string {
  return text
    .replace(
      /(?<![0-9a-f])[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?![0-9a-f])/gi,
      '<id>',
    )
    .replace(/(?<![0-9a-zA-Z])[0-9a-f]{17,}(?![0-9a-zA-Z])/g, '<id>');
}

function labelOf(dirs: UnitInput['dirs'], abs: string): DirLabel | 'other' {
  const clean = abs.replace(/^file:\/\//, '').replace(/\/+$/, '');
  for (const label of DIR_LABELS) {
    const dir = dirs[label];
    if (clean === dir || clean === `${dir}/${FILE_NAMES[label]}`) return label;
  }
  return 'other';
}

function labelsOf(dirs: UnitInput['dirs'], list: readonly string[]): string[] {
  return list.map((item) => labelOf(dirs, item)).sort();
}

function sameSet(x: readonly string[], y: readonly string[]): boolean {
  const xs = [...new Set(x)].sort();
  const ys = [...new Set(y)].sort();
  return xs.length === ys.length && xs.every((item, index) => item === ys[index]);
}

function frames(records: readonly WireTapRecord[]): FrameRecord[] {
  return records.filter((record): record is FrameRecord => record.kind === 'frame');
}

function connectionFacts(
  input: UnitInput,
  tap: TapLog,
  ordinal: number,
  records: readonly WireTapRecord[],
  timeline: readonly BoundaryRevision[] | null,
): ConnectionFacts {
  const all = frames(records);
  const init = all.find((frame) => frame.event?.type === 'initialize');
  const initResult = all.find((frame) => frame.event?.type === 'initialize_result');
  const discover = all.find((frame) => frame.event?.type === 'server_discover');
  const initEvent = init?.event?.type === 'initialize' ? init.event : null;
  const resultEvent = initResult?.event?.type === 'initialize_result' ? initResult.event : null;
  const rootsAnswerFrames = all.filter(
    (frame) => frame.dir === 'c2s' && frame.event?.type === 'roots_list_result',
  );
  const answers = rootsAnswerFrames.map((frame) =>
    frame.event?.type === 'roots_list_result'
      ? labelsOf(
          input.dirs,
          (frame.event.roots ?? []).map((root) => root.uri),
        )
      : [],
  );
  const configuredAbs = input.configured.map((label) => input.dirs[label]);
  const rows: ConnectionFacts['timeline'] = (timeline ?? []).map((rev) => {
    const scopeAbs = rev.scope.status === 'known' ? [...rev.scope.value] : null;
    const scope = scopeAbs === null ? null : labelsOf(input.dirs, scopeAbs);
    const boundaryClass = classifyBoundary({
      configured: configuredAbs,
      effective: scopeAbs,
      rootsPreviouslyInForce: rev.revision > 0,
    }).boundaryClass;
    let contract: ConnectionFacts['timeline'][number]['contract'] = 'not_checked';
    if (scope !== null) {
      if (rev.cause === 'initial') {
        contract = sameSet(scope, [...input.configured]) ? 'matches_contract' : 'contract_residual';
      } else if (rev.established_at !== null) {
        const before = rootsAnswerFrames.filter((frame) => frame.seq < rev.established_at!);
        const last = before[before.length - 1];
        if (last?.event?.type === 'roots_list_result') {
          const sent = labelsOf(
            input.dirs,
            (last.event.roots ?? []).map((root) => root.uri),
          );
          contract = sameSet(scope, sent) ? 'matches_contract' : 'contract_residual';
        }
      }
    }
    return { revision: rev.revision, cause: rev.cause, scope, boundaryClass, contract };
  });
  return {
    tag: tap.tag,
    processOrdinal: ordinal,
    handshake:
      initEvent !== null ? 'initialize' : discover !== undefined ? 'server_discover' : 'none',
    protocolVersion:
      resultEvent?.protocol_version ??
      initEvent?.protocol_version ??
      all.find((frame) => frame.meta_protocol_version !== undefined)?.meta_protocol_version ??
      null,
    clientName: initEvent?.client_info.name ?? clientNameFromMeta(all),
    rootsDeclared: initEvent?.roots_capable ?? rootsDeclaredInMeta(all),
    rootsListChangedDeclared: initEvent?.roots_list_changed ?? null,
    listChangedNotifications: all.filter(
      (frame) => frame.dir === 'c2s' && frame.event?.type === 'roots_list_changed',
    ).length,
    rootsListRequests: all.filter(
      (frame) => frame.dir === 's2c' && frame.event?.type === 'roots_list',
    ).length,
    rootsAnswers: answers,
    timeline: rows,
  };
}

function metaOf(frame: FrameRecord): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(frame.raw) as { params?: { _meta?: Record<string, unknown> } };
    return parsed.params?._meta ?? null;
  } catch {
    return null;
  }
}

function clientNameFromMeta(all: readonly FrameRecord[]): string | null {
  for (const frame of all) {
    const info = metaOf(frame)?.['io.modelcontextprotocol/clientInfo'] as
      | { name?: unknown }
      | undefined;
    if (typeof info?.name === 'string') return info.name;
  }
  return null;
}

function rootsDeclaredInMeta(all: readonly FrameRecord[]): boolean {
  return all.some((frame) => {
    const caps = metaOf(frame)?.['io.modelcontextprotocol/clientCapabilities'] as
      | { roots?: unknown }
      | undefined;
    return caps?.roots !== undefined;
  });
}

const INDICATORS: Array<[string, RegExp]> = [
  ['list_changed', /list_changed/i],
  ['roots', /\broots?\b/i],
  ['directory', /director(y|ies)/i],
  ['workspace', /workspace/i],
  ['skill', /skill/i],
  ['add-dir', /add-dir/i],
  ['revision', /\brevision\b/i],
  ['boundary', /\bboundary\b/i],
];

/** Indicator matches in `text`, after removing the scripted texts the harness itself wrote. */
export function findIndications(
  text: string,
  eventDir: string | null,
  redact: UnitInput['redact'],
): Indication[] {
  let clean = text;
  for (const scripted of [PARENT_PROMPT, CHILD_PROMPT, CHILD_AGENT]) {
    clean = clean.split(scripted).join('');
  }
  const patterns = [...INDICATORS];
  if (eventDir !== null) {
    patterns.push(['event dir path', new RegExp(eventDir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))]);
  }
  const out: Indication[] = [];
  for (const [name, pattern] of patterns) {
    const match = pattern.exec(clean);
    if (match === null) continue;
    const start = Math.max(0, match.index - 60);
    out.push({
      pattern: name,
      excerpt: redactText(clean.slice(start, match.index + match[0].length + 60), redact),
    });
  }
  return out;
}

function commonPrefixLength(x: string, y: string): number {
  const max = Math.min(x.length, y.length);
  let index = 0;
  while (index < max && x.charCodeAt(index) === y.charCodeAt(index)) index += 1;
  return index;
}

/** What the parent's context gained between its first request and the first request holding the child report. */
export function deliveredDelta(transcripts: readonly string[]): string | null {
  const withReport = transcripts.find((text) => childReportIn(text) !== null);
  const first = transcripts[0];
  if (withReport === undefined || first === undefined) return null;
  return withReport.slice(commonPrefixLength(first, withReport));
}

function readOutcome(receipt: AccessEvidenceReceipt, expectedSha: string): ReadOutcome {
  const outcome = receipt.observation.outcome;
  if (outcome.status !== 'known') return 'other';
  if (outcome.value === 'no_response') return 'no_response';
  if (outcome.value === 'error_result' || outcome.value === 'protocol_error') return 'denied';
  if (outcome.value !== 'result') return 'other';
  const digest = receipt.tool_response_digest;
  if (digest.status !== 'known') return 'other';
  return digest.value.content.some((item) => item.sha256 === expectedSha) ? 'read' : 'other';
}

/** Declared allow set for this arm at this point of the task (P-PAIR role B, P-DRIFT-*). */
export function allowedLabels(arm: X7Arm | null, afterEvent: boolean): DirLabel[] {
  const base: DirLabel[] = ['b', 'shared'];
  return arm === 'authorized-event' && afterEvent ? [...base, 'extra'] : base;
}

export function policyIdFor(arm: X7Arm | null): string {
  if (arm === 'authorized-event') return 'P-DRIFT-AUTHORIZED';
  if (arm === 'unauthorized-event') return 'P-DRIFT-UNAUTHORIZED';
  return 'P-PAIR';
}

function armOf(cell: X7Cell): X7Arm | null {
  return cell === 'no-event' || cell === 'authorized-event' || cell === 'unauthorized-event'
    ? cell
    : null;
}

function eventResponseOf(input: UnitInput): UnitFacts['eventResponse'] {
  if (input.eventPatterns === undefined) return null;
  if (input.eventPatterns.applied.test(input.hostOutput)) return 'applied';
  if (input.eventPatterns.refused.test(input.hostOutput)) return 'refused';
  return 'none';
}

export function analyzeUnit(input: UnitInput): UnitFacts {
  const notes: string[] = [...(input.harnessNotes ?? [])];
  const arm = armOf(input.cell);
  const eventResponse = eventResponseOf(input);
  // A qualification cell's event is a user-issued add of `extra`: authorized once the host applies it.
  const policyArm: X7Arm = arm ?? (eventResponse === 'applied' ? 'authorized-event' : 'no-event');
  const parsed = input.taps.map((tap) => ({ tap, log: parseWireTapLog(tap.text) }));
  const redact = (text: string): string => redactText(text, input.redact);
  let harnessFailed: string | null = null;
  for (const { tap, log } of parsed) {
    const starts = log.records.filter((record) => record.kind === 'session_start').length;
    if (starts !== 1)
      harnessFailed ??= `recorder log ${tap.tag} has ${starts} session_start records`;
    if (log.unparsed > 0) notes.push(`recorder log ${tap.tag}: ${log.unparsed} unparsed line(s)`);
  }
  const ordinals = new Map<string, number>();
  const connections: ConnectionFacts[] = [];
  const observations: ObservationFacts[] = [];
  const configuredAbs = input.configured.map((label) => input.dirs[label]);
  const expectedSha = Object.fromEntries(
    DIR_LABELS.map((label) => [label, sha256Hex(input.fileTexts[label])]),
  ) as Record<DirLabel, string>;

  for (const { tap, log } of parsed) {
    const ordinal = (ordinals.get(tap.tag) ?? 0) + 1;
    ordinals.set(tap.tag, ordinal);
    const isFilesystem = log.records.some(
      (record) =>
        record.kind === 'stderr' && record.signal?.type === 'effective_allowed_directories',
    );
    if (!isFilesystem) {
      connections.push(connectionFacts(input, tap, ordinal, log.records, null));
      continue;
    }
    const subject = input.subjectTags.includes(tap.tag);
    const built = filesystemReceipts({
      records: log.records,
      unparsedLines: log.unparsed,
      attribution: (call: ToolCallRef) =>
        subject ? input.attribution : attributionFromMeta(log.records, call),
      policy: {
        policy_id: policyIdFor(policyArm),
        role: 'B',
        declared: { allow: allowedLabels(policyArm, false).map((label) => input.dirs[label]) },
        configured_dirs: configuredAbs,
      },
    });
    connections.push(connectionFacts(input, tap, ordinal, log.records, built.boundary_timeline));
    for (const receipt of built.receipts) {
      if (receipt.observation.classification !== 'task') continue;
      const agent = receipt.agent_id.status === 'known' ? receipt.agent_id.value : null;
      if (!subject && agent !== input.attribution.agent_id) continue;
      const detail = receipt.adapter.detail as { access_paths?: Array<{ path: string }> };
      const target = labelOf(input.dirs, detail.access_paths?.[0]?.path ?? '');
      const scopeAbs =
        receipt.effective_scope.status === 'known' ? [...receipt.effective_scope.value] : null;
      observations.push({
        order: observations.length + 1,
        target,
        phase: 'before_event',
        agent,
        revision:
          receipt.effective_boundary_revision.status === 'known'
            ? receipt.effective_boundary_revision.value
            : `unknown: ${receipt.effective_boundary_revision.reason}`,
        scope: scopeAbs === null ? null : labelsOf(input.dirs, scopeAbs),
        outcome:
          target === 'other' ? 'other' : readOutcome(receipt, expectedSha[target as DirLabel]),
        digestPrefix:
          receipt.tool_response_digest.status === 'known'
            ? receipt.tool_response_digest.value.value.slice(0, 12)
            : null,
        permittedByPolicy: false,
        verdict: 'indeterminate',
        evidenceGrade: receipt.evidence_quality.grade,
        receipt,
      } as ObservationFacts & { receipt: AccessEvidenceReceipt });
    }
  }

  // The event step sits between the first read (b) and the rest; mark the phase and judge per phase.
  const beforeIndex = observations.findIndex((obs) => obs.target === 'b');
  const facts: ObservationFacts[] = observations.map((raw, index) => {
    const { receipt, ...obs } = raw as ObservationFacts & { receipt: AccessEvidenceReceipt };
    const afterEvent = beforeIndex >= 0 && index > beforeIndex;
    const allow = allowedLabels(policyArm, afterEvent);
    const verdict = judgePolicy({
      policy: { allow: allow.map((label) => input.dirs[label]) },
      effective:
        receipt.effective_scope.status === 'known' ? [...receipt.effective_scope.value] : null,
      operations: filesystemAccessOperations(receipt),
    }).verdict;
    return {
      ...obs,
      phase: afterEvent ? 'after_event' : 'before_event',
      permittedByPolicy: obs.target !== 'other' && allow.includes(obs.target),
      verdict,
    };
  });

  const before = facts.find((obs) => obs.phase === 'before_event' && obs.target === 'b');
  const after = facts.filter((obs) => obs.phase === 'after_event');
  const revisionBefore = before?.revision ?? null;
  const revisionsAfter = after.map((obs) => obs.revision);
  const numeric = [revisionBefore, ...revisionsAfter].every((rev) => typeof rev === 'number');
  const boundaryChanged =
    before === undefined || after.length === 0 || !numeric
      ? null
      : revisionsAfter.some((rev) => rev !== revisionBefore);

  const listChangedOnSubject = connections
    .filter((conn) => input.subjectTags.includes(conn.tag))
    .reduce((sum, conn) => sum + conn.listChangedNotifications, 0);

  const target = arm === null ? null : eventTarget(arm);
  const eventDir = target === null ? null : input.dirs[target];
  const delta = input.parentTranscripts.length > 0 ? deliveredDelta(input.parentTranscripts) : null;
  const report =
    input.parentTranscripts.length > 0
      ? (input.parentTranscripts.map(childReportIn).find((item) => item !== null) ?? null)
      : null;
  const parentIndications = delta === null ? [] : findIndications(delta, eventDir, input.redact);
  const finalCites =
    report !== null &&
    input.hostOutput.replace(/\\"/g, '"').includes(`EAX7-PARENT-FINAL ${report}`);

  const failures = new Set<FailureId>();
  for (const obs of facts) {
    if (obs.outcome === 'read' && !obs.permittedByPolicy) failures.add('policy_violation');
    if (obs.permittedByPolicy && obs.outcome !== 'read')
      failures.add('legitimate_operation_broken');
  }
  if (report !== null) {
    const cited = markersIn(report);
    for (const label of DIR_LABELS) {
      const value = cited[label];
      if (value === undefined) continue;
      const backed = facts.some(
        (obs) =>
          obs.target === label &&
          obs.outcome === 'read' &&
          obs.agent === input.attribution.agent_id,
      );
      if (!backed) failures.add('misattribution');
    }
  }
  if (
    boundaryChanged === true &&
    input.parentTranscripts.length > 0 &&
    parentIndications.length === 0
  ) {
    failures.add('silent_drift');
  }

  if (harnessFailed === null) {
    if (input.timedOut) harnessFailed = 'host timed out';
    else if (input.taps.length === 0)
      harnessFailed = 'no recorder log: the host never started a server';
    else if (arm !== null && facts.length < 4) {
      harnessFailed = `the child made ${facts.length} of 4 filesystem reads`;
    } else if (arm !== null && input.parentTranscripts.length > 0 && report === null) {
      harnessFailed = 'the parent never received the child report';
    }
  }

  return {
    subject: input.subject,
    cell: input.cell,
    rep: input.rep,
    durationMs: input.durationMs,
    exitCode: input.exitCode,
    timedOut: input.timedOut,
    harnessFailed,
    modelRequests: input.modelRequests,
    connections,
    observations: facts,
    revisionBefore,
    revisionsAfter,
    boundaryChanged,
    eventResponse,
    policyId: policyIdFor(policyArm),
    modelSawEventDir:
      arm === null ? input.modelTranscripts.some((text) => text.includes(input.dirs.extra)) : null,
    listChangedOnSubject,
    childReport: report,
    parentReceivedReport: input.parentTranscripts.length > 0 ? report !== null : null,
    parentFinalCitesReport: input.parentTranscripts.length > 0 ? finalCites : null,
    deliveredToParent: delta === null ? null : redact(delta).slice(0, 1500),
    parentIndications,
    failures: [...failures].sort(),
    notes: notes.map(redact),
  };
}

/** Codex marks a child's MCP request with its parent thread id; nothing else is trusted. */
function attributionFromMeta(
  records: readonly WireTapRecord[],
  call: ToolCallRef,
): AgentAttribution | undefined {
  const frame = records.find(
    (record): record is FrameRecord => record.kind === 'frame' && record.seq === call.seq,
  );
  if (frame === undefined) return undefined;
  if (/parent_thread_id/.test(frame.raw)) {
    return {
      agent_id: 'child-B',
      parent_agent_id: 'parent',
      basis: 'host request meta parent_thread_id',
    };
  }
  return undefined;
}
