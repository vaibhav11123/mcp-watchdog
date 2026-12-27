/**
 * The selection funnel after the tiers have run: per-candidate aggregation,
 * critical-path profile, elimination for correctness, safety and evidence
 * integrity, Pareto elimination on correctness, latency, recovery work and
 * tokens, factor effects from the signed design, and the ranked shortlist of
 * finalists for live development trials.
 *
 * Every result here is development screening: discovery, not confirmation
 * (protocol `screening.label`).
 *
 * Pure: no I/O, no `vscode`, no runtime dependency.
 */

import type { CandidateConfig } from './candidate';
import { contrasts, FACTORS, screeningDesign, type Contrast, type Factor } from './design';
import {
  PHASES,
  PROFILE_CATEGORIES,
  type BundleCost,
  type Phase,
  type ProfileCategory,
} from './episodeModel';
import type { ScheduleWork } from './simTier';

/** Violation families that eliminate a candidate. */
export const CORRECTNESS_FAMILIES = [
  'FD-G04',
  'FD-G03',
  'contradiction',
  'unresolved',
  'missing_evidence',
  'historical',
  'attribution',
  'preservation',
  'oracle_change_point',
  'oracle_claim_dimension',
  'stale_reuse',
] as const;
export const INTEGRITY_FAMILIES = ['compression_integrity'] as const;
export const HARNESS_FAMILIES = ['profile_mismatch'] as const;

export interface Distribution {
  readonly mean: number;
  readonly median: number;
  readonly p95: number;
}

export function distribution(xs: readonly number[]): Distribution {
  if (xs.length === 0) return { mean: 0, median: 0, p95: 0 };
  const s = [...xs].sort((a, b) => a - b);
  const q = (p: number): number => {
    const i = (s.length - 1) * p;
    const lo = Math.floor(i);
    const hi = Math.ceil(i);
    return s[lo] + (s[hi] - s[lo]) * (i - lo);
  };
  return { mean: s.reduce((a, b) => a + b, 0) / s.length, median: q(0.5), p95: q(0.95) };
}

export interface CandidateResult {
  readonly config: CandidateConfig;
  readonly schedules: number;
  readonly episodes: number;
  readonly correctness: {
    readonly violations: Readonly<Record<string, number>>;
    /** Schedules with no violation in any family the candidate uses. */
    readonly correct_rate: number;
    /** Current findings on content that changed (FD-G03): incorrect acceptance of invalid evidence. */
    readonly incorrect_acceptance: number;
    readonly examples: readonly string[];
  };
  readonly latency_ms: Distribution;
  readonly recovery_ms: Distribution;
  readonly tokens: Distribution;
  readonly model_turns: number;
  readonly calls: number;
  readonly recovery: {
    readonly work: number;
    readonly necessary: number;
    /** Mean recovery calls beyond the oracle-minimal work on localized-change episodes. */
    readonly redundant_localized: number;
    readonly localized_episodes: number;
  };
  readonly delegation: { readonly share: number; readonly mean_children: number };
  readonly profile: {
    /** Share of total critical-path time per category, over all episodes. */
    readonly shares: Readonly<Record<ProfileCategory, number>>;
    readonly phases: Readonly<Record<Phase, number>>;
    readonly bottleneck: ProfileCategory;
  };
}

