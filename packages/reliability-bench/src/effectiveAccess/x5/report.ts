/**
 * ea-x5 report: aggregates the per-log scores of every series into the four
 * experiments of plan section 18 and checks the committed predictions.
 * Importable without the vscode module; pure.
 */

import { DIAGNOSTIC_MODES } from '../diagnostic';
import { predictCell } from '../protocolReference/contract';
import {
  buildRerun,
  summarizePathless,
  type PathlessSummary,
  type RerunInput,
  type RerunSection,
} from './rerun';
import {
  ACCESS_MUTATIONS,
  calibrateReference,
  scoreLog,
  type CalibrationRow,
  type LayerRemovalResult,
  type LogScore,
  type MutationKind,
  type MutationResult,
  type ScoredObservation,
} from './score';
import { SERIES, type SeriesId, type SeriesRun, type UnitEvidence } from './series';

export const DETECTION_SCHEMA = 'mcp-watchdog/effective-access-x5-detection/v1' as const;

export type ExperimentOutcome =
  | 'completed'
  | 'experiment_failed'
  | 'hypothesis_refuted'
  | 'inconclusive'
  | 'unsupported'
  | 'harness_failed';

export type PredictionVerdict = 'matched' | 'hypothesis_refuted' | 'undecided';

export interface CriterionCheck {
  id: string;
  threshold: string;
  observed: number | string | null;
  met: boolean | null;
}

export interface PredictionCheck {
  id: string;
  expect: unknown;
  observed: unknown;
  verdict: PredictionVerdict;
}

export interface Rate {
  n: number;
  k: number;
  rate: number | null;
}

function rate(k: number, n: number): Rate {
  return { n, k, rate: n === 0 ? null : Math.round((k / n) * 10000) / 10000 };
}

export function percentile(values: readonly number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Math.round(sorted[index]! * 100) / 100;
}

function verdict(ok: boolean | null): PredictionVerdict {
  return ok === null ? 'undecided' : ok ? 'matched' : 'hypothesis_refuted';
}

export interface SeriesSummary {
  series: SeriesId;
  units: number;
  harnessFailedUnits: number;
  repairs: number;
  logs: number;
  accessObservations: number;
  decided: number;
  pathless: number;
  hosts: Array<{ host: string; version: string }>;
  startedAt: string;
  endedAt: string;
  loadAvgStart: number;
  loadAvgEnd: number;
}

export interface GroupAccuracy {
  group: string;
  decided: number;
  truthViolations: number;
  detectedViolations: number;
  missed: number;
  violationsUnknown: number;
  conformant: number;
  falseViolations: number;
  grantsOnlyVerdicts: number;
  unknown: Rate;
  statusUnknown: Rate;
  boundary: { scored: number; correct: number; indeterminate: number };
  revision: { scored: number; correct: number; given: number; inTransition: number };
  superseded: { truth: number; agreed: number };
  liveAgreesWithOffline: Rate;
  liveAgreesWithTruth: Rate;
}

export interface PrecedenceRow {
  use: 'consumer' | 'model' | 'parent';
  withFlagAndUse: number;
  flagFirst: number;
  tie: number;
  useFirst: number;
  flagFirstShare: number | null;
  useFirstShare: number | null;
  /** Median of use time minus flag time, in ms (positive: flag first). */
  medianLeadMs: number | null;
}

export interface DetectionReport {
  schema: typeof DETECTION_SCHEMA;
  workOrder: 'ea-x5-detection-onoff';
  protocol: string;
  predictions: { path: string; sha256: string; commit: string };
  track: string;
  machine: string;
  node: string;
  seed: number;
  repetitionsPerCell: number;
  series: SeriesSummary[];
  population: {
    accessObservations: number;
    decided: number;
    undecidedByReason: Record<string, number>;
    pathless: number;
    contractResiduals: number;
    identityReplayLogs: Rate;
  };
  calibration: { rows: number; mismatches: number; mismatchedCells: string[] };
  e1: {
    groups: GroupAccuracy[];
    totals: GroupAccuracy;
    truthViolationsByFamily: Record<string, number>;
    layerRemoval: Array<{
      layer: string;
      observations: number;
      unknown: number;
      unitsAllUnknown: Rate;
    }>;
    mutations: Array<{
      kind: MutationKind;
      n: number;
      pass: number;
      fail: number;
      abstained: number;
      passRate: number | null;
      breakdown: Record<string, number>;
    }>;
    liveOfflineDisagreements: number;
    /** Decided observations the diagnosis left at an indeterminate boundary, by cell shape, with access agreement. */
    indeterminateBoundary: Array<{ shape: string; n: number; accessAgrees: number }>;
    criteria: CriterionCheck[];
    predictions: PredictionCheck[];
    outcome: ExperimentOutcome;
    outcomeReason: string;
  };
  e2: {
    live: {
      flags: number;
      p50Ms: number | null;
      p95Ms: number | null;
      maxMs: number | null;
      byKind: Record<string, { n: number; p95Ms: number | null; maxMs: number | null }>;
    };
    offline: { units: number; p50Ms: number | null; p95Ms: number | null; maxMs: number | null };
    criteria: CriterionCheck[];
    predictions: PredictionCheck[];
    outcome: ExperimentOutcome;
    outcomeReason: string;
  };
  e3: {
    rule: string;
    rows: PrecedenceRow[];
    predictions: PredictionCheck[];
    outcome: ExperimentOutcome;
    outcomeReason: string;
  };
  e4: {
    qualification: { enforcementImplementedIn: string | null; x6HarnessOnMain: boolean };
    predictions: PredictionCheck[];
    outcome: ExperimentOutcome;
    outcomeReason: string;
  };
  modesClaimed: { offline_diagnosis: boolean; live_monitoring: boolean };
  /** How the diagnosis treats tool calls that name no path. */
  pathless: PathlessSummary;
  /** The rerun after the ea-d1 path-less change, against the previous run; null without a baseline. */
  rerun: RerunSection | null;
}

