import { describe, expect, it } from 'vitest';
import { simulator } from '../../../../packages/reliability-bench/src/fleetDoctor/recovery';

const { SCALE_ARMS, generateSchedule, runSchedule, runTimed } = simulator;

const fakeClocks = (): simulator.Clocks => {
  let t = 0n;
  let c = 0;
  return {
    wallNs: () => (t += 1000n),
    cpuUs: () => (c += 1),
  };
};

describe('fleet-size ablation options', () => {
  it('sizes the fleet and keeps the default draws when no size is given', () => {
    const s = generateSchedule(11, { connections: 24 });
    expect(s.connections).toHaveLength(24);
    expect(new Set(s.connections.map((c) => c.id)).size).toBe(24);
    const plain = generateSchedule(11);
    expect(plain.connections.length).toBeGreaterThanOrEqual(2);
    expect(plain.connections.length).toBeLessThanOrEqual(6);
  });

  it('spreads proportional faults over distinct connections', () => {
    for (let seed = 1; seed <= 20; seed += 1) {
      const s = generateSchedule(seed, { connections: 12, faults: 3, spreadFaults: true });
      expect(s.mutations).toHaveLength(3);
      expect(new Set(s.mutations.map((m) => m.connection_id)).size).toBe(3);
    }
    expect(() => generateSchedule(1, { connections: 4, faults: 5, spreadFaults: true })).toThrow();
  });

  it('stays correct on a larger fleet', () => {
    for (let seed = 100; seed < 104; seed += 1) {
      const s = generateSchedule(seed, { connections: 12 });
      expect(runSchedule(s, { mode: 'selective' }).violations).toEqual([]);
      expect(runSchedule(s, { mode: 'broad' }).violations).toEqual([]);
    }
  });

  it('reaches the same outcome in every arm, with full recomputation doing more view work', () => {
    for (let seed = 200; seed < 206; seed += 1) {
      const s = generateSchedule(seed, { connections: 8 });
      const runs = SCALE_ARMS.map((arm) => runTimed(s, arm, fakeClocks()).run);
      expect(new Set(runs.map((r) => r.outcome)).size).toBe(1);
      const [incSel, incBroad, fullSel, fullBroad] = runs;
      expect(fullSel.revalidations).toBe(incSel.revalidations);
      expect(fullBroad.revalidations).toBe(incBroad.revalidations);
      expect(incBroad.revalidations).toBeGreaterThanOrEqual(incSel.revalidations);
      expect(fullSel.observations_recomputed).toBeGreaterThan(incSel.observations_recomputed);
      expect(incSel.ingest.wall_ns).toBeGreaterThan(0);
      expect(incSel.recovery.cpu_us).toBeGreaterThanOrEqual(0);
    }
  });
});