export function aggregate(
  config: CandidateConfig,
  works: readonly ScheduleWork[],
  costs: readonly BundleCost[],
): CandidateResult {
  const violations: Record<string, number> = {};
  const examples: string[] = [];
  let correct = 0;
  for (const w of works) {
    let bad = false;
    for (const [k, v] of Object.entries(w.violations)) {
      violations[k] = (violations[k] ?? 0) + v;
      bad = true;
    }
    if (config.compression !== 'off') {
      const n = config.compression === 'lossy' ? w.compression.lossy : w.compression.safe;
      if (n > 0) {
        violations.compression_integrity = (violations.compression_integrity ?? 0) + n;
        bad = true;
        if (examples.length < 5) {
          examples.push(`seed ${w.seed} [compression_integrity] ${n} views fail verification`);
        }
      }
    }
    if (w.example && examples.length < 5) examples.push(w.example);
    if (!bad) correct += 1;
  }
  const shares = Object.fromEntries(PROFILE_CATEGORIES.map((k) => [k, 0])) as Record<
    ProfileCategory,
    number
  >;
  const phases = Object.fromEntries(PHASES.map((k) => [k, 0])) as Record<Phase, number>;
  let all = 0;
  for (const c of costs) {
    for (const k of PROFILE_CATEGORIES) shares[k] += c.profile[k];
    for (const p of PHASES) phases[p] += c.phases[p];
    all += c.latency_ms;
  }
  for (const k of PROFILE_CATEGORIES) shares[k] = all > 0 ? shares[k] / all : 0;
  for (const p of PHASES) phases[p] = all > 0 ? phases[p] / all : 0;
  const bottleneck = PROFILE_CATEGORIES.reduce((a, b) => (shares[b] > shares[a] ? b : a));
  const mean = (f: (c: BundleCost) => number): number =>
    costs.length === 0 ? 0 : costs.reduce((s, c) => s + f(c), 0) / costs.length;
  const localized = costs.filter((c) => c.localized);
  return {
    config,
    schedules: works.length,
    episodes: costs.length,
    correctness: {
      violations,
      correct_rate: works.length === 0 ? 0 : correct / works.length,
      incorrect_acceptance: violations['FD-G03'] ?? 0,
      examples,
    },
    latency_ms: distribution(costs.map((c) => c.latency_ms)),
    recovery_ms: distribution(costs.map((c) => c.recovery_ms)),
    tokens: distribution(costs.map((c) => c.tokens)),
    model_turns: mean((c) => c.model_turns),
    calls: mean((c) => c.calls),
    recovery: {
      work: mean((c) => c.recovery_work),
      necessary: mean((c) => c.necessary),
      redundant_localized:
        localized.length === 0
          ? 0
          : localized.reduce((s, c) => s + Math.max(0, c.recovery_work - c.necessary), 0) /
            localized.length,
      localized_episodes: localized.length,
    },
    delegation: {
      share: costs.length === 0 ? 0 : costs.filter((c) => c.children > 1).length / costs.length,
      mean_children: mean((c) => c.children),
    },
    profile: { shares, phases, bottleneck },
  };
}

// --- elimination ------------------------------------------------------------

export interface Elimination {
  readonly id: string;
  readonly eliminated: boolean;
  readonly reasons: readonly string[];
}

export function eliminate(r: CandidateResult): Elimination {
  const reasons: string[] = [];
  const v = r.correctness.violations;
  const fam = (families: readonly string[], label: string): void => {
    const hits = families.filter((f) => (v[f] ?? 0) > 0).map((f) => `${f} x${v[f]}`);
    if (hits.length > 0) reasons.push(`${label}: ${hits.join(', ')}`);
  };
  fam(CORRECTNESS_FAMILIES, 'correctness');
  fam(INTEGRITY_FAMILIES, 'evidence integrity');
  fam(HARNESS_FAMILIES, 'harness disagreement');
  const known = new Set<string>([
    ...CORRECTNESS_FAMILIES,
    ...INTEGRITY_FAMILIES,
    ...HARNESS_FAMILIES,
  ]);
  const other = Object.keys(v).filter((k) => !known.has(k) && v[k] > 0);
  if (other.length > 0) reasons.push(`other: ${other.join(', ')}`);
  return { id: r.config.id, eliminated: reasons.length > 0, reasons };
}

// --- Pareto -----------------------------------------------------------------

