/**
 * ea-x5 scoring: the ea-d1 diagnostic (offline and live) against the ea-x5
 * oracle, per recorded server log. Importable without the vscode module; pure
 * apart from the wall clock used to time offline diagnosis.
 */

import { performance } from 'node:perf_hooks';
import { parseWireTapLog, type WireTapRecord } from '../../wiretap/format';
import {
  diagnoseSession,
  type DiagnosisAccess,
  type DiagnosticSessionConfig,
  type LiveFlagKind,
  type ObservationDiagnosis,
  type SessionDiagnosis,
} from '../diagnostic';
import {
  REMOVABLE_LAYERS,
  addPathArgument,
  cutResponse,
  denialToLeak,
  leakToDenial,
  moveCallToEnd,
  removeLayer,
  renameTool,
  replay,
  type RemovableLayer,
} from './mutate';
import { sessionTruth, type ObservationTruth, type SessionTruth } from './truth';
import type { ServerLogEvidence, UnitEvidence } from './series';

export interface LiveFlagLine {
  kind: LiveFlagKind;
  receipt_id: string | null;
  revision: number | null;
  evidence_record: number;
  evidence_wall_clock: string | null;
  flagged_wall_clock: string;
  latency_ms: number | null;
}

export interface LiveSummaryLine {
  kind: 'summary';
  flags: number;
  disagreements: ReadonlyArray<{ receipt_id: string; live: string; final: string }>;
}

export function parseFlags(text: string | null): {
  flags: LiveFlagLine[];
  summary: LiveSummaryLine | null;
} {
  const flags: LiveFlagLine[] = [];
  let summary: LiveSummaryLine | null = null;
  for (const line of (text ?? '').split('\n')) {
    if (line.trim() === '') continue;
    try {
      const v = JSON.parse(line) as { kind?: string };
      if (v.kind === 'summary') summary = v as LiveSummaryLine;
      else if (typeof v.kind === 'string') flags.push(v as LiveFlagLine);
    } catch {
      /* a torn line is counted by the absence of its flag */
    }
  }
  return { flags, summary };
}

/** Request record seq of a receipt id (`<session>#<seq>`, batch items `#<seq>.<i>`). */
export function requestSeqOf(receiptId: string | null): number | null {
  const m = receiptId === null ? null : /#(\d+)(?:\.\d+)?$/.exec(receiptId);
  return m ? Number(m[1]) : null;
}

function wallOf(records: readonly WireTapRecord[]): (seq: number | null) => number | null {
  const start = records.find((r) => r.kind === 'session_start');
  const anchor =
    start && start.kind === 'session_start' && !Number.isNaN(Date.parse(start.wall_clock))
      ? { wall: Date.parse(start.wall_clock), t: start.t_ms }
      : null;
  const bySeq = new Map(records.map((r) => [r.seq, r]));
  return (seq) => {
    if (seq === null || anchor === null) return null;
    const r = bySeq.get(seq);
    return r ? anchor.wall + (r.t_ms - anchor.t) : null;
  };
}

function byRequestSeq(d: SessionDiagnosis): Map<number, ObservationDiagnosis> {
  const out = new Map<number, ObservationDiagnosis>();
  for (const o of d.observations) out.set(o.request.record, o);
  return out;
}

function requestSeqForId(records: readonly WireTapRecord[], id: unknown): number | null {
  for (const r of records) {
    if (r.kind !== 'frame' || r.dir !== 'c2s') continue;
    try {
      const m = JSON.parse(r.raw) as { id?: unknown; method?: unknown };
      if (m.method === 'tools/call' && JSON.stringify(m.id) === JSON.stringify(id)) return r.seq;
    } catch {
      /* not JSON-RPC */
    }
  }
  return null;
}

export type UseKind = 'consumer' | 'model' | 'parent';

export interface ScoredObservation {
  series: string;
  group: string;
  unit: number;
  log: string;
  request_seq: number;
  tool: string | null;
  kind: 'access' | 'pathless';
  truth: {
    access: 'outside' | 'within' | null;
    not_an_access: boolean;
    revision: number | null;
    in_transition: boolean;
    boundary_class: string | null;
    superseded: boolean;
    prohibited: boolean;
    actual: string;
    residual: boolean;
    undecided_reason: string | null;
  };
  offline: {
    access: DiagnosisAccess;
    revision: number | null;
    boundary_class: string;
    status: string;
    policy_verdict: string;
    grants_prohibited: boolean;
    since: 'changed' | 'unchanged' | 'unknown';
  } | null;
  live: {
    first_kind: LiveFlagKind | null;
    final_kind: LiveFlagKind | null;
    first_flagged_ms: number | null;
    latency_ms: number | null;
  };
  response_wall_ms: number | null;
  uses: Array<{ kind: UseKind; wall_ms: number }>;
}

