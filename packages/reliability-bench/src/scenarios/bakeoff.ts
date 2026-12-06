/**
 * Equal-budget discovery bake-off:
 * Compares official `@modelcontextprotocol/conformance`, fixed handwritten
 * Scenario B, uniform random generation, state-machine generation,
 * coverage-guided exploration, and differential exploration at IDENTICAL
 * execution budget (`budgetExecs` default 250).
 */

import { runConformanceBaseline, type ConformanceBaselineReport } from '../adapters/tsSdkClient';
import {
  runDiscoveryGenerator,
  runHandwrittenScenarioBBaseline,
  type GeneratorRunSummary,
} from '../discover/explorer';

export interface EqualBudgetBakeoffReport {
  generatedAtIso: string;
  budgetExecsPerMethod: number;
  seed: number;
  conformanceBaseline: ConformanceBaselineReport;
  methods: Array<{
    method: string;
    uniqueClassCount: number;
    uniqueClassesFound: string[];
    execsToFirstDiscovery: number | null;
    failuresPer1kExecs: number;
    avgReductionRatio: number;
    coverageTuplesVisited: number;
    wallTimeMs: number;
  }>;
  summaries: Record<string, GeneratorRunSummary>;
  beatSimpleBaselines: boolean;
  interpretation: string;
}

export async function runEqualBudgetBakeoff(opts?: {
  budgetExecs?: number;
  seed?: number;
  includeLiveConformance?: boolean;
  repoRoot?: string;
}): Promise<EqualBudgetBakeoffReport> {
  const budget = opts?.budgetExecs ?? 250;
  const seed = opts?.seed ?? 92831;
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

  const allSummaries = [handwritten, random, stateMachine, coverageGuided, differential];
  const methods: EqualBudgetBakeoffReport['methods'] = [
    ...(conformanceBaseline.available
      ? [
          {
            method: `mcp-conformance@${conformanceBaseline.conformanceVersion ?? '0.1.16'}`,
            uniqueClassCount: conformanceBaseline.asyncCatalogRaceScenariosListed,
            uniqueClassesFound: [],
            execsToFirstDiscovery: null,
            failuresPer1kExecs: 0,
            avgReductionRatio: 0,
            coverageTuplesVisited: conformanceBaseline.serverScenariosRun.length,
            wallTimeMs: 0,
          },
        ]
      : []),
    ...allSummaries.map((s) => ({
      method: s.strategy,
      uniqueClassCount: s.uniqueClassCount,
      uniqueClassesFound: s.uniqueClassesFound,
      execsToFirstDiscovery: s.execsToFirstDiscovery,
      failuresPer1kExecs: s.failuresPer1kExecs,
      avgReductionRatio: s.avgReductionRatio,
      coverageTuplesVisited: s.coverageTuplesVisited,
      wallTimeMs: s.wallTimeMs,
    })),
  ];

  const bestWatchdog = Math.max(coverageGuided.uniqueClassCount, differential.uniqueClassCount);
  const bestBaseline = Math.max(handwritten.uniqueClassCount, random.uniqueClassCount);
  const beatSimpleBaselines = bestWatchdog >= bestBaseline && bestWatchdog >= 4;

  const interpretation = beatSimpleBaselines
    ? `At equal budget (${budget} execs), guided/differential discovery found ${bestWatchdog} unique failure classes (vs handwritten=${handwritten.uniqueClassCount}, random=${random.uniqueClassCount}, conformance_async_race_coverage=${conformanceBaseline.asyncCatalogRaceScenariosListed}).`
    : `No clear win over simpler baseline under budget=${budget} (guided=${bestWatchdog} vs baseline=${bestBaseline}); inspect fault mix.`;

  return {
    generatedAtIso: new Date().toISOString(),
    budgetExecsPerMethod: budget,
    seed,
    conformanceBaseline,
    methods,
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
