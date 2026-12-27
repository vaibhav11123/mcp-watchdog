/**
 * Experiment priority queue (master mandate, research acceleration): pending
 * experiments ranked by expected information and engineering value per unit
 * cost, where live model requests weigh against the shared daily quota. The
 * report names the best verified result so far, the gap to the protocol's
 * Part II target bands, the current bottleneck, the cheapest next experiment
 * and whether optimization is still producing meaningful gains.
 *
 * Pure: no I/O, no `vscode`, no runtime dependency.
 */

export type ExperimentStatus = 'pending' | 'done' | 'blocked';

export interface ExperimentCost {
  /** Estimated or measured CPU seconds. */
  readonly compute_s: number;
  /** Live model requests (shared quota; none are made by the screening). */
  readonly live_requests: number;
  readonly live_tokens: number;
}

export interface Experiment {
  readonly id: string;
  readonly tier: 1 | 2 | 3 | 4;
  readonly title: string;
  readonly hypothesis: string;
  /** 0-1: how much the outcome could change the shortlist or a decision. */
  readonly expected_information: number;
  /** 0-1: value of the outcome to the product or the confirmatory run. */
  readonly engineering_value: number;
  readonly cost: ExperimentCost;
  readonly status: ExperimentStatus;
  readonly blocked_by?: string;
  readonly result?: string;
}

/** Live requests that cost as much as ten CPU minutes: a tenth of the 460-request daily cap. */
export const LIVE_REQUESTS_PER_COST_UNIT = 46;
export const COMPUTE_S_PER_COST_UNIT = 600;

export function costUnits(c: ExperimentCost): number {
  return c.compute_s / COMPUTE_S_PER_COST_UNIT + c.live_requests / LIVE_REQUESTS_PER_COST_UNIT;
}

export function priority(e: Experiment): number {
  return (0.6 * e.expected_information + 0.4 * e.engineering_value) / (1 + costUnits(e.cost));
}

export function rank(queue: readonly Experiment[]): Experiment[] {
  return [...queue].sort((a, b) => priority(b) - priority(a) || (a.id < b.id ? -1 : 1));
}

export type TargetTier = 'stretch' | 'exceptional' | 'minimum' | 'not met' | 'not measurable';

export interface TargetRow {
  readonly metric: string;
  readonly value: number | null;
  readonly unit: string;
  readonly minimum: number;
  readonly exceptional: number;
  readonly stretch: number;
  readonly tier: TargetTier;
  /** Distance to the exceptional band in the metric's unit; 0 when reached. */
  readonly gap_to_exceptional: number | null;
  readonly note?: string;
}

/** Higher is better for every row as expressed here. */
export function targetRow(
  metric: string,
  value: number | null,
  unit: string,
  bands: { minimum: number; exceptional: number; stretch: number },
  note?: string,
): TargetRow {
  if (value === null) {
    return {
      metric,
      value,
      unit,
      ...bands,
      tier: 'not measurable',
      gap_to_exceptional: null,
      ...(note ? { note } : {}),
    };
  }
  const tier: TargetTier =
    value >= bands.stretch
      ? 'stretch'
      : value >= bands.exceptional
        ? 'exceptional'
        : value >= bands.minimum
          ? 'minimum'
          : 'not met';
  return {
    metric,
    value,
    unit,
    ...bands,
    tier,
    gap_to_exceptional: Math.max(0, bands.exceptional - value),
    ...(note ? { note } : {}),
  };
}

export interface StageBest {
  readonly stage: string;
  readonly best_id: string;
  /** Secondary score of the best eligible candidate (lower is better). */
  readonly score: number;
}

/** Optimization is still producing meaningful gains when the last stage improved the score by >= `threshold`. */
export function stillImproving(
  stages: readonly StageBest[],
  threshold = 0.02,
): { meaningful: boolean; last_gain: number } {
  if (stages.length < 2) return { meaningful: true, last_gain: 1 };
  const a = stages[stages.length - 2].score;
  const b = stages[stages.length - 1].score;
  const gain = a === 0 ? 0 : (a - b) / a;
  return { meaningful: gain >= threshold, last_gain: gain };
}

export function cheapestNext(queue: readonly Experiment[]): Experiment | null {
  const open = queue.filter((e) => e.status === 'pending' && e.expected_information > 0);
  if (open.length === 0) return null;
  return [...open].sort(
    (a, b) => costUnits(a.cost) - costUnits(b.cost) || priority(b) - priority(a),
  )[0];
}
