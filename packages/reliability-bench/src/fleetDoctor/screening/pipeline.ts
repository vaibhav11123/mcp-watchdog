/**
 * The multi-fidelity candidate-selection pipeline for development (master
 * mandate, research acceleration, steps 1-7 with the deterministic part of
 * step 8). It never runs a live model and never reads held-out instances:
 * tier 1 uses FD-13 stress schedules, calibration uses development episodes
 * and recorded traces.
 *
 * 1. Tier 1: every engine configuration over the FD-13 schedules, through the
 *    content-addressed cache (chunked, so an interrupted run resumes).
 * 2. Tier 2 and real-process calibration feed the cost model (caller).
 * 3. The 16 signed design runs and the negative controls on the same episodes.
 * 4. Critical-path profile per candidate.
 * 5. Elimination for correctness, safety and evidence integrity.
 * 6. Pareto elimination; effects and alias chains; explicit 2^2 runs for
 *    material aliased pairs.
 * 7. Ranked shortlist; a bounded-parallelism sweep and a leave-one-out
 *    preview on the top finalist; the experiment queue.
 *
 * Importable without the vscode module.
 */

import {
  designCandidates,
  engineKey,
  engineKeyId,
  fromLevels,
  negativeControls,
  withLevels,
  type CandidateConfig,
  type EngineKey,
} from './candidate';
import { ContentCache, RepetitionLedger, currentEnvironment } from './cache';
import type { Calibration } from './costModel';
import { FACTORS, levelsKey, type Factor, type Level } from './design';
import { bundleIndices, evaluateBundle } from './episodeModel';
import {
  aggregate,
  effects,
  eliminate,
  mainEffects,
  materialInteractions,
  paretoLayers,
  representatives,
  secondaryScore,
  shortlist,
  versusBaseline,
  type CandidateResult,
  type EffectTable,
  type Elimination,
  type Finalist,
} from './funnel';
import {
  cheapestNext,
  rank,
  stillImproving,
  targetRow,
  type Experiment,
  type StageBest,
  type TargetRow,
} from './queue';
import { evaluateChunk, type ScheduleWork } from './simTier';

export interface PipelineOptions {
  readonly firstSeed: number;
  readonly schedules: number;
  readonly chunk: number;
  readonly cache: ContentCache;
  readonly implementation: string;
  readonly calibration: Calibration;
  readonly ledger?: RepetitionLedger;
  readonly log?: (line: Record<string, unknown>) => void;
}

export interface FollowUp {
  readonly chain: string;
  readonly pair: string;
  readonly ids: readonly string[];
  /** (y++ - y+- - y-+ + y--) / 2 on log median latency and log median tokens. */
  readonly interaction: { readonly log_latency: number; readonly log_tokens: number };
}

export interface SweepRow {
  readonly finalist: string;
  readonly width: number;
  readonly latency_median_ms: number;
  readonly tokens_median: number;
}

export interface AblationRow {
  readonly candidate: string;
  readonly factor: Factor;
  readonly latency_ratio: number;
  readonly token_ratio: number;
  readonly recovery_work_ratio: number;
}

export interface BreakEvenRow {
  readonly evidence_scale: number;
  readonly delegated_share: number;
  readonly mean_children: number;
  readonly latency_gain: number;
}

export interface PipelineResult {
  readonly schedules: number;
  readonly first_seed: number;
  readonly episodes: number;
  readonly engine_keys: readonly string[];
  readonly results: readonly CandidateResult[];
  readonly eliminations: readonly Elimination[];
  readonly pareto_layers: readonly (readonly string[])[];
  readonly near_duplicate_groups: Readonly<Record<string, readonly string[]>>;
  readonly effects: readonly EffectTable[];
  readonly inert_factors: readonly Factor[];
  readonly follow_ups: readonly FollowUp[];
  readonly finalists: readonly (Finalist & {
    readonly role: 'pareto' | 'information';
    readonly note?: string;
  })[];
  readonly sweep: readonly SweepRow[];
  readonly ablation: readonly AblationRow[];
  readonly delegation_break_even: readonly BreakEvenRow[];
  readonly stages: readonly StageBest[];
  readonly targets: readonly TargetRow[];
  readonly queue: readonly Experiment[];
  readonly report: {
    /** Finalist 1: the simplest configuration within tolerance of the best score. */
    readonly best: string;
    /** Lowest secondary score among eligible candidates. */
    readonly best_raw: string;
    readonly bottleneck: { readonly category: string; readonly share: number };
    readonly cheapest_next: string | null;
    readonly still_improving: { readonly meaningful: boolean; readonly last_gain: number };
  };
  readonly compute: {
    readonly cache_hits: number;
    readonly cache_misses: number;
    readonly repetitions: number;
    readonly computed_cpu_ms: number;
  };
}