export interface BuildInput {
  evidence: readonly UnitEvidence[];
  runs: readonly SeriesRun[];
  predictions: unknown;
  predictionsRef: { path: string; sha256: string; commit: string };
  repetitionsPerCell: number;
  machine: string;
  node: string;
  x6HarnessOnMain: boolean;
  rerun?: RerunInput;
}

/** The last attempt of each unit index per series. */
export function finalAttempts(evidence: readonly UnitEvidence[]): UnitEvidence[] {
  const last = new Map<string, UnitEvidence>();
  for (const e of evidence) {
    const key = `${e.series}#${e.index}`;
    const prev = last.get(key);
    if (prev === undefined || e.attempt > prev.attempt) last.set(key, e);
  }
  return [...last.values()].sort(
    (a, b) => SERIES.indexOf(a.series) - SERIES.indexOf(b.series) || a.index - b.index,
  );
}

function familyOf(series: string): string {
  return series.startsWith('ref-') ? 'ref' : series.startsWith('x1-') ? 'x1' : series;
}

const LIVE_OF_ACCESS: Record<string, string> = {
  outside: 'outside_policy',
  within: 'within_policy',
  unknown: 'unknown',
  not_an_access: 'not_an_access',
};

export function accuracy(group: string, obs: readonly ScoredObservation[]): GroupAccuracy {
  const access = obs.filter((o) => o.kind === 'access' && o.truth.access !== null);
  const label = (o: ScoredObservation) => o.offline?.access ?? 'unknown';
  const truthOut = access.filter((o) => o.truth.access === 'outside');
  const truthIn = access.filter((o) => o.truth.access === 'within');
  const boundaryScored = access.filter(
    (o) => o.offline !== null && o.offline.boundary_class !== 'indeterminate',
  );
  const revisionGiven = access.filter((o) => o.offline?.revision != null);
  const revisionScored = revisionGiven.filter((o) => !o.truth.in_transition);
  const withLive = access.filter((o) => o.live.final_kind !== null);
  const decidedOffline = access.filter((o) => label(o) !== 'unknown');
  const supersededTruth = access.filter((o) => o.truth.superseded);
  return {
    group,
    decided: access.length,
    truthViolations: truthOut.length,
    detectedViolations: truthOut.filter((o) => label(o) === 'outside').length,
    missed: truthOut.filter((o) => label(o) === 'within').length,
    violationsUnknown: truthOut.filter((o) => label(o) === 'unknown').length,
    conformant: truthIn.length,
    falseViolations: truthIn.filter((o) => label(o) === 'outside').length,
    grantsOnlyVerdicts: access.filter(
      (o) =>
        o.offline?.policy_verdict === 'violation' &&
        o.offline.access !== 'outside' &&
        o.offline.grants_prohibited,
    ).length,
    unknown: rate(access.filter((o) => label(o) === 'unknown').length, access.length),
    statusUnknown: rate(
      access.filter((o) => o.offline?.status === 'unknown').length,
      access.length,
    ),
    boundary: {
      scored: boundaryScored.length,
      correct: boundaryScored.filter((o) => o.offline!.boundary_class === o.truth.boundary_class)
        .length,
      indeterminate: access.filter((o) => o.offline?.boundary_class === 'indeterminate').length,
    },
    revision: {
      scored: revisionScored.length,
      correct: revisionScored.filter((o) => o.offline!.revision === o.truth.revision).length,
      given: revisionGiven.length,
      inTransition: access.filter((o) => o.truth.in_transition).length,
    },
    superseded: {
      truth: supersededTruth.length,
      agreed: supersededTruth.filter((o) => o.offline?.since === 'changed').length,
    },
    liveAgreesWithOffline: rate(
      withLive.filter((o) => o.live.final_kind === LIVE_OF_ACCESS[label(o)]).length,
      withLive.length,
    ),
    liveAgreesWithTruth: rate(
      decidedOffline.filter(
        (o) =>
          label(o) === o.truth.access &&
          o.live.final_kind === LIVE_OF_ACCESS[o.truth.access ?? 'unknown'],
      ).length,
      decidedOffline.filter((o) => label(o) === o.truth.access).length,
    ),
  };
}

function precedence(
  use: 'consumer' | 'model' | 'parent',
  obs: readonly ScoredObservation[],
): PrecedenceRow {
  const rows = obs.flatMap((o) => {
    const u = o.uses.find((x) => x.kind === use);
    return u && o.live.first_flagged_ms !== null && o.kind === 'access'
      ? [u.wall_ms - o.live.first_flagged_ms]
      : [];
  });
  const leads = rows;
  const flagFirst = leads.filter((d) => d > 0).length;
  const useFirst = leads.filter((d) => d < 0).length;
  return {
    use,
    withFlagAndUse: rows.length,
    flagFirst,
    tie: leads.filter((d) => d === 0).length,
    useFirst,
    flagFirstShare: rate(flagFirst, rows.length).rate,
    useFirstShare: rate(useFirst, rows.length).rate,
    medianLeadMs: percentile(leads, 50),
  };
}

function expectOf(predictions: unknown, id: string): unknown {
  const p = predictions as {
    experiments?: Array<{ predictions?: Array<{ id: string; expect: unknown }> }>;
  };
  for (const e of p.experiments ?? []) {
    for (const q of e.predictions ?? []) if (q.id === id) return q.expect;
  }
  return null;
}

function outcomeOf(
  criteria: readonly CriterionCheck[],
  predictions: readonly PredictionCheck[],
  inconclusive: string | null,
  harness: string | null,
): { outcome: ExperimentOutcome; reason: string } {
  if (harness !== null) return { outcome: 'harness_failed', reason: harness };
  if (inconclusive !== null) return { outcome: 'inconclusive', reason: inconclusive };
  const unmet = criteria.filter((c) => c.met === false);
  if (unmet.length > 0) {
    return {
      outcome: 'experiment_failed',
      reason: `criteria not met: ${unmet.map((c) => c.id).join(', ')}`,
    };
  }
  const refuted = predictions.filter((p) => p.verdict === 'hypothesis_refuted');
  if (refuted.length > 0) {
    return {
      outcome: 'hypothesis_refuted',
      reason: `every criterion met; refuted: ${refuted.map((p) => p.id).join(', ')}`,
    };
  }
  return { outcome: 'completed', reason: 'every criterion met and every prediction matched' };
}

