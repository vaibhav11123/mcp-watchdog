/**
 * Two real MCP Client behaviors under the same fixture:
 * - refreshing-host: autoRefresh on tools/list_changed
 * - stale-host: receives list_changed but does not refresh (Codex #43642 shape)
 *
 * SDK listChanged defaults debounceMs=300; bench uses 0 so notify is observed
 * inside barrier windows (not after artificial sleeps).
 */

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import type { IndependentLedger } from '../oracle/ledger';

export type HostKind = 'refreshing-host' | 'stale-host';

export interface HostSession {
  kind: HostKind;
  client: Client;
  listTools: () => Promise<string[]>;
  snapshot: () => { initialTools: string[]; finalTools: string[]; listRequestCount: number };
  close: () => Promise<void>;
}

export async function openHost(
  kind: HostKind,
  transport: Transport,
  ledger: IndependentLedger,
): Promise<HostSession> {
  let listRequestCount = 0;
  let initialTools: string[] = [];
  let finalTools: string[] = [];

  // Use autoRefresh:false for both so we can mark notify delivered *before* any
  // refresh listTools (SDK only invokes onChanged after fetch when autoRefresh).
  const holder: { client: Client | null } = { client: null };
  const listChanged = {
    tools: {
      autoRefresh: false as const,
      debounceMs: 0,
      onChanged: async () => {
        ledger.recordListChangedDelivered();
        if (kind === 'stale-host') {
          ledger.recordProtocol('host.list_changed_ignored', { host: kind });
          return;
        }
        const c = holder.client;
        if (!c) return;
        try {
          const res = await c.listTools();
          const names = (res.tools ?? []).map((t) => t.name).sort();
          listRequestCount += 1;
          finalTools = names;
          ledger.recordClientListTools(names, true);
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
    client,
    listTools: async () => {
      const initiatedAfterNotify = ledger.hasSeenNotify();
      const res = await client.listTools();
      const names = (res.tools ?? []).map((t) => t.name).sort();
      listRequestCount += 1;
      if (initialTools.length === 0) initialTools = names;
      // Refreshing host: do not clobber post-notify catalog with stale in-flight result.
      if (kind === 'stale-host' || initiatedAfterNotify || !ledger.hasSeenNotify()) {
        finalTools = names;
      }
      ledger.recordClientListTools(names, initiatedAfterNotify);
      return names;
    },
    snapshot: () => ({ initialTools, finalTools, listRequestCount }),
    close: async () => {
      await client.close();
    },
  };
}
