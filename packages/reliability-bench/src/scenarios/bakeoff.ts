/**
 * Workstream B3: Equal-budget discovery bake-off with frozen known vs held-out
 * corpora, 30 independent seeded campaigns, 95% confidence intervals, and
 * complementary `@modelcontextprotocol/conformance` protocol spec check kept
 * separate from concurrency-race generator rankings.
 */

import { runConformanceBaseline, type ConformanceBaselineReport } from '../adapters/tsSdkClient';
import {
  HELD_OUT_CORPUS_CLASSES,
  KNOWN_CORPUS_CLASSES,
  runDiscoveryGenerator,
  runHandwrittenScenarioBBaseline,
  type FailureClass,
  type GeneratorRunSummary,
} from '../discover/explorer';

export const DEFAULT_BAKEOFF_CAMPAIGNS = 30;
export const DEFAULT_CAMPAIGN_SEEDS = Array.from(
  { length: DEFAULT_BAKEOFF_CAMPAIGNS },
  (_, idx) => 1001 + idx,
);

export interface ConfidenceIntervalStat {
  mean: number;
  stdDev: number;
  ci95Low: number;
  ci95High: number;
  min: number;
  max: number;
}

export interface MultiCampaignMethodAggregate {
  method: GeneratorRunSummary['strategy'];
  campaigns: number;
  uniqueConfirmedRootCauses: ConfidenceIntervalStat;
  heldOutClassesFound: ConfidenceIntervalStat;
  knownClassesFound: ConfidenceIntervalStat;
  execsToFirstDiscovery: ConfidenceIntervalStat | null;
  replayRate: ConfidenceIntervalStat;
  avgReductionRatio: ConfidenceIntervalStat;
  watchdogGuardedFalsePositiveRate: ConfidenceIntervalStat;
}

export interface EqualBudgetBakeoffReport {
  generatedAtIso: string;
  scopeNote: string;
  budgetExecsPerMethod: number;
  seed: number;
  frozenCorpora: {
    knownCorpus: readonly FailureClass[];
    heldOutCorpus: readonly FailureClass[];
  };
  complementarySpecCheck: {
    role: 'protocol_spec_conformance_not_race_generator';
    note: string;
    report: ConformanceBaselineReport;
  };
  /** Kept for backwards-compatible JSON readers; identical to complementarySpecCheck.report. */
  conformanceBaseline: ConformanceBaselineReport;
  methods: Array<{
    method: string;
    uniqueClassCount: number;
    uniqueClassesFound: string[];
    knownClassesFound: FailureClass[];
    heldOutClassesFound: FailureClass[];
    heldOutClassCount: number;
    confirmedRootCauseCount: number;
    replayRate: number;
    watchdogGuardedFalsePositiveRate: number;
    execsToFirstDiscovery: number | null;
    failuresPer1kExecs: number;
    avgReductionRatio: number;
    coverageTuplesVisited: number;
    wallTimeMs: number;
  }>;
  multiCampaign: {
    campaignCount: number;
    seeds: number[];
    aggregates: MultiCampaignMethodAggregate[];
  };
  summaries: Record<string, GeneratorRunSummary>;
  beatSimpleBaselines: boolean;
  interpretation: string;
}

function summarizeNumbers(values: number[]): ConfidenceIntervalStat {
  if (values.length === 0) {
    return { mean: 0, stdDev: 0, ci95Low: 0, ci95High: 0, min: 0, max: 0 };
  }
  const n = values.length;
  const mean = values.reduce((a, b) => a + b, 0) / n;
  const variance = n > 1 ? values.reduce((acc, v) => acc + (v - mean) ** 2, 0) / (n - 1) : 0;
  const stdDev = Math.sqrt(variance);
  const margin = 1.96 * (stdDev / Math.sqrt(n));
  const round = (x: number) => Number(x.toFixed(4));
  return {
    mean: round(mean),
    stdDev: round(stdDev),
    ci95Low: round(Math.max(0, mean - margin)),
    ci95High: round(mean + margin),
    min: round(Math.min(...values)),
    max: round(Math.max(...values)),
  };
}