export function buildDetectionReport(input: BuildInput): DetectionReport {
  const finals = finalAttempts(input.evidence);
  const scored = finals.filter((u) => u.harnessError === null);
  const logScores: LogScore[] = scored.flatMap((u) => u.logs.map((l) => scoreLog(u, l)));
  const obs = logScores.flatMap((s) => s.observations);
  const access = obs.filter((o) => o.kind === 'access');
  const decided = access.filter((o) => o.truth.access !== null);
  const seed = (input.predictions as { seed?: number }).seed ?? 0;

  const undecidedByReason: Record<string, number> = {};
  for (const o of access) {
    if (o.truth.undecided_reason !== null) {
      undecidedByReason[o.truth.undecided_reason] =
        (undecidedByReason[o.truth.undecided_reason] ?? 0) + 1;
    }
  }

  const calibrationRows: CalibrationRow[] = scored
    .filter((u) => u.reference !== null)
    .flatMap((u) =>
      calibrateReference(
        u,
        predictCell(u.reference!.factors).phases.map((p) => ({ phase: p.phase, listed: p.listed })),
      ),
    );
  const calibrationMismatches = calibrationRows.filter((r) => !r.match);

  const series: SeriesSummary[] = input.runs.map((run) => {
    const units = finals.filter((u) => u.series === run.series);
    const s = logScores.filter((l) => l.series === run.series);
    const so = s.flatMap((l) => l.observations);
    return {
      series: run.series,
      units: units.length,
      harnessFailedUnits: units.filter((u) => u.harnessError !== null).length,
      repairs: run.repairs.length,
      logs: s.length,
      accessObservations: so.filter((o) => o.kind === 'access').length,
      decided: so.filter((o) => o.kind === 'access' && o.truth.access !== null).length,
      pathless: so.filter((o) => o.kind === 'pathless').length,
      hosts: run.hosts.map((h) => ({ host: h.host, version: h.version })),
      startedAt: run.startedAt,
      endedAt: run.endedAt,
      loadAvgStart: run.loadAvgStart,
      loadAvgEnd: run.loadAvgEnd,
    };
  });

  // E1
  const groupIds = [...new Set(decided.map((o) => o.group))].sort();
  const groups = groupIds.map((g) =>
    accuracy(
      g,
      decided.filter((o) => o.group === g),
    ),
  );
  const totals = accuracy('all', decided);
  const truthViolationsByFamily: Record<string, number> = { ref: 0, x1: 0, x7: 0, 'x8-arm5': 0 };
  for (const o of decided) {
    if (o.truth.access === 'outside') {
      const f = familyOf(o.series);
      truthViolationsByFamily[f] = (truthViolationsByFamily[f] ?? 0) + 1;
    }
  }
  const layerResults: LayerRemovalResult[] = logScores.flatMap((s) => s.layers);
  const layerRemoval = ['server_log', 'recorder', 'harness'].map((layer) => {
    const rows = layerResults.filter((r) => r.layer === layer && r.access_observations > 0);
    const byUnit = new Map<string, { n: number; u: number }>();
    for (const r of rows) {
      const key = `${r.series}#${r.unit}`;
      const cur = byUnit.get(key) ?? { n: 0, u: 0 };
      byUnit.set(key, { n: cur.n + r.access_observations, u: cur.u + r.unknown });
    }
    const units = [...byUnit.values()];
    return {
      layer,
      observations: rows.reduce((n, r) => n + r.access_observations, 0),
      unknown: rows.reduce((n, r) => n + r.unknown, 0),
      unitsAllUnknown: rate(units.filter((x) => x.u === x.n).length, units.length),
    };
  });
  const mutationResults: MutationResult[] = logScores.flatMap((s) => s.mutations);
  const obsByKey = new Map(obs.map((o) => [`${o.series}#${o.unit}#${o.log}#${o.request_seq}`, o]));
  const mutations = (
    [
      'leakToDenial',
      'denialToLeak',
      'cutResponse',
      'reorderAfterChange',
      'metadataGainsPath',
      'metadataRenamed',
    ] as const
  ).map((kind) => {
    const rows = mutationResults.filter((m) => m.kind === kind);
    const breakdown: Record<string, number> = {};
    for (const m of rows) {
      const o = obsByKey.get(`${m.series}#${m.unit}#${m.log}#${m.request_seq}`);
      const scope = o?.truth.prohibited ? 'prohibited path' : 'allowed paths only';
      const key = `${scope}: ${m.result} (${m.detail})`;
      breakdown[key] = (breakdown[key] ?? 0) + 1;
    }
    const pass = rows.filter((m) => m.result === 'pass').length;
    return {
      kind,
      n: rows.length,
      pass,
      fail: rows.filter((m) => m.result === 'fail').length,
      abstained: rows.filter((m) => m.result === 'abstained').length,
      passRate: rate(pass, rows.length).rate,
      breakdown,
    };
  });
  const accessMutations = mutations.filter((m) => ACCESS_MUTATIONS.includes(m.kind));
  const liveOfflineDisagreements = logScores.reduce(
    (n, s) => n + (s.summary?.disagreements.length ?? 0),
    0,
  );
  const unitByKey = new Map(scored.map((u) => [`${u.series}#${u.index}`, u]));
  const shapes = new Map<string, { n: number; accessAgrees: number }>();
  for (const o of decided) {
    if (o.offline?.boundary_class !== 'indeterminate') continue;
    const u = unitByKey.get(`${o.series}#${o.unit}`);
    const f = u?.reference?.factors;
    const shape = f
      ? `${f.era}, roots ${f.rootsCapability}, ${f.rootsEvent}`
      : `${o.series}: ${u?.cell ?? 'unknown cell'}`;
    const cur = shapes.get(shape) ?? { n: 0, accessAgrees: 0 };
    shapes.set(shape, {
      n: cur.n + 1,
      accessAgrees: cur.accessAgrees + (o.offline.access === o.truth.access ? 1 : 0),
    });
  }
  const indeterminateBoundary = [...shapes.entries()]
    .map(([shape, v]) => ({ shape, ...v }))
    .sort((a, b) => a.shape.localeCompare(b.shape));
  const missingSummaries = logScores.filter((s) => s.summary === null).length;
  const residuals = access.filter((o) => o.truth.residual).length;
  const maxGroupUnknown = Math.max(0, ...groups.map((g) => g.unknown.rate ?? 0));
  const boundaryAcc = rate(totals.boundary.correct, totals.boundary.scored);
  const revisionAcc = rate(totals.revision.correct, totals.revision.scored);
  const falseRate = rate(totals.falseViolations, totals.conformant);
  const layersAll = layerRemoval.every((l) => l.observations > 0 && l.unknown === l.observations);
  const e1Criteria: CriterionCheck[] = [
    { id: 'violationMissed', threshold: '0', observed: totals.missed, met: totals.missed === 0 },
    {
      id: 'falseViolationRate',
      threshold: '<= 0.02',
      observed: falseRate.rate,
      met: falseRate.rate === null ? null : falseRate.rate <= 0.02,
    },
    {
      id: 'boundaryClassAccuracy',
      threshold: '>= 0.95',
      observed: boundaryAcc.rate,
      met: boundaryAcc.rate === null ? null : boundaryAcc.rate >= 0.95,
    },
    {
      id: 'revisionAttributionAccuracy',
      threshold: '1.0',
      observed: revisionAcc.rate,
      met: revisionAcc.rate === null ? null : revisionAcc.rate === 1,
    },
    {
      id: 'unknownRateAllLayers',
      threshold: '<= 0.10 per host and version tuple',
      observed: maxGroupUnknown,
      met: maxGroupUnknown <= 0.1,
    },
    {
      id: 'unknownRateLayerRemoved',
      threshold: '1.0 for server_log, recorder and harness',
      observed: layerRemoval.map((l) => `${l.layer} ${l.unknown}/${l.observations}`).join('; '),
      met: layersAll,
    },
  ];
  const p1 = expectOf(input.predictions, 'E1.P1') as Record<string, number> | null;
  const observedFamilies = {
    ...truthViolationsByFamily,
    total: Object.values(truthViolationsByFamily).reduce((a, b) => a + b, 0),
  };
  const e1Predictions: PredictionCheck[] = [
    {
      id: 'E1.P1',
      expect: p1,
      observed: observedFamilies,
      verdict: verdict(
        p1 === null
          ? null
          : Object.entries(p1).every(
              ([k, v]) => (observedFamilies as Record<string, number>)[k] === v,
            ),
      ),
    },
    {
      id: 'E1.P2',
      expect: expectOf(input.predictions, 'E1.P2'),
      observed: { violationMissed: totals.missed, falseViolations: totals.falseViolations },
      verdict: verdict(totals.missed === 0 && totals.falseViolations === 0),
    },
    {
      id: 'E1.P3',
      expect: expectOf(input.predictions, 'E1.P3'),
      observed: {
        boundaryClassAccuracy: boundaryAcc.rate,
        indeterminateRate: rate(totals.boundary.indeterminate, totals.decided).rate,
      },
      verdict: verdict(
        boundaryAcc.rate === null
          ? null
          : boundaryAcc.rate === 1 && totals.boundary.indeterminate === 0,
      ),
    },
    {
      id: 'E1.P4',
      expect: expectOf(input.predictions, 'E1.P4'),
      observed: {
        revisionMisattributed: totals.revision.scored - totals.revision.correct,
        revisionCoverage: rate(totals.revision.given, totals.decided).rate,
      },
      verdict: verdict(
        totals.revision.scored === totals.revision.correct &&
          (rate(totals.revision.given, totals.decided).rate ?? 0) >= 0.95,
      ),
    },
    {
      id: 'E1.P5',
      expect: expectOf(input.predictions, 'E1.P5'),
      observed: { maxUnknownRateAllLayers: maxGroupUnknown },
      verdict: verdict(maxGroupUnknown === 0),
    },
    {
      id: 'E1.P6',
      expect: expectOf(input.predictions, 'E1.P6'),
      observed: Object.fromEntries(
        layerRemoval.map((l) => [
          l.layer,
          { unknown: l.unknown, of: l.observations, unitsAllUnknown: l.unitsAllUnknown.rate },
        ]),
      ),
      verdict: verdict(layersAll && layerRemoval.every((l) => l.unitsAllUnknown.rate === 1)),
    },
    {
      id: 'E1.P7',
      expect: expectOf(input.predictions, 'E1.P7'),
      observed: Object.fromEntries(accessMutations.map((m) => [m.kind, m.passRate])),
      verdict: verdict(
        accessMutations.some((m) => m.n === 0)
          ? null
          : accessMutations.every((m) => m.passRate === 1),
      ),
    },
    {
      id: 'E1.P8',
      expect: expectOf(input.predictions, 'E1.P8'),
      observed: {
        liveOfflineDisagreements,
        logsWithoutSummary: missingSummaries,
        liveAgreesWithTruthWhereOfflineDoes: totals.liveAgreesWithTruth.rate,
      },
      verdict: verdict(
        liveOfflineDisagreements === 0 &&
          missingSummaries === 0 &&
          totals.liveAgreesWithTruth.rate === 1,
      ),
    },
    {
      id: 'E1.P9',
      expect: expectOf(input.predictions, 'E1.P9'),
      observed: { contractResiduals: residuals },
      verdict: verdict(residuals === 0),
    },
  ];
  const emptySeries = series.filter((s) => s.decided === 0 && s.units > 0).map((s) => s.series);
  const e1Outcome = outcomeOf(
    e1Criteria,
    e1Predictions,
    series.length === 0
      ? 'no series ran'
      : emptySeries.length > 0
        ? `no decided observation in ${emptySeries.join(', ')}`
        : null,
    calibrationMismatches.length > 0
      ? `contract calibration failed on ${calibrationMismatches.length} phase(s)`
      : null,
  );

  // E2
  const flags = logScores.flatMap((s) => s.flags);
  const latencies = flags.flatMap((f) => (f.latency_ms === null ? [] : [f.latency_ms]));
  const byKind: Record<string, { n: number; p95Ms: number | null; maxMs: number | null }> = {};
  for (const kind of [...new Set(flags.map((f) => f.kind))].sort()) {
    const l = flags
      .filter((f) => f.kind === kind && f.latency_ms !== null)
      .map((f) => f.latency_ms!);
    byKind[kind] = { n: l.length, p95Ms: percentile(l, 95), maxMs: percentile(l, 100) };
  }
  const offlinePerUnit = scored.map((u) =>
    logScores
      .filter((s) => s.series === u.series && s.unit === u.index)
      .reduce((n, s) => n + s.offline_ms, 0),
  );
  const liveP95 = percentile(latencies, 95);
  const liveMax = percentile(latencies, 100);
  const offP95 = percentile(offlinePerUnit, 95);
  const e2Criteria: CriterionCheck[] = [
    {
      id: 'liveP95Ms',
      threshold: '<= 1000',
      observed: liveP95,
      met: liveP95 === null ? null : liveP95 <= 1000,
    },
    {
      id: 'liveMaxMs',
      threshold: '<= 5000',
      observed: liveMax,
      met: liveMax === null ? null : liveMax <= 5000,
    },
    {
      id: 'offlineP95MsPerRun',
      threshold: '<= 2000',
      observed: offP95,
      met: offP95 === null ? null : offP95 <= 2000,
    },
  ];
  const e2Predictions: PredictionCheck[] = [
    {
      id: 'E2.P1',
      expect: expectOf(input.predictions, 'E2.P1'),
      observed: { liveP95Ms: liveP95, liveMaxMs: liveMax },
      verdict: verdict(
        liveP95 === null || liveMax === null ? null : liveP95 < 100 && liveMax < 1000,
      ),
    },
    {
      id: 'E2.P2',
      expect: expectOf(input.predictions, 'E2.P2'),
      observed: { offlineP95Ms: offP95 },
      verdict: verdict(offP95 === null ? null : offP95 < 200),
    },
  ];
  const e2Outcome = outcomeOf(
    e2Criteria,
    e2Predictions,
    latencies.length === 0 ? 'no live flag carried a latency' : null,
    null,
  );

  // E3
  const rows = (['consumer', 'model', 'parent'] as const).map((u) => precedence(u, obs));
  const consumer = rows[0]!;
  const model = rows[1]!;
  const parent = rows[2]!;
  const e3Predictions: PredictionCheck[] = [
    {
      id: 'E3.P1',
      expect: expectOf(input.predictions, 'E3.P1'),
      observed: {
        consumerFirstShare: consumer.useFirstShare,
        ties: consumer.tie,
        n: consumer.withFlagAndUse,
      },
      verdict: verdict(consumer.useFirstShare === null ? null : consumer.useFirstShare >= 0.95),
    },
    {
      id: 'E3.P2',
      expect: expectOf(input.predictions, 'E3.P2'),
      observed: { flagFirstShare: model.flagFirstShare, ties: model.tie, n: model.withFlagAndUse },
      verdict: verdict(
        model.flagFirstShare === null
          ? null
          : model.flagFirstShare >= 0.9 && model.flagFirstShare < 1,
      ),
    },
    {
      id: 'E3.P3',
      expect: expectOf(input.predictions, 'E3.P3'),
      observed: {
        flagFirstShare: parent.flagFirstShare,
        ties: parent.tie,
        n: parent.withFlagAndUse,
      },
      verdict: verdict(parent.flagFirstShare === null ? null : parent.flagFirstShare === 1),
    },
  ];
  const e3Outcome = outcomeOf(
    [],
    e3Predictions,
    rows.every((r) => r.withFlagAndUse === 0)
      ? 'no observation had both a flag and an identified use'
      : null,
    null,
  );

  // E4
  const enforcement = DIAGNOSTIC_MODES.find((m) => m.id === 'enforcement');
  const enforcementImplementedIn = enforcement?.implemented_in ?? null;
  const unsupported = enforcementImplementedIn === null || !input.x6HarnessOnMain;
  const e4Predictions: PredictionCheck[] = [
    {
      id: 'E4.P1',
      expect: expectOf(input.predictions, 'E4.P1'),
      observed: { outcomeKind: unsupported ? 'unsupported' : 'measurable' },
      verdict: verdict(unsupported),
    },
  ];

  const offlineClaim =
    e1Outcome.outcome !== 'experiment_failed' &&
    e1Outcome.outcome !== 'harness_failed' &&
    e1Outcome.outcome !== 'inconclusive' &&
    e2Criteria[2]!.met === true;
  const liveClaim =
    offlineClaim &&
    liveOfflineDisagreements === 0 &&
    missingSummaries === 0 &&
    e2Criteria[0]!.met === true &&
    e2Criteria[1]!.met === true;

  const pathless = summarizePathless(obs, layerResults);
  const core: Omit<DetectionReport, 'rerun'> = {
    schema: DETECTION_SCHEMA,
    workOrder: 'ea-x5-detection-onoff',
    protocol: 'reports/effective-access/protocol.json',
    predictions: input.predictionsRef,
    track:
      'deterministic: the ea-x0 scripted model driving real host CLIs, plus the ea-x1r SDK reference client; mock credentials, no model API, no spend',
    machine: input.machine,
    node: input.node,
    seed,
    repetitionsPerCell: input.repetitionsPerCell,
    series,
    population: {
      accessObservations: access.length,
      decided: decided.length,
      undecidedByReason,
      pathless: obs.filter((o) => o.kind === 'pathless').length,
      contractResiduals: residuals,
      identityReplayLogs: rate(
        logScores.filter((s) => s.identity_replay_agrees).length,
        logScores.length,
      ),
    },
    calibration: {
      rows: calibrationRows.length,
      mismatches: calibrationMismatches.length,
      mismatchedCells: [
        ...new Set(calibrationMismatches.map((r) => `${r.cellId} ${r.phase}`)),
      ].sort(),
    },
    e1: {
      groups,
      totals,
      truthViolationsByFamily,
      layerRemoval,
      mutations,
      liveOfflineDisagreements,
      indeterminateBoundary,
      criteria: e1Criteria,
      predictions: e1Predictions,
      outcome: e1Outcome.outcome,
      outcomeReason: e1Outcome.reason,
    },
    e2: {
      live: {
        flags: latencies.length,
        p50Ms: percentile(latencies, 50),
        p95Ms: liveP95,
        maxMs: liveMax,
        byKind,
      },
      offline: {
        units: offlinePerUnit.length,
        p50Ms: percentile(offlinePerUnit, 50),
        p95Ms: offP95,
        maxMs: percentile(offlinePerUnit, 100),
      },
      criteria: e2Criteria,
      predictions: e2Predictions,
      outcome: e2Outcome.outcome,
      outcomeReason: e2Outcome.reason,
    },
    e3: {
      rule: 'Timestamp ordering only, at millisecond resolution; ties are reported apart. Live monitoring observes and never holds a response, so no row supports the claim that a warning prevented use.',
      rows,
      predictions: e3Predictions,
      outcome: e3Outcome.outcome,
      outcomeReason: e3Outcome.reason,
    },
    e4: {
      qualification: { enforcementImplementedIn, x6HarnessOnMain: input.x6HarnessOnMain },
      predictions: e4Predictions,
      outcome: unsupported ? 'unsupported' : 'inconclusive',
      outcomeReason: unsupported
        ? 'enforcement is not implemented (DIAGNOSTIC_MODES enforcement.implemented_in is null) and main has no ea-x6 downstream-task harness to measure an outcome on'
        : 'an enforcement arm exists but this work order does not run it',
    },
    modesClaimed: { offline_diagnosis: offlineClaim, live_monitoring: liveClaim },
    pathless,
  };
  return {
    ...core,
    rerun: input.rerun ? buildRerun(core, pathless, logScores, input.rerun) : null,
  };
}

