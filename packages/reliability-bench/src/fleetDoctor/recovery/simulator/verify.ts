/**
 * FD-13 verification: FD-G03 (no invalid evidence reuse, every edge case
 * reached in >= 100 schedules) and FD-G04 (incremental equals complete
 * recomputation at every quiescent point), plus the property and mutation
 * tests of protocol `engineTesting`.
 *
 * Work is reported as revalidation counts (observations re-run) for selective
 * invalidation and the broad-restart ablation on the same schedules. It is a
 * work count, not a latency measurement.
 *
 * Pure: no I/O, no `vscode`, no runtime dependency.
 */

import type { CoveragePoint } from '../../evidenceGraph/graph';
import {
  ENGINE_MUTANTS,
  type AttributionPolicy,
  type EngineMutant,
} from '../../evidenceGraph/types';
import { runSchedule, type CheckFamily, type RunResult } from './run';
import { generateSchedule, type Schedule, type ScheduleOptions } from './schedule';

/** The nine edge cases of protocol `invalidation.edgeCases`, in order. */
export const EDGE_CASES = [
  'duplicate_notifications',
  'missing_notifications',
  'restart_and_identifier_reuse',
  'identical_content_after_change',
  'unrelated_changes',
  'responses_during_transition',
  'unknown_attribution',
  'incomplete_declarations',
  'notification_ordering',
] as const;
export type EdgeCase = (typeof EDGE_CASES)[number];

/** A schedule reaches an edge case when the engine ran one of these code paths. */
export const EDGE_CASE_COVERAGE: Readonly<Record<EdgeCase, readonly CoveragePoint[]>> = {
  duplicate_notifications: ['duplicate_event', 'notification_no_new_work'],
  missing_notifications: ['gap', 'unverified_since_barrier'],
  restart_and_identifier_reuse: ['pid_reuse'],
  identical_content_after_change: ['early_cutoff'],
  unrelated_changes: ['unrelated_change'],
  responses_during_transition: ['transition'],
  unknown_attribution: ['unknown_attribution'],
  incomplete_declarations: ['undeclared_dependencies'],
  notification_ordering: ['out_of_order'],
};

export interface WorkTotals {
  readonly schedules: number;
  readonly selective: number;
  readonly broad: number;
  /** Bound evidence whose content truly changed (oracle). */
  readonly necessary: number;
  readonly selective_early_cutoffs: number;
}

export interface WorkSummary {
  readonly all: WorkTotals;
  readonly localized: WorkTotals & {
    /** 1 - selective / broad over the summed counts. */
    readonly reduction: number;
    /** Median per-schedule reduction over localized schedules where broad re-ran anything. */
    readonly median_reduction: number;
  };
  /** Schedules where selective re-ran fewer observations than the oracle requires (must be 0). */
  readonly below_necessary: number;
}

export interface VerificationReport {
  readonly first_seed: number;
  readonly schedules: number;
  readonly violations: Readonly<
    Partial<Record<CheckFamily | 'mode_disagreement' | 'order' | 'duplicates', number>>
  >;
  readonly examples: readonly string[];
  readonly coverage: Readonly<Record<EdgeCase, number>>;
  readonly order_checks: number;
  readonly duplicate_checks: number;
  readonly work: WorkSummary;
}

export interface VerifyOptions {
  readonly firstSeed: number;
  readonly schedules: number;
  /** Check FD-G04 after every single input on every n-th schedule (0: never). */
  readonly everyInputEvery?: number;
  /** Options for every schedule, such as fleet size. */
  readonly scheduleOptions?: ScheduleOptions;
  /** Attribution policy for every engine run; omitted: the signed protocol. */
  readonly attribution?: AttributionPolicy;
}

function sameOutcomes(a: RunResult, b: RunResult): string | null {
  const keys = new Set([...a.outcomes.keys(), ...b.outcomes.keys()]);
  for (const k of keys) {
    if (a.outcomes.get(k) !== b.outcomes.get(k)) {
      return `${k}: ${a.outcomes.get(k) ?? 'absent'} vs ${b.outcomes.get(k) ?? 'absent'}`;
    }
  }
  return null;
}

function median(xs: readonly number[]): number {
  if (xs.length === 0) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[m] : (s[m - 1] + s[m]) / 2;
}

