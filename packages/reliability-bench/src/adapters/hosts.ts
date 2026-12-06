/**
 * Experimental-control hosts on the TypeScript MCP SDK.
 *
 * These are positive/negative controls whose outcomes we programme — useful to
 * validate that the harness and oracle detect known-incorrect behavior.
 * They are not independent third-party client implementations (see MCP-002).
 *
 * - stale-host: receives list_changed, does not refresh
 * - refreshing-host: refreshes on list_changed; does not apply older in-flight results
 * - broken-overwrite-host: refreshes, then applies a later stale response over the newer catalog
 *
 * SDK listChanged defaults debounceMs=300; controls use 0 so notify is observed
 * inside barrier windows. Timeouts bound waits — they do not establish order.
 */

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import type { IndependentLedger } from '../oracle/ledger';
import type { BarrierSet } from '../schedule';

export type HostKind = 'refreshing-host' | 'stale-host' | 'broken-overwrite-host';

export type HostRole = 'experimental-control';

export interface HostSession {
  kind: HostKind;
  role: HostRole;
  refreshesOnNotify: boolean;
  client: Client;
  listTools: () => Promise<string[]>;
  snapshot: () => {
    initialTools: string[];
    finalTools: string[];
    listRequestCount: number;
  };
  close: () => Promise<void>;
}

export async function openHost(
  kind: HostKind,
  transport: Transport,
  ledger: IndependentLedger,
  hostBarriers: BarrierSet,
): Promise<HostSession> {
  let listRequestCount = 0;
  let initialTools: string[] = [];
  let finalTools: string[] = [];
  /** Monotonic generation of catalogs this host has committed from post-notify refresh. */
  let refreshGeneration = 0;
  let inFlightGeneration = 0;

  const refreshesOnNotify = kind !== 'stale-host';
  const appliesStaleOverRefresh = kind === 'broken-overwrite-host';

  const holder: { client: Client | null } = { client: null };
  const listChanged = {
    tools: {
      autoRefresh: false as const,
      debounceMs: 0,
      onChanged: async () => {
        ledger.recordListChangedDelivered();
        hostBarriers.signal('notify_received');
        if (!refreshesOnNotify) {
          ledger.recordProtocol('host.list_changed_ignored', { host: kind });
          return;
        }
        const c = holder.client;
        if (!c) return;
        hostBarriers.signal('refresh_initiated');
        try {
          const res = await c.listTools();
          const names = (res.tools ?? []).map((t) => t.name).sort();
          listRequestCount += 1;
          ledger.recordClientListTools(names, true);
          refreshGeneration += 1;
          finalTools = names;
          ledger.recordHostCatalogCommit(names, 'list_changed_refresh');
          hostBarriers.signal('refresh_completed');
          hostBarriers.signal('catalog_committed');
        } catch (error) {
          ledger.recordProtocol('host.list_changed_refresh_failed', {
            host: kind,
            message: error instanceof Error ? error.message : String(error),
          });
        }
      },
    },
  };

  const client = new Client(
    { name: `reliability-bench-${kind}`, version: '0.1.0' },
    { capabilities: {}, listChanged },
  );
  holder.client = client;

  await client.connect(transport);

  return {
    kind,
    role: 'experimental-control',
    refreshesOnNotify,
    client,
    listTools: async () => {
      const initiatedAfterNotify = ledger.hasSeenNotify();
      const myGen = ++inFlightGeneration;
      const res = await client.listTools();
      const names = (res.tools ?? []).map((t) => t.name).sort();
      listRequestCount += 1;
      if (initialTools.length === 0) initialTools = names;
      ledger.recordClientListTools(names, initiatedAfterNotify);

      // Observed host commit policy (programmed control behavior):
      // - stale-host: always commit list results
      // - refreshing-host: commit in-flight only if no refresh has committed yet
      // - broken-overwrite-host: always commit, including stale over fresher refresh
      const shouldCommit =
        kind === 'stale-host' ||
        appliesStaleOverRefresh ||
        refreshGeneration === 0 ||
        initiatedAfterNotify;

      if (shouldCommit) {
        finalTools = names;
        ledger.recordHostCatalogCommit(
          names,
          initiatedAfterNotify ? 'list_after_notify' : 'list_in_flight',
        );
        hostBarriers.signal('catalog_committed');
        void myGen;
      } else {
        ledger.recordProtocol('host.stale_list_discarded', {
          host: kind,
          tools: names,
          refreshGeneration,
        });
      }
      return names;
    },
    snapshot: () => ({ initialTools, finalTools, listRequestCount }),
    close: async () => {
      await client.close();
    },
  };
}