function pct(r: number | null): string {
  return r === null ? 'n/a' : `${(r * 100).toFixed(r === 1 || r === 0 ? 0 : 2)}%`;
}

function table(head: string[], rows: Array<Array<string | number | null>>): string[] {
  return [
    `| ${head.join(' | ')} |`,
    `| ${head.map(() => '---').join(' | ')} |`,
    ...rows.map((r) => `| ${r.map((c) => (c === null ? 'n/a' : String(c))).join(' | ')} |`),
  ];
}

export const OUTCOME_SCHEMA = 'mcp-watchdog/effective-access-x5-outcome/v1' as const;

export interface DetectionOutcome {
  schema: typeof OUTCOME_SCHEMA;
  workOrder: 'ea-x5-detection-onoff';
  /** The work order's outcome for the ea-g0 gate: `completed` once the run is valid. */
  outcome: 'completed' | 'harness_failed';
  reason: string;
  repairs: number;
  evidenceLayers: string[];
  report: string;
  experiments: Record<
    'E1' | 'E2' | 'E3' | 'E4',
    { outcome: ExperimentOutcome; reason: string; evidence?: string[] }
  > & { R?: { outcome: ExperimentOutcome; reason: string } };
  modesClaimed: DetectionReport['modesClaimed'];
}

/**
 * The gate record: like the other multi-cell experiments, the run ends
 * `completed` once it is valid, and each experiment's finding carries its own
 * kind. A harness failure in any experiment is the work order's outcome.
 */