function totals(): { -readonly [K in keyof WorkTotals]: number } {
  return { schedules: 0, selective: 0, broad: 0, necessary: 0, selective_early_cutoffs: 0 };
}

export function verifyEngine(opts: VerifyOptions): VerificationReport {
  const violations: Record<string, number> = {};
  const examples: string[] = [];
  const coverage = Object.fromEntries(EDGE_CASES.map((e) => [e, 0])) as Record<EdgeCase, number>;
  const all = totals();
  const local = totals();
  const reductions: number[] = [];
  let belowNecessary = 0;
  let orderChecks = 0;
  let duplicateChecks = 0;
  const flag = (family: string, seed: number, detail: string): void => {
    violations[family] = (violations[family] ?? 0) + 1;
    if (examples.length < 20) examples.push(`seed ${seed} [${family}] ${detail}`);
  };

  for (let i = 0; i < opts.schedules; i += 1) {
    const seed = opts.firstSeed + i;
    const schedule = generateSchedule(seed, opts.scheduleOptions);
    const every = opts.everyInputEvery ?? 0;
    const policy = opts.attribution !== undefined ? { attribution: opts.attribution } : {};
    const selective = runSchedule(schedule, {
      mode: 'selective',
      checkEveryInput: every > 0 && i % every === 0,
      ...policy,
    });
    const broad = runSchedule(schedule, { mode: 'broad', ...policy });
    for (const v of [...selective.violations, ...broad.violations]) flag(v.check, seed, v.detail);
    const disagreement = sameOutcomes(selective, broad);
    if (disagreement) flag('mode_disagreement', seed, disagreement);

    for (const e of EDGE_CASES) {
      if (EDGE_CASE_COVERAGE[e].some((p) => selective.coverage.has(p))) coverage[e] += 1;
    }

    // Order: the identical store, delivered in a random permutation.
    if (i % 4 === 0 || schedule.reordered) {
      orderChecks += 1;
      const shuffled = runSchedule(schedule, {
        mode: 'selective',
        shuffle: seed * 31 + 7,
        ...policy,
      });
      for (const v of shuffled.violations) flag(v.check, seed, `shuffled: ${v.detail}`);
      const d = sameOutcomes(selective, shuffled);
      if (d) flag('order', seed, d);
    }

    // Duplicates: the same schedule without them yields the same outcome and work.
    if (schedule.events.some((e) => e.duplicate !== null)) {
      duplicateChecks += 1;
      const plain = runSchedule(schedule, {
        mode: 'selective',
        withoutDuplicates: true,
        ...policy,
      });
      const d = sameOutcomes(selective, plain);
      if (d) flag('duplicates', seed, d);
      else if (plain.stats.revalidations !== selective.stats.revalidations) {
        flag(
          'duplicates',
          seed,
          `work ${selective.stats.revalidations} with duplicates vs ${plain.stats.revalidations}`,
        );
      }
    }

    if (selective.stats.revalidations < selective.necessary) belowNecessary += 1;
    const add = (t: ReturnType<typeof totals>): void => {
      t.schedules += 1;
      t.selective += selective.stats.revalidations;
      t.broad += broad.stats.revalidations;
      t.necessary += selective.necessary;
      t.selective_early_cutoffs += selective.stats.early_cutoffs;
    };
    add(all);
    if (schedule.localized) {
      add(local);
      if (broad.stats.revalidations > 0) {
        reductions.push(1 - selective.stats.revalidations / broad.stats.revalidations);
      }
    }
  }

  return {
    first_seed: opts.firstSeed,
    schedules: opts.schedules,
    violations,
    examples,
    coverage,
    order_checks: orderChecks,
    duplicate_checks: duplicateChecks,
    work: {
      all,
      localized: {
        ...local,
        reduction: local.broad === 0 ? 0 : 1 - local.selective / local.broad,
        median_reduction: median(reductions),
      },
      below_necessary: belowNecessary,
    },
  };
}

// --- input mutations --------------------------------------------------------

export interface InputMutation {
  readonly id: string;
  readonly protocol_test: string;
  readonly options: ScheduleOptions;
  /**
   * `safe`: the engine must stay correct. `control`: the mutation hides a
   * change from every signal Watchdog has, so the oracle must catch it; this
   * shows the checks can fail.
   */
  readonly expect: 'safe' | 'control';
}