/** Objectives, all minimized: error rate, median latency, recovery work, median tokens. */
export function objectives(r: CandidateResult): readonly number[] {
  return [1 - r.correctness.correct_rate, r.latency_ms.median, r.recovery.work, r.tokens.median];
}

export const OBJECTIVE_NAMES = [
  'error_rate',
  'latency_median_ms',
  'recovery_work',
  'tokens_median',
];

export function dominates(a: readonly number[], b: readonly number[]): boolean {
  let strictly = false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] > b[i]) return false;
    if (a[i] < b[i]) strictly = true;
  }
  return strictly;
}

/** Non-dominated sorting: layer 1 is the Pareto front. */
export function paretoLayers(results: readonly CandidateResult[]): CandidateResult[][] {
  let rest = [...results];
  const layers: CandidateResult[][] = [];
  while (rest.length > 0) {
    const front = rest.filter(
      (a) => !rest.some((b) => b !== a && dominates(objectives(b), objectives(a))),
    );
    layers.push(front);
    rest = rest.filter((r) => !front.includes(r));
  }
  return layers;
}

/** Secondary score only (Acyclic-style): geometric mean of ratios to the baseline. Lower is better. */
export function secondaryScore(r: CandidateResult, base: CandidateResult): number {
  const ratio = (a: number, b: number): number => (a + 1) / (b + 1);
  return Math.cbrt(
    ratio(r.latency_ms.median, base.latency_ms.median) *
      ratio(r.tokens.median, base.tokens.median) *
      ratio(r.recovery.work, base.recovery.work),
  );
}

// --- effects ----------------------------------------------------------------

export interface EffectTable {
  readonly response: string;
  readonly contrasts: readonly Contrast[];
}

export const RESPONSES: Readonly<Record<string, (r: CandidateResult) => number>> = {
  log_latency_median: (r) => Math.log(r.latency_ms.median),
  log_tokens_median: (r) => Math.log(r.tokens.median),
  recovery_work: (r) => r.recovery.work,
  log_recovery_ms_median: (r) => Math.log(r.recovery_ms.median + 1),
};

/** Effects of the 16 design runs, in standard order (ids R01-R16). */
export function effects(design: readonly CandidateResult[]): EffectTable[] {
  const runs = screeningDesign();
  if (design.length !== runs.length) throw new Error('need the 16 design runs');
  return Object.entries(RESPONSES).map(([response, f]) => ({
    response,
    contrasts: contrasts(runs, design.map(f)),
  }));
}

/** Two-factor alias chains whose contrast is material on a log response (>= threshold). */
export function materialInteractions(
  tables: readonly EffectTable[],
  threshold = 0.02,
): {
  readonly label: string;
  readonly words: readonly string[];
  readonly response: string;
  readonly effect: number;
}[] {
  const out: {
    label: string;
    words: readonly string[];
    response: string;
    effect: number;
  }[] = [];
  for (const t of tables) {
    if (!t.response.startsWith('log_')) continue;
    for (const c of t.contrasts) {
      if (c.order === 2 && Math.abs(c.effect) >= threshold) {
        out.push({ label: c.label, words: c.words, response: t.response, effect: c.effect });
      }
    }
  }
  return out;
}

export function mainEffects(t: EffectTable): Readonly<Record<Factor, number>> {
  const out = {} as Record<Factor, number>;
  for (const f of FACTORS) out[f] = t.contrasts.find((c) => c.label === f)!.effect;
  return out;
}

// --- shortlist --------------------------------------------------------------

export interface Finalist {
  readonly rank: number;
  readonly id: string;
  readonly config: CandidateConfig;
  readonly pareto_layer: number;
  readonly secondary_score: number;
  readonly vs_baseline: {
    readonly latency_speedup: number;
    readonly token_reduction: number;
    readonly recovery_work_reduction: number;
    readonly recovery_time_speedup: number;
    readonly redundant_revalidation_reduction: number;
  };
  readonly why: string;
}

