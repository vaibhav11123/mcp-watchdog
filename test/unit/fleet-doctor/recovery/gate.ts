import { expect } from 'vitest';
import { simulator } from '../../../../packages/reliability-bench/src/fleetDoctor/recovery';

/** FD-13: 10,000 schedules in four files, so vitest shards can run them in parallel. */
export const GATE_CHUNKS = 4;
export const GATE_CHUNK_SCHEDULES = 2500;
/** Each chunk reaches every edge case in >= 100 / GATE_CHUNKS schedules, so the gate reaches >= 100. */
export const MIN_CASES_PER_CHUNK = Math.ceil(100 / GATE_CHUNKS);
export const GATE_TIMEOUT_MS = 600_000;

export function gateChunk(index: number): simulator.VerificationReport {
  const report = simulator.verifyEngine({
    firstSeed: 1 + index * GATE_CHUNK_SCHEDULES,
    schedules: GATE_CHUNK_SCHEDULES,
    everyInputEvery: 100,
  });
  expect(report.examples).toEqual([]);
  expect(report.violations).toEqual({});
  for (const e of simulator.EDGE_CASES) {
    expect(report.coverage[e], e).toBeGreaterThanOrEqual(MIN_CASES_PER_CHUNK);
  }
  expect(report.order_checks).toBeGreaterThan(0);
  expect(report.duplicate_checks).toBeGreaterThan(0);
  expect(report.work.below_necessary).toBe(0);
  expect(report.work.all.selective).toBeLessThanOrEqual(report.work.all.broad);
  expect(report.work.localized.selective).toBeLessThan(report.work.localized.broad);
  return report;
}