export const INPUT_MUTATIONS: readonly InputMutation[] = [
  {
    id: 'undeclared_all',
    protocol_test: 'dependencies removed',
    options: { undeclared: 'all' },
    expect: 'safe',
  },
  {
    id: 'declared_without_floor',
    protocol_test: 'dependencies removed',
    options: { dropDeclared: 'floor' },
    expect: 'safe',
  },
  {
    id: 'wrong_versions',
    protocol_test: 'incorrect versions supplied',
    options: { wrongStamps: true },
    expect: 'safe',
  },
  {
    id: 'missing_frames',
    protocol_test: 'frames missing',
    options: { missingFrames: true },
    expect: 'safe',
  },
  {
    id: 'reordered_events',
    protocol_test: 'events reordered',
    options: { reorder: true },
    expect: 'safe',
  },
  {
    id: 'duplicate_notifications',
    protocol_test: 'duplicate and missing notifications',
    options: { duplicates: true },
    expect: 'safe',
  },
  {
    id: 'missing_notifications_with_gap',
    protocol_test: 'duplicate and missing notifications',
    options: { notificationDrops: 'gap' },
    expect: 'safe',
  },
  {
    id: 'pid_reuse',
    protocol_test: 'pid reuse',
    options: { pidReuse: true },
    expect: 'safe',
  },
  {
    id: 'silent_restarts',
    protocol_test: 'pid reuse',
    options: { silentRestarts: true, pidReuse: true, observeAfter: true },
    expect: 'safe',
  },
  {
    id: 'declared_without_call_boundary',
    protocol_test: 'dependencies removed',
    options: { dropDeclared: 'extra', boundaryFocus: true },
    expect: 'safe',
  },
  {
    id: 'silent_notification_loss',
    protocol_test: 'duplicate and missing notifications',
    options: { notificationDrops: 'silent' },
    expect: 'control',
  },
];

export interface MutationOutcome {
  readonly id: string;
  readonly expect: 'safe' | 'control';
  readonly schedules: number;
  /** Schedules with at least one violation of any check. */
  readonly violating: number;
  readonly example: string | null;
}

function violatingRuns(
  count: number,
  firstSeed: number,
  build: (seed: number) => Schedule,
  run: (s: Schedule) => RunResult,
): { violating: number; example: string | null } {
  let violating = 0;
  let example: string | null = null;
  for (let i = 0; i < count; i += 1) {
    const seed = firstSeed + i;
    const r = run(build(seed));
    if (r.violations.length > 0) {
      violating += 1;
      example ??= `seed ${seed} [${r.violations[0].check}] ${r.violations[0].detail}`;
    }
  }
  return { violating, example };
}

export function runInputMutations(firstSeed: number, schedules: number): MutationOutcome[] {
  return INPUT_MUTATIONS.map((m) => ({
    id: m.id,
    expect: m.expect,
    schedules,
    ...violatingRuns(
      schedules,
      firstSeed,
      (seed) => generateSchedule(seed, m.options),
      (s) => runSchedule(s, { mode: 'selective' }),
    ),
  }));
}

// --- engine mutants ---------------------------------------------------------

/** Schedule options that exercise the path each mutant breaks. */
export const MUTANT_WORKLOAD: Readonly<Record<EngineMutant, ScheduleOptions>> = {
  pid_only_identity: { pidReuse: true, silentRestarts: true, observeAfter: true },
  ignore_claim_dimension: {},
  no_kind_floor: { dropDeclared: 'floor' },
  ignore_transition: {},
  no_staleness: {},
  ignore_gap: { notificationDrops: 'gap' },
  fingerprint_cutoff: { mutationKinds: ['behaviour_change', 'catalog_touch'] },
  skip_dirty_findings: {},
};

export interface MutantOutcome {
  readonly mutant: EngineMutant;
  readonly schedules: number;
  readonly violating: number;
  readonly killed: boolean;
  readonly example: string | null;
}

export function runEngineMutants(firstSeed: number, schedules: number): MutantOutcome[] {
  return ENGINE_MUTANTS.map((mutant) => {
    const r = violatingRuns(
      schedules,
      firstSeed,
      (seed) => generateSchedule(seed, MUTANT_WORKLOAD[mutant]),
      (s) => runSchedule(s, { mode: 'selective', mutant }),
    );
    return { mutant, schedules, ...r, killed: r.violating > 0 };
  });
}