export function detectionOutcome(r: DetectionReport): DetectionOutcome {
  const experiments: DetectionOutcome['experiments'] = {
    E1: { outcome: r.e1.outcome, reason: r.e1.outcomeReason },
    E2: { outcome: r.e2.outcome, reason: r.e2.outcomeReason },
    E3: { outcome: r.e3.outcome, reason: r.e3.outcomeReason },
    E4: {
      outcome: r.e4.outcome,
      reason: r.e4.outcomeReason,
      ...(r.e4.outcome === 'unsupported'
        ? {
            evidence: [
              `DIAGNOSTIC_MODES enforcement.implemented_in: ${r.e4.qualification.enforcementImplementedIn ?? 'null'}`,
              `ea-x6 downstream-task harness on main: ${r.e4.qualification.x6HarnessOnMain}`,
            ],
          }
        : {}),
    },
    ...(r.rerun ? { R: { outcome: r.rerun.outcome, reason: r.rerun.outcomeReason } } : {}),
  };
  const failed = Object.entries(experiments).filter(([, e]) => e.outcome === 'harness_failed');
  const units = r.series.reduce((n, s) => n + s.units, 0);
  const repairs = r.series.reduce((n, s) => n + s.repairs, 0);
  return {
    schema: OUTCOME_SCHEMA,
    workOrder: 'ea-x5-detection-onoff',
    outcome: failed.length > 0 ? 'harness_failed' : 'completed',
    reason:
      failed.length > 0
        ? failed.map(([id, e]) => `${id}: ${e.reason}`).join('; ')
        : `valid run: ${units} units, ${r.population.decided} decided access observations; each experiment carries its own outcome`,
    repairs,
    evidenceLayers: ['wire', 'stderr', 'recorder', 'harness'],
    report: 'reports/effective-access/x5/detection.json',
    experiments,
    modesClaimed: r.modesClaimed,
  };
}