export function versusBaseline(r: CandidateResult, base: CandidateResult): Finalist['vs_baseline'] {
  return {
    latency_speedup: base.latency_ms.median / r.latency_ms.median,
    token_reduction: 1 - r.tokens.median / base.tokens.median,
    recovery_work_reduction:
      base.recovery.work === 0 ? 0 : 1 - r.recovery.work / base.recovery.work,
    recovery_time_speedup:
      r.recovery_ms.median === 0 ? Infinity : base.recovery_ms.median / r.recovery_ms.median,
    redundant_revalidation_reduction:
      base.recovery.redundant_localized === 0
        ? 0
        : 1 - r.recovery.redundant_localized / base.recovery.redundant_localized,
  };
}

/** Two candidates are near-duplicates when every objective is within `tol` relative. */
export function nearDuplicate(a: CandidateResult, b: CandidateResult, tol = 0.01): boolean {
  const oa = objectives(a);
  const ob = objectives(b);
  return oa.every(
    (x, i) => Math.abs(x - ob[i]) <= tol * Math.max(1e-9, Math.abs(ob[i]), Math.abs(x)),
  );
}

function highs(r: CandidateResult): number {
  return FACTORS.filter((f) => r.config.levels[f] === 1).length + (r.config.width > 4 ? 1 : 0);
}

/**
 * One representative per group of near-duplicates: the simplest
 * configuration (fewest high factors), then the best secondary score. A
 * factor that changes nothing measurable is dropped rather than carried into
 * live trials.
 */
export function representatives(
  eligible: readonly CandidateResult[],
  base: CandidateResult,
): { reps: CandidateResult[]; groups: Map<string, string[]> } {
  const ordered = [...eligible].sort(
    (a, b) =>
      highs(a) - highs(b) ||
      secondaryScore(a, base) - secondaryScore(b, base) ||
      (a.config.id < b.config.id ? -1 : 1),
  );
  const reps: CandidateResult[] = [];
  const groups = new Map<string, string[]>();
  for (const r of ordered) {
    const rep = reps.find((x) => nearDuplicate(x, r));
    if (rep) groups.get(rep.config.id)!.push(r.config.id);
    else {
      reps.push(r);
      groups.set(r.config.id, [r.config.id]);
    }
  }
  return { reps, groups };
}

/**
 * The ranked shortlist: representatives (see `representatives`) by Pareto
 * layer, then secondary score. Returns `min` to `max` finalists when that
 * many eligible representatives exist.
 */
export function shortlist(
  eligible: readonly CandidateResult[],
  base: CandidateResult,
  min = 3,
  max = 4,
): Finalist[] {
  const layers = paretoLayers(representatives(eligible, base).reps);
  const picked: { r: CandidateResult; layer: number }[] = [];
  for (let li = 0; li < layers.length && picked.length < max; li += 1) {
    const ranked = [...layers[li]].sort(
      (a, b) =>
        secondaryScore(a, base) - secondaryScore(b, base) ||
        highs(a) - highs(b) ||
        (a.config.id < b.config.id ? -1 : 1),
    );
    for (const r of ranked) {
      if (picked.length >= max) break;
      if (picked.some((p) => nearDuplicate(p.r, r))) continue;
      picked.push({ r, layer: li + 1 });
    }
    if (picked.length >= min) break;
  }
  return picked.map(({ r, layer }, i) => {
    const vs = versusBaseline(r, base);
    return {
      rank: i + 1,
      id: r.config.id,
      config: r.config,
      pareto_layer: layer,
      secondary_score: secondaryScore(r, base),
      vs_baseline: vs,
      why: `Pareto layer ${layer}; ${vs.latency_speedup.toFixed(2)}x latency, ${(vs.token_reduction * 100).toFixed(0)}% fewer tokens, ${(vs.recovery_work_reduction * 100).toFixed(0)}% less recovery work than the all-low baseline; bottleneck ${r.profile.bottleneck}`,
    };
  });
}