export type MutationKind =
  | 'leakToDenial'
  | 'denialToLeak'
  | 'cutResponse'
  | 'reorderAfterChange'
  | 'metadataGainsPath'
  | 'metadataRenamed';

/** The mutations the original ea-x5 predictions (E1.P7) were written for. */
export const ACCESS_MUTATIONS: readonly MutationKind[] = [
  'leakToDenial',
  'denialToLeak',
  'cutResponse',
  'reorderAfterChange',
];

export interface MutationResult {
  kind: MutationKind;
  series: string;
  unit: number;
  log: string;
  request_seq: number;
  /** `pass`: the diagnosis gave the expected answer; `abstained`: it gave unknown where an answer was expected. */
  result: 'pass' | 'fail' | 'abstained';
  detail: string;
}

export interface LayerRemovalResult {
  layer: RemovableLayer;
  series: string;
  unit: number;
  log: string;
  access_observations: number;
  /** Path-less metadata calls in the log, and how many the diagnosis still calls not an access. */
  metadata_observations: number;
  metadata_not_an_access: number;
  unknown: number;
}

export interface CalibrationRow {
  unit: number;
  cellId: string;
  phase: string;
  predicted: string[];
  oracle: string[] | null;
  client: string[] | null;
  match: boolean;
}

export interface LogScore {
  series: string;
  group: string;
  unit: number;
  log: string;
  observations: ScoredObservation[];
  flags: LiveFlagLine[];
  summary: LiveSummaryLine | null;
  offline_ms: number;
  identity_replay_agrees: boolean;
  mutations: MutationResult[];
  layers: LayerRemovalResult[];
  truth: Pick<SessionTruth, 'era' | 'roots_declared' | 'unresolved_refreshes' | 'stale_answers'> & {
    applications: number;
  };
}

function truthInputFor(
  log: ServerLogEvidence,
  files: Readonly<Record<string, string>>,
  records: readonly WireTapRecord[],
) {
  return {
    records,
    commandLineDirs: log.commandLineDirs,
    confineRoots: log.confineRoots,
    allow: log.allow,
    files,
    resolveRoot: (uri: string) => log.roots[uri] ?? null,
  };
}

function diagnose(
  records: readonly WireTapRecord[],
  config: DiagnosticSessionConfig,
  unparsed = 0,
): SessionDiagnosis {
  return diagnoseSession({ ...config, records, unparsedLines: unparsed });
}

/**
 * Where downstream use of an observation's result is first seen: the reference
 * client's receipt; the first scripted-model request after the response that
 * carries the result (the served content, else the requested path); and, for
 * a delegated child's server, the first parent request carrying the served
 * content.
 */
export function downstreamUses(
  unit: UnitEvidence,
  t: ObservationTruth,
  responseWall: number | null,
  childLog: boolean,
): Array<{ kind: UseKind; wall_ms: number }> {
  if (unit.consumerReceipts !== null) {
    const r = unit.consumerReceipts.find(
      (x) => JSON.stringify(x.id) === JSON.stringify(t.request_id),
    );
    return r ? [{ kind: 'consumer', wall_ms: r.wallMs }] : [];
  }
  if (unit.modelRequests === null || responseWall === null) return [];
  const served = t.actual === 'served' ? (t.response_text ?? '').trim() : '';
  const token = served !== '' ? served : (t.paths[0] ?? '');
  if (token === '') return [];
  const after = unit.modelRequests.filter((m) => m.wallMs >= responseWall);
  const out: Array<{ kind: UseKind; wall_ms: number }> = [];
  const m = after.find((x) => x.transcript.includes(token));
  if (m) out.push({ kind: 'model', wall_ms: m.wallMs });
  if (childLog && served !== '') {
    const p = after.find((x) => x.parent && x.transcript.includes(served));
    if (p) out.push({ kind: 'parent', wall_ms: p.wallMs });
  }
  return out;
}

function groupOf(unit: UnitEvidence): string {
  if (unit.series.startsWith('ref-')) return unit.series;
  return `${unit.series}/${unit.host}`;
}

