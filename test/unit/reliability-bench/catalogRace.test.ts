import { describe, expect, it } from 'vitest';
import { runCatalogRaceB } from '../../../packages/reliability-bench/src/scenarios/catalogRace';
import {
  Barrier,
  BarrierSet,
  ScheduleRecorder,
  replaySchedule,
} from '../../../packages/reliability-bench/src/schedule';
import { IndependentLedger } from '../../../packages/reliability-bench/src/oracle/ledger';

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

  it('waitOutcome times out without inventing success', async () => {
    const b = new Barrier('missing');
    await expect(b.waitOutcome(20)).resolves.toBe('timeout');
  });
});

describe('oracle observes stale overwrite (does not hide it)', () => {
  it('detects newer catalog overwritten by older response', () => {
    const ledger = new IndependentLedger();
    ledger.setServerTools(['alpha', 'beta', 'gamma']);
    ledger.recordListChangedDelivered();
    ledger.recordHostCatalogCommit(['alpha', 'beta', 'gamma'], 'list_changed_refresh');
    ledger.recordHostCatalogCommit(['alpha', 'beta'], 'list_in_flight');

    expect(ledger.detectStaleOverwrite('gamma')).toBe(true);
    const obs = ledger.assessCatalogRace('gamma', { hostRefreshesOnNotify: true });
    expect(obs.staleOverwriteDetected).toBe(true);
    expect(obs.suspectedFailure).toBe('stale_discovery_overwrite');
    expect(obs.observedHasNewTool).toBe(false);
  });

  it('records every list response even when host discards it', () => {
    const ledger = new IndependentLedger();
    ledger.recordClientListTools(['alpha', 'beta', 'gamma'], true);
    ledger.recordClientListTools(['alpha', 'beta'], false);
    ledger.recordHostCatalogCommit(['alpha', 'beta', 'gamma'], 'list_changed_refresh');
    const json = ledger.toJSON() as {
      clientListRequests: number;
      observedHostTools: string[];
      events: unknown[];
    };
    expect(json.clientListRequests).toBe(2);
    expect(json.observedHostTools).toEqual(['alpha', 'beta', 'gamma']);
    expect(json.events.length).toBeGreaterThanOrEqual(3);
  });
});

describe('schedule replay', () => {
  it('replays saved wait/signal steps on a live BarrierSet', async () => {
    const recorder = new ScheduleRecorder(1, 't', 'control');
    recorder.wait('a');
    recorder.signal('b');
    recorder.note('ignored on replay');
    recorder.wait('b');
    const schedule = recorder.finish();

    const barriers = new BarrierSet();
    const run = replaySchedule(schedule, barriers, { stepTimeoutMs: 500 });
    setTimeout(() => {
      barriers.signal('a');
    }, 0);
    const result = await run;
    expect(result.ok).toBe(true);
    expect(result.notesSkipped).toBe(1);
    expect(barriers.get('b').isSignaled()).toBe(true);
  });
});

describe('catalog race Scenario B (experimental controls)', () => {
  it('stale-host misses gamma after notify-during-discovery', async () => {
    const result = await runCatalogRaceB({ host: 'stale-host', seed: 92831 });

    expect(result.hostRole).toBe('experimental-control');
    expect(result.serverTools).toContain('gamma');
    expect(result.observation.serverRegisteredNewTool).toBe(true);
    expect(result.observation.notificationReachedClient).toBe(true);
    expect(result.barrierOutcomes.notify_received).toBe('signaled');
    expect(result.observation.hostRequestedUpdatedCatalog).toBe(false);
    expect(result.observation.clientFacingCatalogRefreshed).toBe(false);
    expect(result.observation.suspectedFailure).toBe('host_discovery_invalidation');
    expect(result.hostFinalTools).not.toContain('gamma');
    expect(result.schedule.steps.some((s) => s.op === 'wait' && s.barrier === 'list_started')).toBe(
      true,
    );

    // Fair MCP policies: notify-triggered re-list finds gamma when notify was delivered.
    // Fragility of notify-only is covered by drop-notify fault (recorded in ledger).
    expect(result.policies.notifyOnly.metrics.missedNewTool).toBe(false);
    expect(result.policies.notifyOnly.metrics.protocolRequests).toBeGreaterThanOrEqual(1);
    expect(result.policies.pollOnly.metrics.missedNewTool).toBe(false);
    expect(result.policies.pollOnly.metrics.protocolRequests).toBeGreaterThanOrEqual(1);
    expect(result.policies.hybrid.decision).toBe('measure');
    const ledgerJson = result.ledger as {
      events: Array<{ type: string; detail: Record<string, unknown> }>;
    };
    const drop = ledgerJson.events.find((e) => e.type === 'policy.fault.drop_notify');
    expect(drop?.detail.missedNewTool).toBe(true);
  });

  it('refreshing-host includes gamma after list_changed without sleep-ordering', async () => {
    const result = await runCatalogRaceB({ host: 'refreshing-host', seed: 92831 });

    expect(result.barrierOutcomes.notify_received).toBe('signaled');
    expect(result.barrierOutcomes.refresh_completed).toBe('signaled');
    expect(result.hostFinalTools).toContain('gamma');
    expect(result.observation.clientFacingCatalogRefreshed).toBe(true);
    expect(result.observation.staleOverwriteDetected).toBe(false);
  });

  it('broken-overwrite-host is detected by the oracle', async () => {
    const result = await runCatalogRaceB({ host: 'broken-overwrite-host', seed: 92831 });

    expect(result.observation.staleOverwriteDetected).toBe(true);
    expect(result.observation.suspectedFailure).toBe('stale_discovery_overwrite');
    expect(result.hostFinalTools).not.toContain('gamma');
  });
});