const SWEEP_WIDTHS = [1, 2, 8] as const;
const BREAK_EVEN_SCALES = [1, 2, 4, 8, 16] as const;

function tier1(
  keys: readonly EngineKey[],
  opts: PipelineOptions,
  ledger: RepetitionLedger,
): Map<string, ScheduleWork[]> {
  const out = new Map<string, ScheduleWork[]>();
  for (const key of keys) {
    const id = engineKeyId(key);
    if (out.has(id)) continue;
    const works: ScheduleWork[] = [];
    for (let start = 0; start < opts.schedules; start += opts.chunk) {
      const count = Math.min(opts.chunk, opts.schedules - start);
      const firstSeed = opts.firstSeed + start;
      const lookup = opts.cache.getOrCompute(
        {
          kind: 'tier1-chunk',
          inputs: { key, firstSeed, count, rates: opts.calibration.evidence },
          implementation: opts.implementation,
          environment: currentEnvironment(),
        },
        () => evaluateChunk(key, firstSeed, count, opts.calibration.evidence),
      );
      ledger.record(lookup);
      opts.log?.({
        stage: 'tier1',
        key: id,
        first_seed: firstSeed,
        count,
        cached: lookup.cached,
        compute_ms: Math.round(lookup.compute_ms),
        cache_key: lookup.key,
      });
      works.push(...lookup.result);
    }
    out.set(id, works);
  }
  return out;
}