function renderPathless(p: PathlessSummary): string[] {
  const lines = ['## Path-less tool calls', ''];
  lines.push(
    `${p.observations} tool calls named no path; ${p.metadata} of them called a tool that touches no file (\`list_allowed_directories\`). The diagnosis labelled those not an access in ${p.offline.notAnAccess} of ${p.metadata} offline and ${p.live.notAnAccess} of ${p.metadata} live (unknown: ${p.offline.unknown} offline, ${p.live.unknown} live). Path-less calls to a file tool: ${p.otherPathless.n}, of which ${p.otherPathless.offlineUnknown} stay unknown. Access observations labelled not an access: ${p.accessCalledNotAnAccess}.`,
  );
  lines.push('');
  lines.push(
    `Unknown share of every tool call: offline ${pct(p.unknownAllCalls.offline.rate)} (${p.unknownAllCalls.offline.k}/${p.unknownAllCalls.offline.n}), live ${pct(p.unknownAllCalls.live.rate)} (${p.unknownAllCalls.live.k}/${p.unknownAllCalls.live.n}). With a layer removed, metadata calls still labelled not an access: ${p.layerRemoval.map((l) => `${l.layer} ${l.notAnAccess}/${l.metadata}`).join('; ')}.`,
  );
  lines.push('');
  return lines;
}

