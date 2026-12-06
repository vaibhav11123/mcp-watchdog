/**
 * Codex #43642-class catalog race — Scenario B primary (notify during in-flight list).
 */

import { createAsyncAggregator, driveScenarioB } from '../fixtures/asyncAggregator';
import { openHost, type HostKind } from '../adapters/hosts';
import { IndependentLedger, type RaceObservation } from '../oracle/ledger';
import { ScheduleRecorder, type RecordedSchedule } from '../schedule';
import { pollOnlyReconcile, notifyOnlyView, hybridReconcile } from '../policies/reconcile';

export interface CatalogRaceResult {
  scenario: 'B';
  host: HostKind;
  seed: number;
  schedule: RecordedSchedule;
  observation: RaceObservation;
  hostFinalTools: string[];
  serverTools: string[];
  policies: {
    notifyOnly: { tools: string[]; missedNewTool: boolean };
    pollOnly: { tools: string[]; missedNewTool: boolean };
    hybrid: { tools: string[]; missedNewTool: boolean };
  };
  ledger: unknown;
}

export async function runCatalogRaceB(opts: {
  host: HostKind;
  seed?: number;
  newToolName?: string;
}): Promise<CatalogRaceResult> {
  const seed = opts.seed ?? 92831;
  const newToolName = opts.newToolName ?? 'gamma';
  const ledger = new IndependentLedger();
  const recorder = new ScheduleRecorder(seed, 'catalog-race-B', opts.host);

  const agg = await createAsyncAggregator({
    holdListUntilRelease: true,
    ledger,
    initialTools: [
      { name: 'alpha', description: 'tool A' },
      { name: 'beta', description: 'tool B' },
    ],
  });

  const host = await openHost(opts.host, agg.clientTransport, ledger);

  try {
    recorder.note('start concurrent tools/list (held)');
    const listPromise = host.listTools();

    await driveScenarioB(agg, recorder, {
      name: newToolName,
      description: 'late backend tool',
    });

    const listed = await listPromise;
    recorder.note(`discovery returned: ${listed.join(',')}`);

    // Give refreshing-host handler a tick to process list_changed + refresh
    await new Promise((r) => setTimeout(r, 50));

    const snap = host.snapshot();
    const serverTools = agg.toolNames();
    const observation = ledger.assessCatalogRace(newToolName);

    // Policy baselines against server truth after race (Watchdog-side candidates)
    const serverTruth = serverTools;
    const notifyOnly = notifyOnlyView({
      lastList: listed,
      notifyReceived: observation.notificationReachedClient === true,
      // notify-only without a post-notify re-list keeps stale catalog A
      refreshedList: observation.hostRequestedUpdatedCatalog === true ? snap.finalTools : listed,
    });
    const pollOnly = pollOnlyReconcile({ previous: listed, current: serverTruth });
    const hybrid = hybridReconcile({
      previous: listed,
      notifyReceived: observation.notificationReachedClient === true,
      polled: serverTruth,
    });

    return {
      scenario: 'B',
      host: opts.host,
      seed,
      schedule: recorder.finish(),
      observation,
      hostFinalTools: snap.finalTools,
      serverTools,
      policies: {
        notifyOnly: {
          tools: notifyOnly,
          missedNewTool: !notifyOnly.includes(newToolName),
        },
        pollOnly: {
          tools: pollOnly,
          missedNewTool: !pollOnly.includes(newToolName),
        },
        hybrid: {
          tools: hybrid,
          missedNewTool: !hybrid.includes(newToolName),
        },
      },
      ledger: ledger.toJSON(),
    };
  } finally {
    await host.close();
    await agg.close();
  }
}
