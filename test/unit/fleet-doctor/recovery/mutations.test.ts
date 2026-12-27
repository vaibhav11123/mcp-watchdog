import { describe, expect, it } from 'vitest';
import { simulator } from '../../../../packages/reliability-bench/src/fleetDoctor/recovery';

describe('FD-13 property and mutation tests', () => {
  it('same seed, same schedule and outcome', () => {
    const a = simulator.generateSchedule(4242);
    expect(JSON.stringify(simulator.generateSchedule(4242))).toBe(JSON.stringify(a));
    const r1 = simulator.runSchedule(a, { mode: 'selective' });
    const r2 = simulator.runSchedule(a, { mode: 'selective' });
    expect([...r2.outcomes]).toEqual([...r1.outcomes]);
    expect(r2.stats).toEqual(r1.stats);
  });

  it('input mutations: the engine stays correct; hidden changes are caught by the oracle', () => {
    const outcomes = simulator.runInputMutations(50_000, 150);
    for (const m of outcomes) {
      expect(m.schedules).toBeGreaterThanOrEqual(100);
      if (m.expect === 'safe') expect(m, m.id).toMatchObject({ violating: 0 });
      else expect(m.violating, m.id).toBeGreaterThan(0);
    }
    const tests = new Set(simulator.INPUT_MUTATIONS.map((m) => m.protocol_test));
    expect([...tests].sort()).toEqual([
      'dependencies removed',
      'duplicate and missing notifications',
      'events reordered',
      'frames missing',
      'incorrect versions supplied',
      'pid reuse',
    ]);
  }, 600_000);

  it('every engine mutant is killed', () => {
    for (const m of simulator.runEngineMutants(90_000, 500)) {
      expect(m.killed, `${m.mutant} survived ${m.schedules} schedules`).toBe(true);
    }
  }, 600_000);
});