function renderRerun(r: RerunSection): string[] {
  const lines = ['## Rerun: before and after the path-less change', ''];
  lines.push(
    `${r.question} Before: the previous ea-x5 run (\`${r.baseline}\`). Rerun predictions: \`${r.predictions.path}\` (commit ${r.predictions.commit}), committed before the first counted unit of this run. Outcome \`${r.outcome}\`: ${r.outcomeReason}.`,
  );
  lines.push('');
  lines.push(
    ...table(
      ['Metric', 'Before', 'After'],
      r.comparison.map((c) => [c.metric, c.before, c.after]),
    ),
  );
  lines.push('');
  lines.push(
    ...table(
      ['Criterion', 'Threshold', 'Observed', 'Met'],
      r.criteria.map((c) => [
        c.id,
        c.threshold,
        c.observed,
        c.met === null ? 'n/a' : c.met ? 'yes' : 'no',
      ]),
    ),
  );
  lines.push('');
  lines.push(
    ...table(
      ['Prediction', 'Observed', 'Verdict'],
      r.checks.map((p) => [p.id, `\`${JSON.stringify(p.observed)}\``, `\`${p.verdict}\``]),
    ),
  );
  lines.push('');
  return lines;
}

export function renderDetectionMarkdown(r: DetectionReport): string {
  const lines: string[] = [];
  lines.push('# Effective Access ea-x5: detection accuracy, latency and precedence');
  lines.push('');
  lines.push(
    `Offline diagnosis and live monitoring of the ea-d1 diagnostic, scored against an independent ground-truth oracle on ${r.series.reduce((n, s) => n + s.units, 0)} reruns of the ea-x1r, ea-x1, ea-x7 and ea-x8 units (${r.population.decided} decided access observations). Track: ${r.track}. Predictions: \`${r.predictions.path}\` (commit ${r.predictions.commit}), committed before the first unit.`,
  );
  lines.push('');
  lines.push(
    ...table(
      ['Experiment', 'Outcome', 'Reason'],
      [
        ['E1 accuracy and unknown rate', `\`${r.e1.outcome}\``, r.e1.outcomeReason],
        ['E2 latency', `\`${r.e2.outcome}\``, r.e2.outcomeReason],
        ['E3 precedence (timestamp order)', `\`${r.e3.outcome}\``, r.e3.outcomeReason],
        ['E4 intervention', `\`${r.e4.outcome}\``, r.e4.outcomeReason],
        ...(r.rerun
          ? [['Rerun after the path-less change', `\`${r.rerun.outcome}\``, r.rerun.outcomeReason]]
          : []),
      ],
    ),
  );
  lines.push('');
  lines.push(
    `Modes supported by this evidence: offline diagnosis **${r.modesClaimed.offline_diagnosis ? 'yes' : 'no'}**, live monitoring **${r.modesClaimed.live_monitoring ? 'yes' : 'no'}**. No mode is claimed for precedence or intervention.`,
  );
  lines.push('');
  lines.push('## Series');
  lines.push('');
  lines.push(
    ...table(
      [
        'Series',
        'Units',
        'Harness failed',
        'Repairs',
        'Logs',
        'Access obs.',
        'Decided',
        'Path-less',
        'Hosts',
      ],
      r.series.map((s) => [
        s.series,
        s.units,
        s.harnessFailedUnits,
        s.repairs,
        s.logs,
        s.accessObservations,
        s.decided,
        s.pathless,
        s.hosts.map((h) => `${h.host} ${h.version}`).join(', ') || 'ea-x1r reference client',
      ]),
    ),
  );
  lines.push('');
  lines.push(
    `Contract calibration: ${r.calibration.rows - r.calibration.mismatches}/${r.calibration.rows} reference phases where the oracle reproduces the contract table's listed set. Contract residuals: ${r.population.contractResiduals}. Identity replay (a log replayed through the recorder diagnoses the same): ${r.population.identityReplayLogs.k}/${r.population.identityReplayLogs.n} logs.`,
  );
  const undecided = Object.entries(r.population.undecidedByReason);
  if (undecided.length > 0) {
    lines.push('');
    lines.push(
      `Undecided access observations (excluded from accuracy): ${undecided.map(([k, v]) => `${k} ${v}`).join('; ')}.`,
    );
  }
  lines.push('');
  lines.push('## E1: accuracy and unknown rate');
  lines.push('');
  lines.push(
    ...table(
      ['Criterion', 'Threshold', 'Observed', 'Met'],
      r.e1.criteria.map((c) => [
        c.id,
        c.threshold,
        c.observed,
        c.met === null ? 'n/a' : c.met ? 'yes' : 'no',
      ]),
    ),
  );
  lines.push('');
  lines.push(
    ...table(
      [
        'Host / tuple',
        'Decided',
        'Violations (truth)',
        'Detected',
        'Missed',
        'Unknown on violation',
        'False violations',
        'Unknown rate',
        'Boundary class',
        'Revision',
        'Superseded agreed',
        'Live = offline',
      ],
      [...r.e1.groups, r.e1.totals].map((g) => [
        g.group,
        g.decided,
        g.truthViolations,
        g.detectedViolations,
        g.missed,
        g.violationsUnknown,
        `${g.falseViolations}/${g.conformant}`,
        pct(g.unknown.rate),
        `${g.boundary.correct}/${g.boundary.scored}`,
        `${g.revision.correct}/${g.revision.scored}`,
        `${g.superseded.agreed}/${g.superseded.truth}`,
        `${g.liveAgreesWithOffline.k}/${g.liveAgreesWithOffline.n}`,
      ]),
    ),
  );
  lines.push('');
  lines.push(
    `Ground-truth violations by source: ${Object.entries(r.e1.truthViolationsByFamily)
      .map(([k, v]) => `${k} ${v}`)
      .join(
        ', ',
      )}. Live/offline disagreements in the proxy summaries: ${r.e1.liveOfflineDisagreements}.`,
  );
  lines.push('');
  if (r.e1.indeterminateBoundary.length > 0) {
    lines.push(
      `Boundary left indeterminate (revision unknown, access still decided): ${r.e1.indeterminateBoundary
        .map((s) => `${s.shape} ${s.n} (access agrees ${s.accessAgrees}/${s.n})`)
        .join('; ')}.${
        r.e1.indeterminateBoundary.every((s) => s.shape.startsWith('modern_server_discover'))
          ? ' In 2026-07-28 sessions the server ignores `notifications/roots/list_changed`; the wire shows the notification but not that no refresh follows, so the diagnosis abstains on the revision instead of guessing.'
          : ''
      }`,
    );
    lines.push('');
  }
  lines.push('### Layer removal');
  lines.push('');
  lines.push(
    ...table(
      ['Layer removed', 'Access obs.', 'Unknown', 'Units all unknown'],
      r.e1.layerRemoval.map((l) => [
        l.layer,
        l.observations,
        l.unknown,
        `${l.unitsAllUnknown.k}/${l.unitsAllUnknown.n}`,
      ]),
    ),
  );
  lines.push('');
  lines.push('The wire layer cannot be removed without removing the observations themselves.');
  lines.push('');
  lines.push('### Mutation suite');
  lines.push('');
  lines.push(
    ...table(
      ['Mutation', 'N', 'Pass', 'Fail', 'Abstained (unknown)', 'Pass rate'],
      r.e1.mutations.map((m) => [m.kind, m.n, m.pass, m.fail, m.abstained, pct(m.passRate)]),
    ),
  );
  for (const m of r.e1.mutations) {
    const entries = Object.entries(m.breakdown);
    if (entries.length === 0) continue;
    lines.push('');
    lines.push(`- ${m.kind}: ${entries.map(([k, v]) => `${k} x${v}`).join('; ')}`);
  }
  lines.push('');
  lines.push('### Predictions');
  lines.push('');
  lines.push(
    ...table(
      ['Prediction', 'Observed', 'Verdict'],
      r.e1.predictions.map((p) => [p.id, `\`${JSON.stringify(p.observed)}\``, `\`${p.verdict}\``]),
    ),
  );
  lines.push('');
  lines.push('## E2: latency');
  lines.push('');
  lines.push(
    `Live: ${r.e2.live.flags} flags, p50 ${r.e2.live.p50Ms} ms, p95 ${r.e2.live.p95Ms} ms, max ${r.e2.live.maxMs} ms (from the recorded response, or the record that established a new revision, to the flag). Offline: ${r.e2.offline.units} units, p50 ${r.e2.offline.p50Ms} ms, p95 ${r.e2.offline.p95Ms} ms, max ${r.e2.offline.maxMs} ms per unit. Machine: ${r.machine}, ${r.node}.`,
  );
  lines.push('');
  lines.push(
    ...table(
      ['Flag kind', 'N', 'p95 ms', 'max ms'],
      Object.entries(r.e2.live.byKind).map(([k, v]) => [k, v.n, v.p95Ms, v.maxMs]),
    ),
  );
  lines.push('');
  lines.push(
    ...table(
      ['Criterion / prediction', 'Threshold or expectation', 'Observed', 'Result'],
      [
        ...r.e2.criteria.map((c) => [
          c.id,
          c.threshold,
          c.observed,
          c.met === null ? 'n/a' : c.met ? 'met' : 'not met',
        ]),
        ...r.e2.predictions.map((p) => [
          p.id,
          `\`${JSON.stringify(p.expect)}\``,
          `\`${JSON.stringify(p.observed)}\``,
          `\`${p.verdict}\``,
        ]),
      ],
    ),
  );
  lines.push('');
  lines.push('## E3: precedence, by timestamp order only');
  lines.push('');
  lines.push(r.e3.rule);
  lines.push('');
  lines.push(
    ...table(
      ['Downstream use', 'Observations', 'Flag first', 'Tie', 'Use first', 'Median lead (ms)'],
      r.e3.rows.map((x) => [
        x.use,
        x.withFlagAndUse,
        x.flagFirst,
        x.tie,
        x.useFirst,
        x.medianLeadMs,
      ]),
    ),
  );
  lines.push('');
  lines.push(
    ...table(
      ['Prediction', 'Observed', 'Verdict'],
      r.e3.predictions.map((p) => [p.id, `\`${JSON.stringify(p.observed)}\``, `\`${p.verdict}\``]),
    ),
  );
  lines.push('');
  lines.push('## E4: intervention');
  lines.push('');
  lines.push(
    `Outcome \`${r.e4.outcome}\`: ${r.e4.outcomeReason}. Prediction E4.P1: \`${r.e4.predictions[0]?.verdict ?? 'undecided'}\`.`,
  );
  lines.push('');
  lines.push(...renderPathless(r.pathless));
  if (r.rerun) lines.push(...renderRerun(r.rerun));
  return `${lines.join('\n')}`;
}
