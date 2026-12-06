/**
 * Codex #43642-class catalog race — Scenario B primary (notify during in-flight list).
 * Event order is established by barriers; timeouts only bound the experiment.
 */

import { createAsyncAggregator, driveScenarioB } from '../fixtures/asyncAggregator';
import { openHost, type HostKind } from '../adapters/hosts';
import { IndependentLedger, type RaceObservation } from '../oracle/ledger';
import { BarrierSet, ScheduleRecorder, type RecordedSchedule } from '../schedule';
import {
  runHybridViaMcp,
  runNotifyOnlyViaMcp,
  runPollOnlyViaMcp,
  type PolicyRunResult,
} from '../policies/reconcile';
import {
  catalogRaceVerdict,
  scoreCatalogRaceGates,
  type BenchVerdict,
  type SeedGates,
} from '../gates';
import { codexHostFacingCapability } from '../adapters/codex';

export interface CatalogRaceResult {
  scenario: 'B';
  host: HostKind;
  hostRole: 'experimental-control';
  seed: number;
  schedule: RecordedSchedule;
  observation: RaceObservation;
  hostFinalTools: string[];
  serverTools: string[];
  barrierOutcomes: Record<string, 'signaled' | 'timeout' | 'skipped'>;
  policies: {
    notifyOnly: PolicyRunResult;
    pollOnly: PolicyRunResult;
    hybrid: PolicyRunResult;
  };
  ledger: unknown;
  gates: SeedGates;
  verdict: BenchVerdict;
  hostFacingCatalog: ReturnType<typeof codexHostFacingCapability>;
}

const SETTLE_TIMEOUT_MS = 2_000;

export async function runCatalogRaceB(opts: {
  host: HostKind;
  seed?: number;
  newToolName?: string;
}): Promise<CatalogRaceResult> {
  const seed = opts.seed ?? 92831;
  const newToolName = opts.newToolName ?? 'gamma';
  const ledger = new IndependentLedger();
  const recorder = new ScheduleRecorder(seed, 'catalog-race-B', opts.host);
  const hostBarriers = new BarrierSet();

  const agg = await createAsyncAggregator({
    holdListUntilRelease: true,
    ledger,
    initialTools: [
      { name: 'alpha', description: 'tool A' },
      { name: 'beta', description: 'tool B' },
    ],
  });

  const host = await openHost(opts.host, agg.clientTransport, ledger, hostBarriers);
  const barrierOutcomes: CatalogRaceResult['barrierOutcomes'] = {};

  try {
    recorder.note('start concurrent tools/list (held)');
    const listPromise = host.listTools();

    await driveScenarioB(agg, recorder, {
      name: newToolName,
      description: 'late backend tool',
    });

    const newToolRegisteredAtMs = ledger.nowMs();

    // Bound host-side settle with barriers — do not sleep to invent order.
    barrierOutcomes.notify_received = await hostBarriers.waitOutcome(
      'notify_received',
      SETTLE_TIMEOUT_MS,
    );

    if (host.refreshesOnNotify) {
      barrierOutcomes.refresh_initiated = await hostBarriers.waitOutcome(
        'refresh_initiated',
        SETTLE_TIMEOUT_MS,
      );
      barrierOutcomes.refresh_completed = await hostBarriers.waitOutcome(
        'refresh_completed',
        SETTLE_TIMEOUT_MS,
      );
    } else {
      barrierOutcomes.refresh_initiated = 'skipped';
      barrierOutcomes.refresh_completed = 'skipped';
    }

    const listed = await listPromise;
    recorder.note(`discovery returned: ${listed.join(',')}`);

    // Catalog commit may come from refresh and/or in-flight completion — wait after both.
    barrierOutcomes.catalog_committed = await hostBarriers.waitOutcome(
      'catalog_committed',
      SETTLE_TIMEOUT_MS,
    );

    const snap = host.snapshot();
    const serverTools = agg.toolNames();
    const observation = ledger.assessCatalogRace(newToolName, {
      hostRefreshesOnNotify: host.refreshesOnNotify,
    });

    // Fair policy baseline: discover via separate MCP probe (not injected serverTruth).
    const probe = await agg.openProbe();
    try {
      const notifyReceived = observation.notificationReachedClient === true;
      const nowMs = () => ledger.nowMs();
      const notifyOnly = await runNotifyOnlyViaMcp({
        probe,
        lastList: listed,
        notifyReceived,
        newTool: newToolName,
        newToolRegisteredAtMs,
        nowMs,
      });
      const pollOnly = await runPollOnlyViaMcp({
        probe,
        lastList: listed,
        newTool: newToolName,
        newToolRegisteredAtMs,
        nowMs,
      });
      const hybrid = await runHybridViaMcp({
        probe,
        lastList: listed,
        notifyReceived,
        newTool: newToolName,
        newToolRegisteredAtMs,
        nowMs,
      });

      // Fault probes (dropped notify / failed poll) — recorded under same race budget.
      const hybridDropNotify = await runHybridViaMcp({
        probe,
        lastList: listed,
        notifyReceived,
        newTool: newToolName,
        newToolRegisteredAtMs,
        nowMs,
        faults: { dropNotify: true },
      });
      const pollFail = await runPollOnlyViaMcp({
        probe,
        lastList: listed,
        newTool: newToolName,
        newToolRegisteredAtMs,
        nowMs,
        faults: { failPoll: true },
      });
      ledger.recordProtocol('policy.fault.drop_notify', {
        missedNewTool: hybridDropNotify.metrics.missedNewTool,
      });
      ledger.recordProtocol('policy.fault.fail_poll', {
        missedNewTool: pollFail.metrics.missedNewTool,
        fault: pollFail.metrics.fault,
      });

      const barrierTimeout = Object.values(barrierOutcomes).some((o) => o === 'timeout');
      const hostFacingCatalog = codexHostFacingCapability('experimental-control');
      const hostFacingAvailable = hostFacingCatalog === 'experimental_control';
      const gates = scoreCatalogRaceGates({
        staleOverwriteDetected: observation.staleOverwriteDetected,
        notificationReachedClient: observation.notificationReachedClient,
        hostRequestedUpdatedCatalog: observation.hostRequestedUpdatedCatalog,
        barrierTimeout,
        hostFacingAvailable,
      });
      const expectFail = opts.host === 'broken-overwrite-host';
      const verdict = catalogRaceVerdict({
        hostFacingAvailable,
        staleOverwriteDetected: observation.staleOverwriteDetected,
        expectFail,
      });

      return {
        scenario: 'B',
        host: opts.host,
        hostRole: 'experimental-control',
        seed,
        schedule: recorder.finish(),
        observation,
        hostFinalTools: snap.finalTools,
        serverTools,
        barrierOutcomes,
        policies: { notifyOnly, pollOnly, hybrid },
        ledger: ledger.toJSON(),
        gates,
        verdict,
        hostFacingCatalog,
      };
    } finally {
      await probe.close();
    }
  } finally {
    await host.close();
    await agg.close();
  }
}