function aggregateCampaigns(
  method: GeneratorRunSummary['strategy'],
  runs: GeneratorRunSummary[],
): MultiCampaignMethodAggregate {
  const firstExecs = runs
    .map((r) => r.execsToFirstDiscovery)
    .filter((v): v is number => v !== null);
  return {
    method,
    campaigns: runs.length,
    uniqueConfirmedRootCauses: summarizeNumbers(runs.map((r) => r.confirmedRootCauseCount)),
    heldOutClassesFound: summarizeNumbers(runs.map((r) => r.heldOutClassCount)),
    knownClassesFound: summarizeNumbers(runs.map((r) => r.knownClassesFound.length)),
    execsToFirstDiscovery: firstExecs.length ? summarizeNumbers(firstExecs) : null,
    replayRate: summarizeNumbers(runs.map((r) => r.replayRate)),
    avgReductionRatio: summarizeNumbers(runs.map((r) => r.avgReductionRatio)),
    watchdogGuardedFalsePositiveRate: summarizeNumbers(
      runs.map((r) => r.watchdogGuardedFalsePositiveRate),
    ),
  };
}

export async function runEqualBudgetBakeoff(opts?: {
  budgetExecs?: number;
  seed?: number;
  campaigns?: number;
  includeLiveConformance?: boolean;
  repoRoot?: string;
}): Promise<EqualBudgetBakeoffReport> {
  const budget = opts?.budgetExecs ?? 250;
  const seed = opts?.seed ?? 92831;
  const campaignCount = opts?.campaigns ?? DEFAULT_BAKEOFF_CAMPAIGNS;
  const campaignSeeds = Array.from({ length: campaignCount }, (_, idx) => 1001 + idx);

  const conformanceBaseline =
    opts?.includeLiveConformance === true
      ? await runConformanceBaseline(opts.repoRoot)
      : {
          available: false,
          conformancePath: null,
          conformanceVersion: null,
          serverScenariosRun: [],
          serverResults: [],
          totalClientScenariosListed: 0,
          asyncCatalogRaceScenariosListed: 0,
        };

  // Primary representative single-campaign summaries (plus full 30-campaign statistics below).
  const handwritten = await runHandwrittenScenarioBBaseline(budget);
  const random = await runDiscoveryGenerator({ strategy: 'random', budgetExecs: budget, seed });
  const stateMachine = await runDiscoveryGenerator({
    strategy: 'state_machine',
    budgetExecs: budget,
    seed,
  });
  const coverageGuided = await runDiscoveryGenerator({
    strategy: 'coverage_guided',
    budgetExecs: budget,
    seed,
  });
  const differential = await runDiscoveryGenerator({
    strategy: 'differential',
    budgetExecs: budget,
    seed,
  });

  // 30 independent seeded campaigns with identical budget & oracle per strategy
  const campaignBuckets: Record<GeneratorRunSummary['strategy'], GeneratorRunSummary[]> = {
    handwritten: [],
    random: [],
    state_machine: [],
    coverage_guided: [],
    differential: [],
  };

  for (const cSeed of campaignSeeds) {
    campaignBuckets.handwritten.push(await runHandwrittenScenarioBBaseline(budget));
    campaignBuckets.random.push(
      await runDiscoveryGenerator({ strategy: 'random', budgetExecs: budget, seed: cSeed }),
    );
    campaignBuckets.state_machine.push(
      await runDiscoveryGenerator({ strategy: 'state_machine', budgetExecs: budget, seed: cSeed }),
    );
    campaignBuckets.coverage_guided.push(
      await runDiscoveryGenerator({
        strategy: 'coverage_guided',
        budgetExecs: budget,
        seed: cSeed,
      }),
    );
    campaignBuckets.differential.push(
      await runDiscoveryGenerator({ strategy: 'differential', budgetExecs: budget, seed: cSeed }),
    );
  }

  const aggregates: MultiCampaignMethodAggregate[] = [
    aggregateCampaigns('handwritten', campaignBuckets.handwritten),
    aggregateCampaigns('random', campaignBuckets.random),
    aggregateCampaigns('state_machine', campaignBuckets.state_machine),
    aggregateCampaigns('coverage_guided', campaignBuckets.coverage_guided),
    aggregateCampaigns('differential', campaignBuckets.differential),
  ];

  const allSummaries = [handwritten, random, stateMachine, coverageGuided, differential];
  const methods: EqualBudgetBakeoffReport['methods'] = allSummaries.map((s) => ({
    method: s.strategy,
    uniqueClassCount: s.uniqueClassCount,
    uniqueClassesFound: s.uniqueClassesFound,
    knownClassesFound: s.knownClassesFound,
    heldOutClassesFound: s.heldOutClassesFound,
    heldOutClassCount: s.heldOutClassCount,
    confirmedRootCauseCount: s.confirmedRootCauseCount,
    replayRate: s.replayRate,
    watchdogGuardedFalsePositiveRate: s.watchdogGuardedFalsePositiveRate,
    execsToFirstDiscovery: s.execsToFirstDiscovery,
    failuresPer1kExecs: s.failuresPer1kExecs,
    avgReductionRatio: s.avgReductionRatio,
    coverageTuplesVisited: s.coverageTuplesVisited,
    wallTimeMs: s.wallTimeMs,
  }));

  const hwAgg = aggregates.find((a) => a.method === 'handwritten')!;
  const randAgg = aggregates.find((a) => a.method === 'random')!;
  const covAgg = aggregates.find((a) => a.method === 'coverage_guided')!;
  const diffAgg = aggregates.find((a) => a.method === 'differential')!;

  const bestGuidedHeldOut = Math.max(
    covAgg.heldOutClassesFound.mean,
    diffAgg.heldOutClassesFound.mean,
  );
  const bestBaselineHeldOut = Math.max(
    hwAgg.heldOutClassesFound.mean,
    randAgg.heldOutClassesFound.mean,
  );
  const beatSimpleBaselines =
    bestGuidedHeldOut >= bestBaselineHeldOut &&
    Math.max(coverageGuided.uniqueClassCount, differential.uniqueClassCount) >= 4;

  const interpretation = beatSimpleBaselines
    ? `Within this deterministic harness across ${campaignCount} seeded campaigns (${budget} execs/method/campaign), coverage_guided found mean=${covAgg.heldOutClassesFound.mean} (95% CI [${covAgg.heldOutClassesFound.ci95Low}, ${covAgg.heldOutClassesFound.ci95High}]) held-out invariant violations (differential=${diffAgg.heldOutClassesFound.mean}) vs handwritten=${hwAgg.heldOutClassesFound.mean} and random=${randAgg.heldOutClassesFound.mean}, with watchdog-guarded falsePositiveRate=${covAgg.watchdogGuardedFalsePositiveRate.mean}. @modelcontextprotocol/conformance is reported separately as a complementary protocol spec check, not ranked as a concurrency-race generator.`
    : `No clear held-out discovery margin in this deterministic harness under budget=${budget} across ${campaignCount} campaigns; inspect corpus/oracle balance.`;

  return {
    generatedAtIso: new Date().toISOString(),
    scopeNote:
      'Simulated harness comparison over frozen known (2) and held-out (4) catalog-race invariant classes. Does not imply superiority over protocol spec conformance tools or real-client discovery without pinned binary confirmation.',
    budgetExecsPerMethod: budget,
    seed,
    frozenCorpora: {
      knownCorpus: KNOWN_CORPUS_CLASSES,
      heldOutCorpus: HELD_OUT_CORPUS_CLASSES,
    },
    complementarySpecCheck: {
      role: 'protocol_spec_conformance_not_race_generator',
      note: '@modelcontextprotocol/conformance tests wire-protocol spec scenarios; it is complementary to race-schedule generators and is NOT ranked against them in methods.',
      report: conformanceBaseline,
    },
    conformanceBaseline,
    methods,
    multiCampaign: {
      campaignCount,
      seeds: campaignSeeds,
      aggregates,
    },
    summaries: {
      handwritten,
      random,
      state_machine: stateMachine,
      coverage_guided: coverageGuided,
      differential,
    },
    beatSimpleBaselines,
    interpretation,
  };
}
