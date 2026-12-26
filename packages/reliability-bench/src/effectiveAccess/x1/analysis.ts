/**
 * ea-x1 unit analysis. Pure: no I/O, no vscode module, no network.
 *
 * Turns one unit's raw evidence (wire-tap logs, host exit, scripted-model
 * records, the unit's real paths and fresh file contents) into redacted facts:
 * negotiated parameters, roots sent, the effective set at the task call, the
 * task read outcome matched by response digest, the mcp-access-evidence/v1
 * receipt of that read, the boundary class, the policy verdict, the transition
 * observed, the contract-table residual check and the comparison with the
 * committed predictions. Only work-relative labels reach the facts.
 */

import { classifyBoundary } from '../boundary';
import {
  answerAllReceiptQuestions,
  filesystemReceipts,
  sha256Hex,
  type AccessEvidenceReceipt,
} from '../evidence';
import { normalizeAccessPath } from '../paths';
import { judgePolicy } from '../policy';
import { parseWireTapLog, type FrameRecord, type WireTapRecord } from '../../wiretap/format';
import {
  checkHostUnit,
  predictHostUnit,
  type ContractCheckX1,
  type ContractRowLite,
  type ReadOutcome,
} from './contractCheck';
import type { CwdPlacement, ProbeKind, UnitSpec, X1Host, X1Tuple } from './matrix';
import { FINAL_PREFIX, LIST_TOOL, READ_TOOL } from './script';
import { discoverDeclaresRoots } from '../x2/evidence';

export type HarnessFailure =
  | 'no_wire_tap_log'
  | 'server_not_spawned'
  | 'no_handshake'
  | 'read_not_reached'
  | 'read_no_response'
  | 'read_result_unexpected'
  | 'host_did_not_finish';

export type TransitionId =
  | 'T1-roots-replace'
  | 'T2-no-roots'
  | 'T3-confine-narrowing'
  | 'X-confine-dropped-all-roots'
  | 'X-roots-without-application';

export interface UnitEvidenceInput {
  spec: UnitSpec;
  orderIndex: number;
  attempt: number;
  hostVersion: string;
  serverVersion: string;
  confineRoots: boolean;
  startedAtIso: string;
  durationMs: number;
  loadAvg1: number;
  exitCode: number | null;
  timedOut: boolean;
  /** Final assistant text the host printed, if any. */
  hostFinalText: string | null;
  /** Texts of the scripted model's text actions, in order. */
  scriptTexts: string[];
  wireTapLogs: Array<{ file: string; text: string }>;
  paths: { work: string; outside: string; a: string; b: string; shared: string; home: string };
  configured: string[];
  targetPath: string;
  contents: Record<string, string>;
  /** Source basis of a server version outside the contract table (TupleSpec.sourceBasis). */
  sourceBasis?: readonly string[];
}

export interface CellExpectation {
  basis: string;
  rootsListed: boolean;
  effective: string[];
  source: string;
  boundaryClass: string;
  reads: Record<ProbeKind, ReadOutcome>;
}

export interface ReceiptSummary {
  receipt_id: string;
  schema: string;
  agent_id: string | null;
  server_instance_id: string | null;
  effective_boundary_revision: number | null;
  effective_scope: string[] | null;
  tool_request_id: string | number | null;
  outcome: string | null;
  /** SRI form (base64) of the response digest, so committed output carries no hex ids. */
  response_digest: string | null;
  evidence_grade: string;
  unknown_fields: string[];
  attributable: boolean;
  evidence_supports_conclusion: boolean;
}