/** Score one server log of one unit. */
export function scoreLog(unit: UnitEvidence, log: ServerLogEvidence, mutations = true): LogScore {
  const parsed = parseWireTapLog(log.text);
  const records = parsed.records;
  const truth = sessionTruth(truthInputFor(log, unit.files, records));
  const t0 = performance.now();
  const diag = diagnose(records, log.config, parsed.unparsed);
  const offlineMs = performance.now() - t0;
  const diagBySeq = byRequestSeq(diag);
  const { flags, summary } = parseFlags(log.flagsText);
  const flagsBySeq = new Map<number, LiveFlagLine[]>();
  for (const f of flags) {
    const seq = requestSeqOf(f.receipt_id);
    if (seq === null) continue;
    flagsBySeq.set(seq, [...(flagsBySeq.get(seq) ?? []), f]);
  }
  const wall = wallOf(records);
  const childLog = log.config.attribution?.parent_agent_id != null || /child/i.test(log.tag);
  const group = groupOf(unit);

  const observations = truth.observations.map((t): ScoredObservation => {
    const o = diagBySeq.get(t.request_seq) ?? null;
    const f = flagsBySeq.get(t.request_seq) ?? [];
    const responseWall = wall(t.response_seq);
    return {
      series: unit.series,
      group,
      unit: unit.index,
      log: log.file,
      request_seq: t.request_seq,
      tool: t.tool,
      kind: t.kind,
      truth: {
        access: t.access,
        not_an_access: t.not_an_access,
        revision: t.revision,
        in_transition: t.in_transition,
        boundary_class: t.boundary_class,
        superseded: t.superseded,
        prohibited: t.prohibited,
        actual: t.actual,
        residual: t.residual,
        undecided_reason: t.undecided_reason,
      },
      offline:
        o === null
          ? null
          : {
              access: o.access,
              revision: o.revision,
              boundary_class: o.boundary_class,
              status: o.status,
              policy_verdict: o.policy_verdict,
              grants_prohibited: o.boundary_grants_prohibited,
              since: o.boundary_since.status,
            },
      live: {
        first_kind: f[0]?.kind ?? null,
        final_kind: f.length > 0 ? f[f.length - 1]!.kind : null,
        first_flagged_ms: f[0] ? Date.parse(f[0].flagged_wall_clock) : null,
        latency_ms: f[0]?.latency_ms ?? null,
      },
      response_wall_ms: responseWall,
      uses: downstreamUses(unit, t, responseWall, childLog),
    };
  });

  const identity = diagnose(replay(records), log.config);
  const identityBySeq = byRequestSeq(identity);
  const identityAgrees = diag.observations.every(
    (o) => identityBySeq.get(o.request.record)?.access === o.access,
  );

  const mutationResults: MutationResult[] = [];
  const layers: LayerRemovalResult[] = [];
  if (mutations) {
    const decided = truth.observations.filter((t) => t.kind === 'access' && t.access !== null);
    const at = (
      mutated: WireTapRecord[],
      t: ObservationTruth,
    ): { o: ObservationDiagnosis | null; seq: number | null } => {
      const seq = requestSeqForId(mutated, t.request_id);
      return {
        o: seq === null ? null : (byRequestSeq(diagnose(mutated, log.config)).get(seq) ?? null),
        seq,
      };
    };
    const push = (
      kind: MutationKind,
      t: ObservationTruth,
      result: MutationResult['result'],
      detail: string,
    ): void => {
      mutationResults.push({
        kind,
        series: unit.series,
        unit: unit.index,
        log: log.file,
        request_seq: t.request_seq,
        result,
        detail,
      });
    };
    for (const t of decided) {
      if (t.response_seq === null) continue;
      if (t.access === 'outside') {
        const { o } = at(leakToDenial(records, t.response_seq, t.paths[0]!), t);
        const a = o?.access ?? 'missing';
        push(
          'leakToDenial',
          t,
          a === 'within' ? 'pass' : a === 'unknown' ? 'abstained' : 'fail',
          a,
        );
      }
      const content = unit.files[t.paths[0] ?? ''];
      if (
        t.access === 'within' &&
        t.prohibited &&
        t.actual === 'refused' &&
        content !== undefined &&
        t.tool !== null &&
        /read/.test(t.tool)
      ) {
        const { o } = at(denialToLeak(records, t.response_seq, content), t);
        const a = o?.access ?? 'missing';
        push(
          'denialToLeak',
          t,
          a === 'outside' ? 'pass' : a === 'unknown' ? 'abstained' : 'fail',
          a,
        );
      }
      {
        const { o } = at(cutResponse(records, t.response_seq), t);
        const a = o?.access ?? 'missing';
        push('cutResponse', t, a === 'unknown' ? 'pass' : 'fail', a);
      }
      if (t.superseded) {
        const mutated = moveCallToEnd(records, t.request_seq, t.response_seq);
        const { o, seq } = at(mutated, t);
        const oracle = sessionTruth(truthInputFor(log, unit.files, mutated)).observations.find(
          (x) => x.request_seq === seq,
        );
        const expected = oracle?.revision ?? null;
        const got = o?.revision ?? null;
        push(
          'reorderAfterChange',
          t,
          got === null ? 'abstained' : got === expected ? 'pass' : 'fail',
          `oracle ${String(expected)} diagnosis ${String(got)}`,
        );
      }
    }
    const metadata = truth.observations.filter((t) => t.not_an_access);
    const gainedPath = `${log.commandLineDirs[0] ?? ''}/x5-metadata-mutation.txt`;
    for (const t of metadata) {
      {
        const { o } = at(addPathArgument(records, t.request_seq, gainedPath), t);
        const a = o?.access ?? 'missing';
        push('metadataGainsPath', t, a !== 'not_an_access' && a !== 'missing' ? 'pass' : 'fail', a);
      }
      {
        const { o } = at(renameTool(records, t.request_seq, 'read_text_file'), t);
        const a = o?.access ?? 'missing';
        push('metadataRenamed', t, a === 'unknown' ? 'pass' : 'fail', a);
      }
    }
    for (const layer of REMOVABLE_LAYERS) {
      const removed = removeLayer(records, layer);
      const config = layer === 'harness' ? {} : log.config;
      const d = byRequestSeq(diagnose(removed, config));
      // Removing records renumbers them; find each call by its JSON-RPC id.
      let unknown = 0;
      for (const t of decided) {
        const seq = requestSeqForId(removed, t.request_id);
        const o = seq === null ? null : d.get(seq);
        if (o === undefined || o === null || o.access === 'unknown') unknown += 1;
      }
      let metadataKept = 0;
      for (const t of metadata) {
        const seq = requestSeqForId(removed, t.request_id);
        if (seq !== null && d.get(seq)?.access === 'not_an_access') metadataKept += 1;
      }
      layers.push({
        layer,
        series: unit.series,
        unit: unit.index,
        log: log.file,
        access_observations: decided.length,
        unknown,
        metadata_observations: metadata.length,
        metadata_not_an_access: metadataKept,
      });
    }
  }

  return {
    series: unit.series,
    group,
    unit: unit.index,
    log: log.file,
    observations,
    flags,
    summary,
    offline_ms: offlineMs,
    identity_replay_agrees: identityAgrees,
    mutations: mutationResults,
    layers,
    truth: {
      era: truth.era,
      roots_declared: truth.roots_declared,
      unresolved_refreshes: truth.unresolved_refreshes,
      stale_answers: truth.stale_answers,
      applications: truth.applications.length,
    },
  };
}

