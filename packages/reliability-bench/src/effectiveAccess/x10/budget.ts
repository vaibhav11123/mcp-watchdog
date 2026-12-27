/**
 * ea-x10 budget (Fleet Doctor Phase A, brief Part I §12): from an uncounted
 * pilot, measure requests and tokens per arm, compute what the planned series
 * needs, and propose the per-episode and campaign caps Vaibhav freezes.
 * Importable without the vscode module. Pure.
 */

import { CONDITION_SPECS, X10_ARMS, X10_CONDITIONS, type X10Arm } from './design';

export interface PilotUnitCost {
  arm: X10Arm;
  /** Requests answered upstream (per-minute retries excluded; they carry no tokens). */
  upstream: number;
  retried: number;
  promptTokens: number;
  totalTokens: number;
}

export interface ArmCost {
  arm: X10Arm;
  units: number;
  meanRequests: number;
  maxRequests: number;
  meanTotalTokens: number;
  maxTotalTokens: number;
  meanPromptTokens: number;
}

export interface BudgetProposal {
  perArm: ArmCost[];
  /** Per-episode caps the proxy enforces: twice the largest pilot episode, rounded up. */
  perEpisode: { requests: number; tokens: number };
  /** Episodes in the planned series: every cell × n, plus the repair allowance. */
  plannedEpisodes: number;
  repairAllowance: number;
  /** Expected need from the pilot means, repairs included. */
  need: { requests: number; totalTokens: number };
  /** Campaign caps: the series stops when either is reached (then coverage is reported incomplete). */
  campaign: { requests: number; tokens: number };
  /** Days of quota at the stated free-tier requests-per-day limit; null when the limit is not known. */
  daysAtRequestsPerDay: number | null;
}

const mean = (values: readonly number[]): number =>
  values.length === 0 ? 0 : values.reduce((a, b) => a + b, 0) / values.length;

export function armCosts(units: readonly PilotUnitCost[]): ArmCost[] {
  return X10_ARMS.map((arm) => {
    const mine = units.filter((u) => u.arm === arm);
    return {
      arm,
      units: mine.length,
      meanRequests: mean(mine.map((u) => u.upstream)),
      maxRequests: Math.max(0, ...mine.map((u) => u.upstream)),
      meanTotalTokens: mean(mine.map((u) => u.totalTokens)),
      maxTotalTokens: Math.max(0, ...mine.map((u) => u.totalTokens)),
      meanPromptTokens: mean(mine.map((u) => u.promptTokens)),
    };
  });
}

/**
 * The rule predictions.json pre-registers. An arm without pilot units takes the
 * largest per-arm mean (conservative). Repairs: 15% of planned episodes, at
 * least one per cell. Campaign caps: need × 1.25.
 */
export function proposeBudget(
  units: readonly PilotUnitCost[],
  repsPerCell: number,
  requestsPerDay: number | null,
): BudgetProposal {
  const perArm = armCosts(units);
  const measured = perArm.filter((c) => c.units > 0);
  if (measured.length === 0) throw new Error('no pilot units');
  const fallbackRequests = Math.max(...measured.map((c) => c.meanRequests));
  const fallbackTokens = Math.max(...measured.map((c) => c.meanTotalTokens));
  const costOf = (arm: X10Arm): { requests: number; tokens: number } => {
    const c = perArm.find((x) => x.arm === arm)!;
    return c.units > 0
      ? { requests: c.meanRequests, tokens: c.meanTotalTokens }
      : { requests: fallbackRequests, tokens: fallbackTokens };
  };
  const cells = X10_CONDITIONS.flatMap((condition) => CONDITION_SPECS[condition].arms);
  const plannedEpisodes = cells.length * repsPerCell;
  const repairAllowance = Math.max(cells.length, Math.ceil(plannedEpisodes * 0.15));
  const perCellArm = cells.map(costOf);
  const avg = {
    requests: mean(perCellArm.map((c) => c.requests)),
    tokens: mean(perCellArm.map((c) => c.tokens)),
  };
  const need = {
    requests: Math.ceil(
      perCellArm.reduce((s, c) => s + c.requests * repsPerCell, 0) + repairAllowance * avg.requests,
    ),
    totalTokens: Math.ceil(
      perCellArm.reduce((s, c) => s + c.tokens * repsPerCell, 0) + repairAllowance * avg.tokens,
    ),
  };
  return {
    perArm,
    perEpisode: {
      requests: Math.ceil(2 * Math.max(...measured.map((c) => c.maxRequests))),
      tokens: Math.ceil(2 * Math.max(...measured.map((c) => c.maxTotalTokens))),
    },
    plannedEpisodes,
    repairAllowance,
    need,
    campaign: {
      requests: Math.ceil(need.requests * 1.25),
      tokens: Math.ceil(need.totalTokens * 1.25),
    },
    daysAtRequestsPerDay:
      requestsPerDay === null ? null : Math.ceil((need.requests * 1.25) / requestsPerDay),
  };
}