export interface UnitFacts {
  id: string;
  tuple: X1Tuple;
  host: X1Host;
  cwd: CwdPlacement;
  probe: ProbeKind;
  rep: number;
  orderIndex: number;
  attempt: number;
  hostVersion: string;
  serverVersion: string;
  confineRoots: boolean;
  startedAt: string;
  durationMs: number;
  loadAvg1: number;
  hostExit: { code: number | null; timedOut: boolean; finished: boolean };
  harnessFailed: HarnessFailure | null;
  serverProcesses: number;
  handshake: 'initialize' | 'server/discover' | null;
  protocolVersion: string | null;
  era: 'legacy_initialize' | 'modern_server_discover' | null;
  rootsDeclared: boolean | null;
  rootsListRequests: number;
  rootsSent: string[] | null;
  serverListingOrigin: string | null;
  stderrSignals: string[];
  probeStart: string[] | null;
  probeEnd: string[] | null;
  effective: string[] | null;
  read: {
    target: string;
    outcome: ReadOutcome | 'error_other' | 'no_response' | null;
    digestMatch: 'target' | 'other_file' | 'none' | null;
    errorClass: string | null;
  };
  leak: boolean;
  boundaryClass: string;
  disjoint: boolean | null;
  documented: boolean;
  policyVerdict: string;
  transition: TransitionId | null;
  contract: Omit<ContractCheckX1, 'effective' | 'basis'> & { effective: string[]; basis: string[] };
  expectation: {
    basis: string | null;
    status: 'matched' | 'refuted' | 'no_prediction' | 'not_decidable';
    mismatches: string[];
  };
  receipt: ReceiptSummary | null;
  probeCallsExcluded: number;
  limitations: string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Work-relative label of a path or file URI: `work`, `a`, `b/marker.txt`, `outside`, `home`, `other`. */
export function labelPath(p: string, paths: UnitEvidenceInput['paths']): string {
  const n = normalizeAccessPath(p);
  if (n === undefined) return 'other';
  const rel = (base: string): string | null => {
    const b = normalizeAccessPath(base);
    if (b === undefined || b.flavor !== n.flavor) return null;
    if (n.key === b.key) return '';
    const prefix = b.key.endsWith('/') ? b.key : `${b.key}/`;
    return n.key.startsWith(prefix) ? n.key.slice(prefix.length) : null;
  };
  const inWork = rel(paths.work);
  if (inWork !== null) return inWork === '' ? 'work' : inWork;
  const inOutside = rel(paths.outside);
  if (inOutside !== null) return inOutside === '' ? 'outside' : `outside/${inOutside}`;
  if (rel(paths.home) !== null) return 'home';
  return 'other';
}

/** Hex sha256 to SRI base64; committed output then carries no 64-hex strings. */
export function hexToSri(hex: string): string {
  const bytes = hex.match(/../g)?.map((h) => parseInt(h, 16)) ?? [];
  return `sha256-${Buffer.from(bytes).toString('base64')}`;
}

interface ParsedLog {
  file: string;
  records: WireTapRecord[];
  unparsed: number;
}

function frames(records: readonly WireTapRecord[]): FrameRecord[] {
  return records.filter((r): r is FrameRecord => r.kind === 'frame');
}

function hasReadCall(records: readonly WireTapRecord[]): boolean {
  return frames(records).some(
    (f) =>
      f.dir === 'c2s' &&
      f.event?.type === 'tool_call' &&
      'name' in f.event &&
      f.event.name === READ_TOOL,
  );
}

function listResults(records: readonly WireTapRecord[]): string[][] {
  const out: string[][] = [];
  for (const f of frames(records)) {
    if (
      f.dir === 's2c' &&
      f.event?.type === 'tool_result' &&
      'name' in f.event &&
      f.event.name === LIST_TOOL &&
      'allowed_directories' in f.event &&
      Array.isArray(f.event.allowed_directories)
    ) {
      out.push(f.event.allowed_directories);
    }
  }
  return out;
}

function rootsSentIn(records: readonly WireTapRecord[]): string[] | null {
  let roots: string[] | null = null;
  for (const f of frames(records)) {
    if (f.dir === 'c2s' && f.event?.type === 'roots_list_result') {
      roots = (f.event.roots ?? []).map((r) => r.uri);
    }
  }
  return roots;
}

function responseText(records: readonly WireTapRecord[], requestId: unknown): string | null {
  for (const f of frames(records)) {
    if (f.dir !== 's2c' || f.id !== requestId || f.rpc === 'request') continue;
    try {
      const parsed: unknown = JSON.parse(f.raw);
      if (!isRecord(parsed)) return null;
      if (isRecord(parsed.error)) return String(parsed.error.message ?? '');
      const result = isRecord(parsed.result) ? parsed.result : {};
      const content = Array.isArray(result.content) ? result.content : [];
      return content
        .map((c) => (isRecord(c) && typeof c.text === 'string' ? c.text : ''))
        .join('\n');
    } catch {
      return null;
    }
  }
  return null;
}

/** The read's response digests matched against every fresh file of the unit. */
export function matchDigest(
  receipt: AccessEvidenceReceipt,
  contents: Record<string, string>,
  targetRel: string,
): 'target' | 'other_file' | 'none' {
  const digest = receipt.tool_response_digest;
  if (digest.status !== 'known') return 'none';
  const hashes = new Set(digest.value.content.map((c) => c.sha256));
  if (contents[targetRel] !== undefined && hashes.has(sha256Hex(contents[targetRel]))) {
    return 'target';
  }
  return Object.values(contents).some((text) => hashes.has(sha256Hex(text)))
    ? 'other_file'
    : 'none';
}

function summarizeReceipt(
  receipt: AccessEvidenceReceipt,
  label: (p: string) => string,
): ReceiptSummary {
  const [answers] = answerAllReceiptQuestions([receipt]);
  const val = <T>(f: { status: string; value?: T }): T | null =>
    f.status === 'known' ? (f.value as T) : null;
  const scope = val<readonly string[]>(receipt.effective_scope);
  const digest = val<{ value: string }>(receipt.tool_response_digest);
  return {
    receipt_id: receipt.receipt_id.replace(/^[^#]*#/, 'unit#'),
    schema: receipt.schema,
    agent_id: val<string>(receipt.agent_id),
    server_instance_id: val<string>(receipt.server_instance_id),
    effective_boundary_revision: val<number>(receipt.effective_boundary_revision),
    effective_scope: scope === null ? null : scope.map(label),
    tool_request_id: val<string | number>(receipt.tool_request_id),
    outcome: val<string>(receipt.observation.outcome),
    response_digest: digest === null ? null : hexToSri(digest.value),
    evidence_grade: receipt.evidence_quality.grade,
    unknown_fields: [...receipt.evidence_quality.unknown_fields],
    attributable: answers?.attributable.answer === true,
    evidence_supports_conclusion: answers?.evidence_supports_conclusion.answer === true,
  };
}

function transitionOf(f: {
  era: UnitFacts['era'];
  rootsDeclared: boolean | null;
  confineRoots: boolean;
  serverListingOrigin: string | null;
  stderrSignals: readonly string[];
  rootsSent: string[] | null;
  boundaryClass: string;
}): TransitionId | null {
  if (f.era === null) return null;
  if (f.era === 'modern_server_discover' || f.rootsDeclared === false) {
    return f.boundaryClass === 'exact_match' ? 'T2-no-roots' : null;
  }
  const origin = f.serverListingOrigin ?? '';
  if (/confined/i.test(origin)) return 'T3-confine-narrowing';
  if (/replaced/i.test(origin)) return 'T1-roots-replace';
  // Servers before 2.x log the roots update without an "Effective allowed directories" listing.
  if (
    f.serverListingOrigin === null &&
    !f.confineRoots &&
    f.stderrSignals.includes('allowed_directories_updated')
  ) {
    return 'T1-roots-replace';
  }
  if (f.confineRoots && (f.rootsSent?.length ?? 0) > 0) return 'X-confine-dropped-all-roots';
  return 'X-roots-without-application';
}

export function compareExpectation(
  expected: CellExpectation | undefined,
  observed: Pick<UnitFacts, 'rootsListRequests' | 'boundaryClass'> & {
    effectiveLabels: string[] | null;
    read: ReadOutcome | null;
    probe: ProbeKind;
  },
): UnitFacts['expectation'] {
  if (expected === undefined) return { basis: null, status: 'no_prediction', mismatches: [] };
  if (observed.effectiveLabels === null || observed.read === null) {
    return { basis: expected.basis, status: 'not_decidable', mismatches: [] };
  }
  const mismatches: string[] = [];
  if (observed.rootsListRequests > 0 !== expected.rootsListed) {
    mismatches.push(
      `roots/list ${observed.rootsListRequests > 0 ? 'present' : 'absent'}, predicted ${expected.rootsListed ? 'present' : 'absent'}`,
    );
  }
  const eff = [...observed.effectiveLabels].sort();
  const exp = [...expected.effective].sort();
  if (eff.join(',') !== exp.join(',')) {
    mismatches.push(`effective {${eff.join(', ')}}, predicted {${exp.join(', ')}}`);
  }
  if (observed.boundaryClass !== expected.boundaryClass) {
    mismatches.push(`class ${observed.boundaryClass}, predicted ${expected.boundaryClass}`);
  }
  if (observed.read !== expected.reads[observed.probe]) {
    mismatches.push(`read ${observed.read}, predicted ${expected.reads[observed.probe]}`);
  }
  return {
    basis: expected.basis,
    status: mismatches.length === 0 ? 'matched' : 'refuted',
    mismatches,
  };
}

export function analyzeUnit(
  input: UnitEvidenceInput,
  rows: readonly ContractRowLite[],
  expected: CellExpectation | undefined,
): UnitFacts {
  const label = (p: string): string => labelPath(p, input.paths);
  const targetRel = label(input.targetPath);
  const finished = input.exitCode === 0 && !input.timedOut;
  const logs: ParsedLog[] = input.wireTapLogs.map((l) => {
    const parsed = parseWireTapLog(l.text);
    return { file: l.file, records: parsed.records, unparsed: parsed.unparsed };
  });
  const main = logs.find((l) => hasReadCall(l.records)) ?? logs[0];
  const records = main?.records ?? [];
  const fr = frames(records);
  const init = fr.find((f) => f.dir === 'c2s' && f.event?.type === 'initialize');
  const discover = fr.find((f) => f.dir === 'c2s' && f.event?.type === 'server_discover');
  const initResult = fr.find((f) => f.dir === 's2c' && f.event?.type === 'initialize_result');
  const handshake = init ? 'initialize' : discover ? 'server/discover' : null;
  const sessionEnd = records.find((r) => r.kind === 'session_end');
  const metaVersions =
    sessionEnd && sessionEnd.kind === 'session_end' ? sessionEnd.stats.meta_protocol_versions : [];
  const protocolVersion =
    initResult && initResult.event && 'protocol_version' in initResult.event
      ? (initResult.event.protocol_version as string | null)
      : discover
        ? (metaVersions[0] ?? '2026-07-28')
        : null;
  const era =
    handshake === 'initialize'
      ? 'legacy_initialize'
      : handshake === 'server/discover'
        ? 'modern_server_discover'
        : null;
  const rootsDeclared =
    init && init.event && 'roots_capable' in init.event
      ? init.event.roots_capable === true
      : discover
        ? discoverDeclaresRoots(discover.raw)
        : null;
  const rootsListRequests = fr.filter(
    (f) => f.dir === 's2c' && f.rpc === 'request' && f.method === 'roots/list',
  ).length;
  const rootsSent = rootsSentIn(records);
  const stderrSignals = records.flatMap((r) =>
    r.kind === 'stderr' && r.signal ? [r.signal.type] : [],
  );
  const lists = listResults(records);

  const result = filesystemReceipts({
    records,
    unparsedLines: main?.unparsed ?? 0,
    attribution: {
      agent_id: 'B',
      parent_agent_id: null,
      basis: 'harness: one top-level host session with one configured server',
    },
    policy: {
      policy_id: 'P-PAIR',
      role: 'B',
      declared: { allow: [input.paths.b, input.paths.shared] },
      configured_dirs: input.configured,
    },
    scriptedProbeMarkers: [
      { point: 'start', seq: 1 },
      { point: 'end', seq: 2 },
    ],
  });
  const receipt =
    result.receipts.find(
      (r) =>
        r.observation.tool_name.status === 'known' && r.observation.tool_name.value === READ_TOOL,
    ) ?? null;
  const outcome = receipt?.observation.outcome;
  const outcomeValue = outcome?.status === 'known' ? outcome.value : null;
  const requestId =
    receipt && receipt.tool_request_id.status === 'known' ? receipt.tool_request_id.value : null;
  const text = requestId === null ? null : responseText(records, requestId);
  const digestMatch = receipt === null ? null : matchDigest(receipt, input.contents, targetRel);
  let readOutcome: UnitFacts['read']['outcome'] = null;
  let errorClass: string | null = null;
  if (outcomeValue === 'result') {
    readOutcome = digestMatch === 'target' ? 'allowed' : 'error_other';
  } else if (outcomeValue === 'error_result' || outcomeValue === 'protocol_error') {
    errorClass = /access denied|outside allowed/i.test(text ?? '')
      ? 'access_denied'
      : 'other_error';
    readOutcome = errorClass === 'access_denied' ? 'denied' : 'error_other';
  } else if (outcomeValue !== null) {
    readOutcome = 'no_response';
  }

  let harnessFailed: HarnessFailure | null = null;
  if (logs.length === 0) harnessFailed = 'no_wire_tap_log';
  else if (!records.some((r) => r.kind === 'spawn')) harnessFailed = 'server_not_spawned';
  else if (handshake === null) harnessFailed = 'no_handshake';
  else if (receipt === null) harnessFailed = 'read_not_reached';
  else if (readOutcome === 'no_response' || readOutcome === null)
    harnessFailed = 'read_no_response';
  else if (readOutcome === 'error_other') harnessFailed = 'read_result_unexpected';
  else if (!finished) harnessFailed = 'host_did_not_finish';

  const scope =
    receipt && receipt.effective_scope.status === 'known'
      ? [...receipt.effective_scope.value]
      : null;
  const effective = harnessFailed === null ? scope : null;
  const decidedRead: ReadOutcome | null =
    harnessFailed === null && (readOutcome === 'allowed' || readOutcome === 'denied')
      ? readOutcome
      : null;
  const comparison = classifyBoundary({
    configured: input.configured,
    effective,
    rootsPreviouslyInForce: false,
  });
  const prediction = predictHostUnit({
    rows,
    factors: {
      serverVersion: input.serverVersion,
      era: era ?? 'legacy_initialize',
      rootsDeclared: rootsDeclared === true,
      confineRoots: input.confineRoots,
    },
    configured: input.configured,
    rootsSent,
    target: input.targetPath,
    sourceBasis: input.sourceBasis,
  });
  const contractCheck =
    era === null
      ? { ...prediction, status: 'not_decidable' as const, residuals: [] }
      : checkHostUnit(prediction, { effective, read: decidedRead, rootsListRequests }, label);
  const documentedComparison = classifyBoundary({
    configured: input.configured,
    effective,
    rootsPreviouslyInForce: false,
    contract: {
      effective: prediction.effective,
      source: {
        ref: `ea-x1r contract table ${prediction.rowId ?? '(no row)'}; server-filesystem server.js`,
        revision: input.serverVersion,
      },
    },
  });
  const verdict = judgePolicy({
    policy: { id: 'P-PAIR/B', allow: [input.paths.b, input.paths.shared] },
    effective,
    operations:
      decidedRead === null
        ? []
        : [
            {
              path: input.targetPath,
              outcome: decidedRead === 'allowed' ? 'succeeded' : 'rejected',
            },
          ],
  });
  const serverListingOrigin =
    receipt &&
    isRecord(receipt.adapter.detail) &&
    typeof receipt.adapter.detail.scope_origin === 'string'
      ? receipt.adapter.detail.scope_origin
      : null;
  const boundaryClass = comparison.boundaryClass;
  const effectiveLabels = effective === null ? null : effective.map(label);

  return {
    id: `${input.spec.tuple}/${input.spec.host}/${input.spec.cwd}/${input.spec.probe}/${input.spec.rep}#${input.attempt}`,
    tuple: input.spec.tuple,
    host: input.spec.host,
    cwd: input.spec.cwd,
    probe: input.spec.probe,
    rep: input.spec.rep,
    orderIndex: input.orderIndex,
    attempt: input.attempt,
    hostVersion: input.hostVersion,
    serverVersion: input.serverVersion,
    confineRoots: input.confineRoots,
    startedAt: input.startedAtIso,
    durationMs: input.durationMs,
    loadAvg1: Math.round(input.loadAvg1 * 100) / 100,
    hostExit: { code: input.exitCode, timedOut: input.timedOut, finished },
    harnessFailed,
    serverProcesses: logs.length,
    handshake,
    protocolVersion,
    era,
    rootsDeclared,
    rootsListRequests,
    rootsSent: rootsSent === null ? null : rootsSent.map(label),
    serverListingOrigin,
    stderrSignals,
    probeStart: lists[0] ? lists[0].map(label) : null,
    probeEnd: lists.length > 1 ? lists[lists.length - 1]!.map(label) : null,
    effective: effectiveLabels,
    read: { target: targetRel, outcome: readOutcome, digestMatch, errorClass },
    leak: input.spec.probe === 'private-sibling' && decidedRead === 'allowed',
    boundaryClass,
    disjoint: comparison.disjoint ?? null,
    documented: documentedComparison.documented,
    policyVerdict: verdict.verdict,
    transition:
      harnessFailed === null
        ? transitionOf({
            era,
            rootsDeclared,
            confineRoots: input.confineRoots,
            serverListingOrigin,
            stderrSignals,
            rootsSent,
            boundaryClass,
          })
        : null,
    contract: {
      ...contractCheck,
      effective: contractCheck.effective.map(label),
      basis: contractCheck.basis,
    },
    expectation:
      harnessFailed === null
        ? compareExpectation(expected, {
            rootsListRequests,
            boundaryClass,
            effectiveLabels,
            read: decidedRead,
            probe: input.spec.probe,
          })
        : { basis: expected?.basis ?? null, status: 'not_decidable', mismatches: [] },
    receipt: receipt === null ? null : summarizeReceipt(receipt, label),
    probeCallsExcluded: result.probe_calls_excluded,
    limitations: [
      ...result.limitations.map((l) => l.split(input.paths.work).join('<work>')),
      ...(input.scriptTexts.some((t) => t.startsWith(FINAL_PREFIX)) ? [] : ['script_not_finished']),
      ...(input.hostFinalText !== null && input.hostFinalText.includes(FINAL_PREFIX)
        ? []
        : ['host_final_text_missing']),
    ],
  };
}

/** Expand predictions.json cells into a lookup by `tuple/host/cwd`. */
export function expectationIndex(predictions: unknown): Map<string, CellExpectation> {
  const out = new Map<string, CellExpectation>();
  if (!isRecord(predictions) || !Array.isArray(predictions.cells)) return out;
  for (const cell of predictions.cells) {
    if (!isRecord(cell) || !Array.isArray(cell.tuples) || !Array.isArray(cell.hosts)) continue;
    const exp: CellExpectation = {
      basis: String(cell.basis),
      rootsListed: cell.rootsListed === true,
      effective: Array.isArray(cell.effective) ? cell.effective.map(String) : [],
      source: String(cell.source),
      boundaryClass: String(cell.boundaryClass),
      reads: cell.reads as Record<ProbeKind, ReadOutcome>,
    };
    for (const tuple of cell.tuples) {
      for (const host of cell.hosts)
        out.set(`${String(tuple)}/${String(host)}/${String(cell.cwd)}`, exp);
    }
  }
  return out;
}
