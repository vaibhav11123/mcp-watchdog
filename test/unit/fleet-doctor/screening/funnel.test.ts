import { describe, expect, it } from 'vitest';
import {
  cheapestNext,
  designCandidates,
  dominates,
  eliminate,
  listSchedule,
  paretoLayers,
  partition,
  priority,
  rank,
  shortlist,
  stillImproving,
  targetRow,
  type CandidateConfig,
  type CandidateResult,
  type Experiment,
} from '../../../../packages/reliability-bench/src/fleetDoctor/screening';

const configs = designCandidates();

function fake(
  config: CandidateConfig,
  latency: number,
  tokens: number,
  work: number,
  violations: Record<string, number> = {},
): CandidateResult {
  const d = (x: number) => ({ mean: x, median: x, p95: x });
  return {
    config,
    schedules: 10,
    episodes: 2,
    correctness: {
      violations,
      correct_rate: Object.keys(violations).length > 0 ? 0.9 : 1,
      incorrect_acceptance: violations['FD-G03'] ?? 0,
      examples: [],
    },
    latency_ms: d(latency),
    recovery_ms: d(latency / 4),
    tokens: d(tokens),
    model_turns: 5,
    calls: 50,
    recovery: { work, necessary: 1, redundant_localized: work, localized_episodes: 1 },
    delegation: { share: 0, mean_children: 1 },
    profile: {
      shares: {
        model_prompt: 0.4,
        model_generation: 0.5,
        tool: 0.05,
        spawn: 0,
        child_imbalance: 0.05,
      },
      phases: { p0: 0.6, p1: 0.2, p2: 0.2 },
      bottleneck: 'model_generation',
    },
  };
}

describe('elimination', () => {
  it('eliminates correctness, integrity and harness failures, and keeps clean candidates', () => {
    expect(eliminate(fake(configs[0], 1, 1, 1)).eliminated).toBe(false);
    expect(eliminate(fake(configs[0], 1, 1, 1, { stale_reuse: 2 })).reasons[0]).toMatch(
      /correctness: stale_reuse x2/,
    );
    expect(eliminate(fake(configs[0], 1, 1, 1, { compression_integrity: 1 })).reasons[0]).toMatch(
      /evidence integrity/,
    );
    expect(eliminate(fake(configs[0], 1, 1, 1, { profile_mismatch: 1 })).eliminated).toBe(true);
    expect(eliminate(fake(configs[0], 1, 1, 1, { surprise: 1 })).reasons[0]).toMatch(/other/);
  });
});

describe('Pareto layers and the shortlist', () => {
  it('dominance needs one strict improvement and no regression', () => {
    expect(dominates([0, 1, 1, 1], [0, 2, 1, 1])).toBe(true);
    expect(dominates([0, 1, 1, 1], [0, 1, 1, 1])).toBe(false);
    expect(dominates([0, 1, 3, 1], [0, 2, 1, 1])).toBe(false);
  });

  it('layers by non-dominated sorting', () => {
    const a = fake(configs[1], 10, 100, 5);
    const b = fake(configs[2], 20, 50, 5);
    const c = fake(configs[3], 30, 200, 9);
    expect(paretoLayers([a, b, c]).map((l) => l.map((r) => r.config.id))).toEqual([
      ['R02', 'R03'],
      ['R04'],
    ]);
  });

  it('keeps the simplest of near-duplicates and returns 3-4 ranked finalists', () => {
    const base = fake(configs[0], 100, 1000, 40);
    const simple = fake(configs[10], 50, 400, 15);
    const twin = fake(configs[15], 50.2, 400, 15);
    const others = [
      fake(configs[4], 60, 380, 20),
      fake(configs[5], 55, 500, 18),
      fake(configs[6], 80, 900, 30),
    ];
    const finalists = shortlist([base, simple, twin, ...others], base, 3, 4);
    const ids = finalists.map((f) => f.id);
    expect(ids).toContain('R11');
    expect(ids).not.toContain('R16');
    expect(finalists.length).toBeGreaterThanOrEqual(3);
    expect(finalists.length).toBeLessThanOrEqual(4);
    expect(finalists.map((f) => f.rank)).toEqual(finalists.map((_, i) => i + 1));
    expect(finalists[0].pareto_layer).toBe(1);
  });
});

describe('cost model scheduling', () => {
  it('list scheduling: longest-first never loses to FIFO on this instance', () => {
    const jobs = [1, 1, 1, 1, 4];
    expect(listSchedule(jobs, 2, 'fifo').makespan).toBe(6);
    expect(listSchedule(jobs, 2, 'lpt').makespan).toBe(4);
    expect(listSchedule(jobs, 1, 'lpt').makespan).toBe(8);
  });

  it('partitions cover every item exactly once', () => {
    for (const order of ['fifo', 'lpt'] as const) {
      const groups = partition([5, 1, 1, 1, 4, 2], 3, order);
      expect(groups.flat().sort()).toEqual([0, 1, 2, 3, 4, 5]);
    }
  });
});

describe('experiment queue', () => {
  const exp = (
    id: string,
    info: number,
    liveRequests: number,
    status: Experiment['status'] = 'pending',
  ): Experiment => ({
    id,
    tier: 4,
    title: id,
    hypothesis: id,
    expected_information: info,
    engineering_value: 0.5,
    cost: { compute_s: 10, live_requests: liveRequests, live_tokens: 0 },
    status,
  });

  it('live quota lowers priority; the cheapest open experiment is reported', () => {
    const cheap = exp('cheap', 0.3, 0);
    const live = exp('live', 0.9, 460);
    expect(priority(cheap)).toBeGreaterThan(priority(live));
    expect(rank([live, cheap])[0].id).toBe('cheap');
    expect(cheapestNext([live, cheap, exp('done', 1, 0, 'done')])!.id).toBe('cheap');
    expect(cheapestNext([exp('blocked', 1, 0, 'blocked')])).toBeNull();
  });

  it('target rows place values in the signed bands', () => {
    const bands = { minimum: 1.25, exceptional: 2, stretch: 3 };
    expect(targetRow('speedup', 1.6, 'x', bands)).toMatchObject({ tier: 'minimum' });
    expect(targetRow('speedup', 1.6, 'x', bands).gap_to_exceptional).toBeCloseTo(0.4);
    expect(targetRow('speedup', 3.1, 'x', bands)).toMatchObject({
      tier: 'stretch',
      gap_to_exceptional: 0,
    });
    expect(targetRow('quality', null, 'pp', bands)).toMatchObject({ tier: 'not measurable' });
  });

  it('flags when the last stage stopped improving', () => {
    expect(
      stillImproving([
        { stage: 'a', best_id: 'x', score: 0.6 },
        { stage: 'b', best_id: 'y', score: 0.5 },
      ]).meaningful,
    ).toBe(true);
    expect(
      stillImproving([
        { stage: 'a', best_id: 'x', score: 0.5 },
        { stage: 'b', best_id: 'x', score: 0.499 },
      ]).meaningful,
    ).toBe(false);
  });
});
