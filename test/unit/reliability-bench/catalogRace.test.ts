import { describe, expect, it } from 'vitest';
import { runCatalogRaceB } from '../../../packages/reliability-bench/src/scenarios/catalogRace';
import { Barrier, BarrierSet } from '../../../packages/reliability-bench/src/schedule';

describe('reliability-bench barriers', () => {
  it('signals waiters', async () => {
    const b = new Barrier('x');
    const p = b.wait(1000);
    b.signal();
    await expect(p).resolves.toBeUndefined();
  });

  it('BarrierSet get/signal', async () => {
    const set = new BarrierSet();
    const p = set.wait('go', 1000);
    set.signal('go');
    await expect(p).resolves.toBeUndefined();
  });
});

describe('catalog race Scenario B', () => {
  it('stale-host misses gamma after notify-during-discovery (Codex #43642 shape)', async () => {
    const result = await runCatalogRaceB({ host: 'stale-host', seed: 92831 });

    expect(result.serverTools).toContain('gamma');
    expect(result.observation.serverRegisteredNewTool).toBe(true);
    expect(result.observation.notificationReachedClient).toBe(true);
    expect(result.observation.hostRequestedUpdatedCatalog).toBe(false);
    expect(result.observation.clientFacingCatalogRefreshed).toBe(false);
    expect(result.observation.suspectedFailure).toBe('host_discovery_invalidation');
    expect(result.observation.classification).toBe('implementation_defect');
    expect(result.hostFinalTools).not.toContain('gamma');
    expect(result.schedule.steps.some((s) => s.op === 'wait' && s.barrier === 'list_started')).toBe(
      true,
    );

    // Policy baselines on same race
    expect(result.policies.notifyOnly.missedNewTool).toBe(true);
    expect(result.policies.pollOnly.missedNewTool).toBe(false);
    expect(result.policies.hybrid.missedNewTool).toBe(false);
  });

  it('refreshing-host eventually includes gamma after list_changed', async () => {
    const result = await runCatalogRaceB({ host: 'refreshing-host', seed: 92831 });

    expect(result.serverTools).toContain('gamma');
    expect(result.observation.notificationReachedClient).toBe(true);
    // SDK listChanged handler should refresh
    expect(result.hostFinalTools).toContain('gamma');
    expect(result.observation.clientFacingCatalogRefreshed).toBe(true);
    expect(result.policies.hybrid.missedNewTool).toBe(false);
  });
});
