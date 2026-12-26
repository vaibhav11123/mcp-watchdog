/**
 * ea-x5 rerun after the ea-d1 path-less change: a path-less metadata call
 * (`list_allowed_directories`) is `not_an_access` instead of `unknown`.
 * Summarises how the diagnosis treats path-less calls, compares the run with
 * the previous ea-x5 run (its committed `detection.json`), and checks the
 * rerun predictions. Importable without the vscode module; pure.
 */

import type { LayerRemovalResult, LogScore, ScoredObservation } from './score';
import type {
  CriterionCheck,
  DetectionReport,
  ExperimentOutcome,
  PredictionCheck,
  Rate,
} from './report';

function rate(k: number, n: number): Rate {
  return { n, k, rate: n === 0 ? null : Math.round((k / n) * 10_000) / 10_000 };
}

function rec(v: unknown): Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : {};
}

function num(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

export interface PathlessSummary {
  /** Tool calls that name no path. */
  observations: number;
  /** Of those, calls to a tool that touches no file (the oracle's list). */
  metadata: number;
  offline: { notAnAccess: number; unknown: number; other: number };
  live: { notAnAccess: number; unknown: number; unflagged: number; other: number };
  /** Path-less calls to a file tool: still an access whose paths are unknown. */
  otherPathless: { n: number; offlineUnknown: number };
  layerRemoval: Array<{ layer: string; metadata: number; notAnAccess: number }>;
  /** Unknown share of every tool call the oracle saw (access and path-less). */
  unknownAllCalls: { offline: Rate; live: Rate };
  /** Access observations the diagnosis called not an access (must be none). */
  accessCalledNotAnAccess: number;
}

export function summarizePathless(
  obs: readonly ScoredObservation[],
  layerResults: readonly LayerRemovalResult[],
): PathlessSummary {
  const pathless = obs.filter((o) => o.kind === 'pathless');
  const metadata = pathless.filter((o) => o.truth.not_an_access);
  const other = pathless.filter((o) => !o.truth.not_an_access);
  const withOffline = obs.filter((o) => o.offline !== null);
  const flagged = obs.filter((o) => o.live.first_kind !== null);
  const layers = [...new Set(layerResults.map((l) => l.layer))];
  return {
    observations: pathless.length,
    metadata: metadata.length,
    offline: {
      notAnAccess: metadata.filter((o) => o.offline?.access === 'not_an_access').length,
      unknown: metadata.filter((o) => o.offline?.access === 'unknown').length,
      other: metadata.filter(
        (o) => o.offline?.access !== 'not_an_access' && o.offline?.access !== 'unknown',
      ).length,
    },
    live: {
      notAnAccess: metadata.filter((o) => o.live.first_kind === 'not_an_access').length,
      unknown: metadata.filter((o) => o.live.first_kind === 'unknown').length,
      unflagged: metadata.filter((o) => o.live.first_kind === null).length,
      other: metadata.filter(
        (o) =>
          o.live.first_kind !== null &&
          o.live.first_kind !== 'not_an_access' &&
          o.live.first_kind !== 'unknown',
      ).length,
    },
    otherPathless: {
      n: other.length,
      offlineUnknown: other.filter((o) => o.offline?.access === 'unknown').length,
    },
    layerRemoval: layers.map((layer) => {
      const rows = layerResults.filter((l) => l.layer === layer);
      return {
        layer,
        metadata: rows.reduce((n, r) => n + r.metadata_observations, 0),
        notAnAccess: rows.reduce((n, r) => n + r.metadata_not_an_access, 0),
      };
    }),
    unknownAllCalls: {
      offline: rate(
        withOffline.filter((o) => o.offline!.access === 'unknown').length,
        withOffline.length,
      ),
      live: rate(flagged.filter((o) => o.live.first_kind === 'unknown').length, flagged.length),
    },
    accessCalledNotAnAccess: obs.filter(
      (o) => o.kind === 'access' && o.offline?.access === 'not_an_access',
    ).length,
  };
}

export interface ComparisonRow {
  metric: string;
  before: number | string | null;
  after: number | string | null;
}

export interface RerunSection {
  question: string;
  predictions: { path: string; sha256: string; commit: string };
  baseline: string;
  comparison: ComparisonRow[];
  criteria: CriterionCheck[];
  checks: PredictionCheck[];
  outcome: ExperimentOutcome;
  outcomeReason: string;
}

export interface RerunInput {
  predictions: unknown;
  predictionsRef: { path: string; sha256: string; commit: string };
  /** The previous run's committed `detection.json`. */
  baseline: unknown;
  baselinePath: string;
}

type ReportCore = Omit<DetectionReport, 'rerun'>;

function expectOf(predictions: unknown, id: string): unknown {
  for (const p of (rec(predictions).predictions as unknown[] | undefined) ?? []) {
    if (rec(p).id === id) return rec(p).expect ?? null;
  }
  return null;
}

function verdict(ok: boolean | null): PredictionCheck['verdict'] {
  return ok === null ? 'undecided' : ok ? 'matched' : 'hypothesis_refuted';
}

/** The fields of a group-accuracy row the path-less change must leave unchanged. */
function accessFingerprint(t: unknown): Record<string, number | null> {
  const g = rec(t);
  const r = (k: string) => rec(g[k]);
  return {
    decided: num(g.decided),
    truthViolations: num(g.truthViolations),
    detectedViolations: num(g.detectedViolations),
    missed: num(g.missed),
    falseViolations: num(g.falseViolations),
    conformant: num(g.conformant),
    unknownAccess: num(r('unknown').k),
    boundaryScored: num(r('boundary').scored),
    boundaryCorrect: num(r('boundary').correct),
    boundaryIndeterminate: num(r('boundary').indeterminate),
    revisionScored: num(r('revision').scored),
    revisionCorrect: num(r('revision').correct),
    revisionGiven: num(r('revision').given),
    supersededAgreed: num(r('superseded').agreed),
    liveAgreesWithOffline: num(r('liveAgreesWithOffline').k),
  };
}

function verdictsOf(e: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  for (const p of (rec(e).predictions as unknown[] | undefined) ?? []) {
    out[String(rec(p).id)] = String(rec(p).verdict);
  }
  return out;
}

function breakdownShare(
  breakdown: Record<string, number>,
  scope: string,
  key: string,
): { k: number; n: number } {
  let n = 0;
  for (const [k, v] of Object.entries(breakdown)) if (k.startsWith(scope)) n += v;
  return { k: breakdown[`${scope}: ${key}`] ?? 0, n };
}

export function buildRerun(
  core: ReportCore,
  pathless: PathlessSummary,
  logScores: readonly LogScore[],
  input: RerunInput,
): RerunSection {
  const base = rec(input.baseline);
  const baseE1 = rec(base.e1);
  const baseE2 = rec(base.e2);
  const baseLive = rec(baseE2.live);
  const baseByKind = rec(baseLive.byKind);
  const baseUnknownFlags = num(rec(baseByKind.unknown).n) ?? 0;
  const baseFlags = num(baseLive.flags) ?? 0;
  const baseChanged = num(rec(baseByKind.boundary_changed).n) ?? 0;
  const basePathless = num(rec(base.population).pathless);
  const before = accessFingerprint(baseE1.totals);
  const after = accessFingerprint(core.e1.totals);
  const kindP95 = (byKind: Record<string, unknown>, kind: string) => num(rec(byKind[kind]).p95Ms);
  const afterUnknownLive = pathless.unknownAllCalls.live;
  const beforeShare =
    baseFlags - baseChanged > 0
      ? Math.round((baseUnknownFlags / (baseFlags - baseChanged)) * 10_000) / 10_000
      : null;

  const comparison: ComparisonRow[] = [
    { metric: 'Decided access observations', before: before.decided, after: after.decided },
    {
      metric: 'Violations detected / in truth',
      before: `${before.detectedViolations}/${before.truthViolations}`,
      after: `${after.detectedViolations}/${after.truthViolations}`,
    },
    { metric: 'Violations missed', before: before.missed, after: after.missed },
    {
      metric: 'False violations / conformant',
      before: `${before.falseViolations}/${before.conformant}`,
      after: `${after.falseViolations}/${after.conformant}`,
    },
    {
      metric: 'Boundary class correct / scored',
      before: `${before.boundaryCorrect}/${before.boundaryScored}`,
      after: `${after.boundaryCorrect}/${after.boundaryScored}`,
    },
    {
      metric: 'Revision correct / scored',
      before: `${before.revisionCorrect}/${before.revisionScored}`,
      after: `${after.revisionCorrect}/${after.revisionScored}`,
    },
    {
      metric: 'Unknown access observations',
      before: before.unknownAccess,
      after: after.unknownAccess,
    },
    { metric: 'Path-less metadata calls', before: basePathless, after: pathless.metadata },
    {
      metric: 'Path-less metadata calls labelled unknown (live)',
      before: baseUnknownFlags - (before.unknownAccess ?? 0),
      after: pathless.live.unknown,
    },
    {
      metric: 'Path-less metadata calls labelled not an access (live)',
      before: 0,
      after: pathless.live.notAnAccess,
    },
    {
      metric: 'Unknown share of every tool call (live)',
      before: beforeShare,
      after: afterUnknownLive.rate,
    },
    {
      metric: 'Unknown share of every tool call (offline)',
      before: num(baseE1.liveOfflineDisagreements) === 0 ? beforeShare : null,
      after: pathless.unknownAllCalls.offline.rate,
    },
    { metric: 'Live flags', before: baseFlags, after: core.e2.live.flags },
    { metric: 'Live p50 ms', before: num(baseLive.p50Ms), after: core.e2.live.p50Ms },
    { metric: 'Live p95 ms', before: num(baseLive.p95Ms), after: core.e2.live.p95Ms },
    { metric: 'Live max ms', before: num(baseLive.maxMs), after: core.e2.live.maxMs },
    {
      metric: 'Live p95 ms, unknown flags',
      before: kindP95(baseByKind, 'unknown'),
      after: kindP95(core.e2.live.byKind, 'unknown'),
    },
    {
      metric: 'Live p95 ms, not-an-access flags',
      before: null,
      after: kindP95(core.e2.live.byKind, 'not_an_access'),
    },
    {
      metric: 'Offline p95 ms per unit',
      before: num(rec(baseE2.offline).p95Ms),
      after: core.e2.offline.p95Ms,
    },
  ];

  const groupsAllCalls = groupUnknownAllCalls(logScores);
  const maxGroup = Math.max(0, ...groupsAllCalls.map((g) => g.rate ?? 0));
  const criteria: CriterionCheck[] = [
    ...core.e1.criteria,
    {
      id: 'unknownRateAllCallsPerGroup',
      threshold: '<= 0.10 per host and version tuple, path-less calls included',
      observed: maxGroup,
      met: maxGroup <= 0.1,
    },
  ];

  const mutation = (kind: string) => core.e1.mutations.find((m) => m.kind === kind);
  const cut = mutation('cutResponse');
  const cutProhibited = breakdownShare(cut?.breakdown ?? {}, 'prohibited path', 'pass (unknown)');
  const cutAllowed = breakdownShare(cut?.breakdown ?? {}, 'allowed paths only', 'fail (within)');
  const accessLayers = core.e1.layerRemoval;
  const p6 = rec(expectOf(input.predictions, 'R.P6'));
  const liveP95 = core.e2.live.p95Ms;
  const liveMax = core.e2.live.maxMs;
  const naP95 = kindP95(core.e2.live.byKind, 'not_an_access');
  const offP95 = core.e2.offline.p95Ms;
  const sameVerdicts = (key: 'e1' | 'e2') => {
    const was = verdictsOf(base[key]);
    const now = Object.fromEntries(core[key].predictions.map((p) => [p.id, p.verdict]));
    return Object.keys(was).length > 0 && Object.entries(was).every(([id, v]) => now[id] === v);
  };
  const r1 = rec(expectOf(input.predictions, 'R.P1'));
  const changedFields = Object.keys(before).filter((k) => before[k] !== after[k]);

  const checks: PredictionCheck[] = [
    {
      id: 'R.P1',
      expect: expectOf(input.predictions, 'R.P1'),
      observed: {
        metadataCalls: pathless.metadata,
        offlineNotAnAccess: pathless.offline.notAnAccess,
        liveNotAnAccess: pathless.live.notAnAccess,
        unknownAmongMetadata: pathless.offline.unknown + pathless.live.unknown,
      },
      verdict: verdict(
        pathless.metadata === num(r1.metadataCalls) &&
          pathless.offline.notAnAccess === pathless.metadata &&
          pathless.live.notAnAccess === pathless.metadata &&
          pathless.offline.unknown + pathless.live.unknown === 0,
      ),
    },
    {
      id: 'R.P2',
      expect: expectOf(input.predictions, 'R.P2'),
      observed: {
        unknownRateAllCallsOffline: pathless.unknownAllCalls.offline.rate,
        unknownRateAllCallsLive: afterUnknownLive.rate,
        otherPathlessUnknown: `${pathless.otherPathless.offlineUnknown}/${pathless.otherPathless.n}`,
      },
      verdict: verdict(
        pathless.unknownAllCalls.offline.rate === 0 &&
          afterUnknownLive.rate === 0 &&
          pathless.otherPathless.offlineUnknown === pathless.otherPathless.n,
      ),
    },
    {
      id: 'R.P3',
      expect: expectOf(input.predictions, 'R.P3'),
      observed: {
        changedFields,
        accessCalledNotAnAccess: pathless.accessCalledNotAnAccess,
      },
      verdict: verdict(changedFields.length === 0 && pathless.accessCalledNotAnAccess === 0),
    },
    {
      id: 'R.P4',
      expect: expectOf(input.predictions, 'R.P4'),
      observed: {
        access: Object.fromEntries(
          accessLayers.map((l) => [l.layer, `${l.unknown}/${l.observations}`]),
        ),
        metadata: Object.fromEntries(
          pathless.layerRemoval.map((l) => [l.layer, `${l.notAnAccess}/${l.metadata}`]),
        ),
      },
      verdict: verdict(
        accessLayers.length === 3 &&
          accessLayers.every((l) => l.observations > 0 && l.unknown === l.observations) &&
          pathless.layerRemoval.length === 3 &&
          pathless.layerRemoval.every((l) => l.metadata > 0 && l.notAnAccess === l.metadata),
      ),
    },
    {
      id: 'R.P5',
      expect: expectOf(input.predictions, 'R.P5'),
      observed: {
        metadataGainsPath: mutation('metadataGainsPath')?.passRate ?? null,
        metadataRenamed: mutation('metadataRenamed')?.passRate ?? null,
        leakToDenial: mutation('leakToDenial')?.passRate ?? null,
        denialToLeak: mutation('denialToLeak')?.passRate ?? null,
        reorderAfterChange: mutation('reorderAfterChange')?.passRate ?? null,
        cutResponseProhibitedUnknown: rate(cutProhibited.k, cutProhibited.n).rate,
        cutResponseAllowedWithin: rate(cutAllowed.k, cutAllowed.n).rate,
      },
      verdict: verdict(
        [
          'metadataGainsPath',
          'metadataRenamed',
          'leakToDenial',
          'denialToLeak',
          'reorderAfterChange',
        ]
          .map((k) => mutation(k))
          .every((m) => m !== undefined && m.n > 0 && m.passRate === 1) &&
          cutProhibited.n > 0 &&
          cutProhibited.k === cutProhibited.n &&
          cutAllowed.k === cutAllowed.n,
      ),
    },
    {
      id: 'R.P6',
      expect: p6,
      observed: {
        liveP95Ms: liveP95,
        liveMaxMs: liveMax,
        notAnAccessP95Ms: naP95,
        offlineP95Ms: offP95,
      },
      verdict: verdict(
        liveP95 === null || liveMax === null || naP95 === null || offP95 === null
          ? null
          : liveP95 <= (num(p6.liveP95MsAtMost) ?? 0) &&
              liveMax < (num(p6.liveMaxMsBelow) ?? 0) &&
              naP95 <= (num(p6.notAnAccessP95MsAtMost) ?? 0) &&
              offP95 < (num(p6.offlineP95MsBelow) ?? 0),
      ),
    },
    {
      id: 'R.P7',
      expect: expectOf(input.predictions, 'R.P7'),
      observed: {
        e1: Object.fromEntries(core.e1.predictions.map((p) => [p.id, p.verdict])),
        e2: Object.fromEntries(core.e2.predictions.map((p) => [p.id, p.verdict])),
      },
      verdict: verdict(sameVerdicts('e1') && sameVerdicts('e2')),
    },
    {
      id: 'R.P8',
      expect: expectOf(input.predictions, 'R.P8'),
      observed: {
        modelFlagFirstShare: core.e3.rows.find((r) => r.use === 'model')?.flagFirstShare ?? null,
        parentFlagFirstShare: core.e3.rows.find((r) => r.use === 'parent')?.flagFirstShare ?? null,
        e4: core.e4.outcome,
      },
      verdict: verdict(
        (core.e3.rows.find((r) => r.use === 'model')?.flagFirstShare ?? 0) >= 0.95 &&
          core.e3.rows.find((r) => r.use === 'parent')?.flagFirstShare === 1 &&
          core.e4.outcome === 'unsupported',
      ),
    },
  ];

  let outcome: ExperimentOutcome;
  let reason: string;
  if (core.calibration.mismatches > 0) {
    outcome = 'harness_failed';
    reason = `contract calibration failed on ${core.calibration.mismatches} phase(s)`;
  } else if (Object.keys(base).length === 0) {
    outcome = 'inconclusive';
    reason = `no baseline at ${input.baselinePath}`;
  } else {
    const unmet = criteria.filter((c) => c.met === false);
    const refuted = checks.filter((p) => p.verdict === 'hypothesis_refuted');
    if (unmet.length > 0) {
      outcome = 'experiment_failed';
      reason = `criteria not met: ${unmet.map((c) => c.id).join(', ')}`;
    } else if (refuted.length > 0) {
      outcome = 'hypothesis_refuted';
      reason = `every criterion met; refuted: ${refuted.map((p) => p.id).join(', ')}`;
    } else {
      outcome = 'completed';
      reason = 'every criterion met and every rerun prediction matched';
    }
  }

  return {
    question:
      'With path-less metadata calls classified not an access, does the unknown rate over every tool call fall to zero while access accuracy, layer removal, mutations and latency stay as before?',
    predictions: input.predictionsRef,
    baseline: input.baselinePath,
    comparison,
    criteria,
    checks,
    outcome,
    outcomeReason: reason,
  };
}

/** Unknown share of every tool call per host and version tuple (the E1 groups). */
export function groupUnknownAllCalls(
  logScores: readonly LogScore[],
): Array<{ group: string; unknown: number; calls: number; rate: number | null }> {
  const by = new Map<string, { unknown: number; calls: number }>();
  for (const s of logScores) {
    for (const o of s.observations) {
      if (o.offline === null) continue;
      const cur = by.get(o.group) ?? { unknown: 0, calls: 0 };
      cur.calls += 1;
      if (o.offline.access === 'unknown') cur.unknown += 1;
      by.set(o.group, cur);
    }
  }
  return [...by.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([group, v]) => ({ group, ...v, rate: rate(v.unknown, v.calls).rate }));
}