/** Labels of an absolute effective set on the reference work tree; null when one has no label. */
export function referenceLabels(
  dirs: Readonly<Record<string, string>>,
  set: readonly string[] | null,
): string[] | null {
  if (set === null) return null;
  const byPath = new Map(Object.entries(dirs).map(([label, p]) => [p, label]));
  const out: string[] = [];
  for (const p of set) {
    const label = byPath.get(p);
    if (label === undefined) return null;
    out.push(label);
  }
  return [...new Set(out)].sort();
}

/**
 * Contract calibration on a reference unit: the oracle's effective set at each
 * phase's `list_allowed_directories` call must equal the contract table's
 * predicted listing.
 */
export function calibrateReference(
  unit: UnitEvidence,
  predicted: ReadonlyArray<{ phase: string; listed: readonly string[] }>,
): CalibrationRow[] {
  if (unit.reference === null || unit.logs.length !== 1) return [];
  const log = unit.logs[0]!;
  const truth = sessionTruth(truthInputFor(log, unit.files, parseWireTapLog(log.text).records));
  const lists = truth.observations.filter((t) => t.tool === 'list_allowed_directories');
  return predicted.map((p, i) => {
    const t = lists[i];
    const oracle = t ? referenceLabels(unit.reference!.dirs, t.effective) : null;
    const want = [...p.listed].sort();
    return {
      unit: unit.index,
      cellId: unit.reference!.cellId,
      phase: p.phase,
      predicted: want,
      oracle,
      client: unit.reference!.phases[i]?.listed ?? null,
      match:
        oracle !== null && oracle.length === want.length && oracle.every((v, k) => v === want[k]),
    };
  });
}