export function runPipeline(opts: PipelineOptions): PipelineResult {
  const ledger = opts.ledger ?? new RepetitionLedger();
  const cal = opts.calibration;
  const design = designCandidates();
  const controls = negativeControls();
  const works = tier1([...design, ...controls].map(engineKey), opts, ledger);
  const anyWorks = works.values().next().value as ScheduleWork[];
  const bundles = bundleIndices(anyWorks.map((w) => w.connections));
  const results = new Map<string, CandidateResult>();
  const evaluate = (c: CandidateConfig, calib: Calibration = cal): CandidateResult => {
    const w = works.get(engineKeyId(engineKey(c)));
    if (!w) throw new Error(`no tier-1 work for ${engineKeyId(engineKey(c))}`);
    const costs = bundles.map((b) =>
      evaluateBundle(
        b.map((i) => w[i]),
        c,
        calib,
      ),
    );
    return aggregate(c, w, costs);
  };
  const add = (c: CandidateConfig): CandidateResult => {
    const known = results.get(c.id);
    if (known) return known;
    const r = evaluate(c);
    results.set(c.id, r);
    opts.log?.({ stage: 'candidate', id: c.id, origin: c.origin, levels: levelsKey(c.levels) });
    return r;
  };
  const byLevels = (levels: Record<Factor, Level>, width: number): CandidateResult | undefined =>
    [...results.values()].find(
      (r) =>
        r.config.width === width &&
        r.config.unsafe === undefined &&
        FACTORS.every((f) => r.config.levels[f] === levels[f]),
    );

  const designResults = design.map(add);
  controls.forEach(add);
  const base = designResults[0];
  const isEligible = (r: CandidateResult): boolean => !eliminate(r).eliminated;
  const bestOf = (pool: readonly CandidateResult[]): CandidateResult =>
    [...pool]
      .filter(isEligible)
      .sort((a, b) => secondaryScore(a, base) - secondaryScore(b, base))[0];
  const stages: StageBest[] = [];
  const stage = (name: string): void => {
    const b = bestOf([...results.values()].filter((r) => r.config.origin !== 'sweep'));
    stages.push({ stage: name, best_id: b.config.id, score: secondaryScore(b, base) });
  };
  stage('16-run screening');

  // Effects, inert factors and the 2^2 runs for material aliased pairs.
  const tables = effects(designResults);
  const meanWork = designResults.reduce((s, r) => s + r.recovery.work, 0) / designResults.length;
  const inert = FACTORS.filter((f) =>
    tables.every((t) => {
      const e = Math.abs(mainEffects(t)[f]);
      return t.response === 'recovery_work' ? e < 0.01 * Math.max(1, meanWork) : e < 0.005;
    }),
  );
  const bestDesign = bestOf(designResults);
  const followUps: FollowUp[] = [];
  const chains = new Map<string, readonly string[]>();
  for (const m of materialInteractions(tables)) chains.set(m.label, m.words);
  for (const [chain, words] of chains) {
    for (const pair of words.filter((w) => w.length === 2)) {
      const [x, y] = pair.split('') as [Factor, Factor];
      const cell = (lx: Level, ly: Level): CandidateResult => {
        const levels = withLevels(bestDesign.config.levels, { [x]: lx, [y]: ly });
        return (
          byLevels(levels, bestDesign.config.width) ??
          add(fromLevels(levels, `FU-${levelsKey(levels)}`, 'follow-up'))
        );
      };
      const cells = [cell(1, 1), cell(1, -1), cell(-1, 1), cell(-1, -1)];
      const inter = (f: (r: CandidateResult) => number): number =>
        (f(cells[0]) - f(cells[1]) - f(cells[2]) + f(cells[3])) / 2;
      followUps.push({
        chain,
        pair,
        ids: cells.map((c) => c.config.id),
        interaction: {
          log_latency: inter((r) => Math.log(r.latency_ms.median)),
          log_tokens: inter((r) => Math.log(r.tokens.median)),
        },
      });
    }
  }
  stage('2^2 alias follow-ups');

  // Shortlist from every eligible non-sweep candidate.
  const pool = [...results.values()].filter((r) => r.config.origin !== 'sweep' && isEligible(r));
  const picked = shortlist(pool, base, 3, 4);
  const finalists: PipelineResult['finalists'][number][] = picked.map((f) => ({
    ...f,
    role: 'pareto' as const,
  }));
  if (finalists.length < 4 && inert.includes('A') && finalists.length > 0) {
    const top = finalists[0].config;
    const levels = withLevels(top.levels, { A: top.levels.A === 1 ? -1 : 1 });
    const twin =
      byLevels(levels, top.width) ??
      add(fromLevels(levels, `FU-${levelsKey(levels)}`, 'follow-up'));
    if (isEligible(twin) && !finalists.some((f) => f.id === twin.config.id)) {
      finalists.push({
        rank: finalists.length + 1,
        id: twin.config.id,
        config: twin.config,
        pareto_layer: 0,
        secondary_score: secondaryScore(twin, base),
        vs_baseline: versusBaseline(twin, base),
        why: `A-twin of ${top.id}: same predicted cost at tiers 1-3`,
        role: 'information',
        note: 'Adaptive delegation is inert at tiers 1-3 (the cost model never delegates on 12-connection episodes); only live model behaviour can resolve it, and it is research question RQ1.',
      });
    }
  }
  stage('shortlist');

  // Bounded parallelism sweep on the finalists (screening holds width at 4).
  const sweep: SweepRow[] = [];
  for (const f of finalists) {
    for (const width of [...SWEEP_WIDTHS, f.config.width]) {
      const c: CandidateConfig =
        width === f.config.width
          ? f.config
          : { ...f.config, id: `SW-${f.id}-w${width}`, origin: 'sweep', width };
      const r = width === f.config.width ? results.get(f.id)! : add(c);
      sweep.push({
        finalist: f.id,
        width,
        latency_median_ms: r.latency_ms.median,
        tokens_median: r.tokens.median,
      });
    }
  }

  // Leave-one-out preview on the top finalist (deterministic tiers only).
  const ablation: AblationRow[] = [];
  if (finalists.length > 0) {
    const top = results.get(finalists[0].id)!;
    for (const fct of FACTORS) {
      if (top.config.levels[fct] !== 1) continue;
      const levels = withLevels(top.config.levels, { [fct]: -1 });
      const r =
        byLevels(levels, top.config.width) ??
        add(fromLevels(levels, `LOO-${levelsKey(levels)}`, 'follow-up'));
      ablation.push({
        candidate: top.config.id,
        factor: fct,
        latency_ratio: r.latency_ms.median / top.latency_ms.median,
        token_ratio: r.tokens.median / top.tokens.median,
        recovery_work_ratio: top.recovery.work === 0 ? 1 : r.recovery.work / top.recovery.work,
      });
    }
  }

  // Delegation break-even: scale the per-call evidence until adaptive delegation pays.
  const breakEven: BreakEvenRow[] = [];
  const probe =
    finalists.find((f) => f.config.levels.A === 1)?.config ??
    fromLevels(withLevels(bestDesign.config.levels, { A: 1 }), 'BE-probe', 'follow-up');
  const solo = { ...probe, delegation: 'none' as const };
  for (const scale of BREAK_EVEN_SCALES) {
    const scaled: Calibration = {
      ...cal,
      evidence_tokens_by_kind: Object.fromEntries(
        Object.entries(cal.evidence_tokens_by_kind).map(([k, v]) => [
          k,
          { full: v.full * scale, compact: v.compact * scale },
        ]),
      ),
      prior_evidence_tokens: {
        full: cal.prior_evidence_tokens.full * scale,
        compact: cal.prior_evidence_tokens.compact * scale,
      },
    };
    const a = evaluate(probe, scaled);
    const s = evaluate(solo, scaled);
    breakEven.push({
      evidence_scale: scale,
      delegated_share: a.delegation.share,
      mean_children: a.delegation.mean_children,
      latency_gain: s.latency_ms.median / a.latency_ms.median,
    });
  }

  // Targets, bottleneck and the queue.
  const best = results.get(finalists[0]?.id ?? bestDesign.config.id)!;
  const vs = versusBaseline(best, base);
  const anyViolation = (r: CandidateResult): boolean => r.correctness.correct_rate < 1;
  const eligibleAll = [...results.values()].filter(isEligible);
  const targets: TargetRow[] = [
    targetRow(
      'fully correct fleet diagnosis',
      null,
      '%',
      { minimum: 85, exceptional: 95, stretch: 98 },
      'needs live model behaviour (tier 4+)',
    ),
    targetRow(
      'quality gain over strongest single-agent baseline',
      null,
      'pp',
      { minimum: 5, exceptional: 15, stretch: 25 },
      'needs live model behaviour (tier 4+)',
    ),
    targetRow(
      'end-to-end speedup at comparable quality',
      vs.latency_speedup,
      'x',
      { minimum: 1.25, exceptional: 2, stretch: 3 },
      'modelled, pacing-adjusted; comparable quality = zero tier-1 violations',
    ),
    targetRow(
      'reduction in redundant revalidation after localized faults',
      vs.redundant_revalidation_reduction * 100,
      '%',
      { minimum: 30, exceptional: 70, stretch: 90 },
    ),
    targetRow(
      'reduction in recovery time',
      vs.recovery_time_speedup,
      'x',
      { minimum: 1.5, exceptional: 3, stretch: 5 },
      'modelled',
    ),
    targetRow(
      'model tokens at comparable quality (reduction)',
      vs.token_reduction * 100,
      '%',
      { minimum: 0, exceptional: 25, stretch: 50 },
      'modelled',
    ),
    targetRow(
      'incremental vs full recomputation agreement',
      eligibleAll.some(anyViolation) ? 0 : 100,
      '%',
      { minimum: 100, exceptional: 100, stretch: 100 },
      `FD-G04 over ${opts.schedules} schedules per engine configuration`,
    ),
    targetRow(
      'incorrect acceptance of known-invalid evidence (eligible candidates)',
      eligibleAll.reduce((s, r) => s + r.correctness.incorrect_acceptance, 0) === 0 ? 1 : 0,
      'pass',
      { minimum: 1, exceptional: 1, stretch: 1 },
      '1 = zero FD-G03 violations',
    ),
    targetRow(
      'independently qualified live model families',
      null,
      'families',
      { minimum: 1, exceptional: 2, stretch: 3 },
      'needs live qualification',
    ),
  ];
  const share = best.profile.shares[best.profile.bottleneck];
  const turnsPerEpisode = (id: string): number => results.get(id)!.model_turns;
  const tokensPerEpisode = (id: string): number => results.get(id)!.tokens.mean;
  const queue: Experiment[] = [
    {
      id: 'tier1-schedules',
      tier: 1,
      title: `Tier 1: ${opts.schedules} FD-13 schedules x ${works.size} engine configurations`,
      hypothesis: 'Safe candidates show zero violations; unsafe controls are caught',
      expected_information: 0,
      engineering_value: 1,
      cost: { compute_s: ledger.computeMs / 1000, live_requests: 0, live_tokens: 0 },
      status: 'done',
      result: `${eligibleAll.length} eligible, ${results.size - eligibleAll.length} eliminated`,
    },
    ...followUps.map(
      (f): Experiment => ({
        id: `alias-${f.pair}`,
        tier: 1,
        title: `2^2 runs for ${f.pair} (chain ${f.chain})`,
        hypothesis: `${f.pair} carries the ${f.chain} chain contrast`,
        expected_information: 0,
        engineering_value: 0.5,
        cost: { compute_s: 1, live_requests: 0, live_tokens: 0 },
        status: 'done',
        result: `interaction ${f.interaction.log_latency.toFixed(3)} log latency, ${f.interaction.log_tokens.toFixed(3)} log tokens`,
      }),
    ),
    ...finalists.map(
      (f): Experiment => ({
        id: `live-dev-${f.id}`,
        tier: 4,
        title: `Live development trial: ${f.id} on the 15 development episodes`,
        hypothesis:
          f.role === 'information'
            ? 'Adaptive delegation changes correctness or latency under live model behaviour'
            : 'The modelled gains hold with live model behaviour, at non-inferior correctness',
        expected_information: f.role === 'information' ? 0.9 : 0.7,
        engineering_value: 0.8,
        cost: {
          compute_s: 15 * 60,
          live_requests: Math.ceil(15 * turnsPerEpisode(f.id)),
          live_tokens: Math.ceil(15 * tokensPerEpisode(f.id)),
        },
        status: 'blocked',
        blocked_by:
          'D5/D6 drivers and the FD-14 live budget approval; shares the daily Gemini quota with A3',
      }),
    ),
    {
      id: 'tier3-scripted-finalists',
      tier: 3,
      title: 'Real CLI hosts + scripted model: finalists on the development episodes',
      hypothesis:
        'Host and tool-server integration preserves the tier-1 correctness of each finalist',
      expected_information: 0.5,
      engineering_value: 0.7,
      cost: { compute_s: finalists.length * 15 * 5, live_requests: 0, live_tokens: 0 },
      status: 'blocked',
      blocked_by:
        'a driver that runs a candidate configuration on the arm runner (PR #136) with the scripted model (PR #146)',
    },
    {
      id: 'latency-model-by-role',
      tier: 2,
      title: 'Refit the turn-latency model per role (parent, child) and per output size',
      hypothesis:
        'The single linear turn-latency fit hides a parent/child role effect that moves the delegation break-even',
      expected_information: breakEven.some((b) => b.latency_gain > 1.05) ? 0.4 : 0.2,
      engineering_value: 0.3,
      cost: { compute_s: 5, live_requests: 0, live_tokens: 0 },
      status: 'pending',
    },
    {
      id: 'tier1-extension',
      tier: 1,
      title: `Tier 1 extension: ${opts.schedules} more schedules per engine configuration`,
      hypothesis: `Lowers the zero-violation one-sided 95% upper bound from ${(3 / opts.schedules).toExponential(1)} to ${(3 / (2 * opts.schedules)).toExponential(1)} per schedule`,
      expected_information: 0.05,
      engineering_value: 0.2,
      cost: { compute_s: Math.max(1, ledger.computeMs / 1000), live_requests: 0, live_tokens: 0 },
      status: 'pending',
    },
  ];
  const ranked = rank(queue);
  const next = cheapestNext(queue);
  return {
    schedules: opts.schedules,
    first_seed: opts.firstSeed,
    episodes: bundles.length,
    engine_keys: [...works.keys()],
    results: [...results.values()],
    eliminations: [...results.values()].map(eliminate),
    pareto_layers: paretoLayers(pool).map((l) => l.map((r) => r.config.id)),
    near_duplicate_groups: Object.fromEntries(representatives(pool, base).groups),
    effects: tables,
    inert_factors: inert,
    follow_ups: followUps,
    finalists,
    sweep,
    ablation,
    delegation_break_even: breakEven,
    stages,
    targets,
    queue: ranked,
    report: {
      best: best.config.id,
      best_raw: stages[stages.length - 1].best_id,
      bottleneck: { category: best.profile.bottleneck, share },
      cheapest_next: next?.id ?? null,
      still_improving: stillImproving(stages),
    },
    compute: {
      cache_hits: opts.cache.hits,
      cache_misses: opts.cache.misses,
      repetitions: ledger.repetitions,
      computed_cpu_ms: ledger.computeMs,
    },
  };
}
