/**
 * Watchdog Catalog Guard (`epoch_plus_generation` fence) — both:
 *   1. `GuardedCatalogClient`: client-side serialized generation-fenced reconciler
 *      over `@modelcontextprotocol/sdk` Client (prevents Scenario B, Scenario D,
 *      reconnect zombie commits, and removed-tool resurrection).
 *   2. `createCatalogGuardBridge`: protocol-level stdio/in-memory proxy fence
 *      (when `mode === 'on'`, rejects generation-stale in-flight upstream tools/list
 *      responses and re-lists cleanly before publishing downstream; `mode === 'off'`
 *      passes through unchanged for honest 4-way ablation).
 */

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';

export type GuardMode = 'on' | 'off';

export interface GuardEvent {
  type:
    | 'guard.notify_received'
    | 'guard.rejected_stale_generation'
    | 'guard.rejected_obsolete_epoch'
    | 'guard.rejected_partial_or_cancelled'
    | 'guard.committed'
    | 'guard.passthrough';
  epoch: number;
  generation: number;
  tools: string[];
  detail?: string;
}

export class GuardedCatalogClient {
  private epoch = 1;
  private generation = 0;
  private committedGeneration = 0;
  private tools: Tool[] = [];
  private inflight: Promise<Tool[]> | null = null;
  private dirty = false;
  readonly events: GuardEvent[] = [];

  constructor(private readonly client: Client) {}

  getEpoch(): number {
    return this.epoch;
  }

  getGeneration(): number {
    return this.generation;
  }

  getCommittedTools(): string[] {
    return this.tools.map((t) => t.name).sort();
  }

  bumpEpoch(): number {
    this.epoch += 1;
    this.dirty = false;
    return this.epoch;
  }

  notifyChanged(): void {
    this.generation += 1;
    this.dirty = true;
    this.events.push({
      type: 'guard.notify_received',
      epoch: this.epoch,
      generation: this.generation,
      tools: this.getCommittedTools(),
    });
  }

  /**
   * Commit a catalog snapshot only if `epoch` matches active session epoch,
   * traversal was not cancelled/partial, and `generation >= committedGeneration`
   * with no newer invalidation.
   */
  tryCommit(
    snapshotEpoch: number,
    snapshotGen: number,
    incoming: Tool[],
    opts?: { partial?: boolean; cancelled?: boolean },
  ): boolean {
    const names = incoming.map((t) => t.name).sort();
    if (opts?.partial || opts?.cancelled) {
      this.events.push({
        type: 'guard.rejected_partial_or_cancelled',
        epoch: snapshotEpoch,
        generation: snapshotGen,
        tools: names,
        detail: opts.cancelled ? 'cancelled' : 'partial_traversal',
      });
      return false;
    }
    if (snapshotEpoch !== this.epoch) {
      this.events.push({
        type: 'guard.rejected_obsolete_epoch',
        epoch: snapshotEpoch,
        generation: snapshotGen,
        tools: names,
        detail: `activeEpoch=${this.epoch}`,
      });
      return false;
    }
    if (snapshotGen < this.committedGeneration || snapshotGen < this.generation) {
      this.events.push({
        type: 'guard.rejected_stale_generation',
        epoch: snapshotEpoch,
        generation: snapshotGen,
        tools: names,
        detail: `committedGen=${this.committedGeneration} currentGen=${this.generation}`,
      });
      return false;
    }
    this.committedGeneration = snapshotGen;
    this.tools = [...incoming];
    this.events.push({
      type: 'guard.committed',
      epoch: snapshotEpoch,
      generation: snapshotGen,
      tools: names,
    });
    return true;
  }

  /**
   * Single-inflight coalesced refresh with dirty follow-up and epoch/generation fence.
   */
  async reconcile(maxRounds = 6): Promise<Tool[]> {
    if (this.inflight) {
      this.dirty = true;
      return this.inflight;
    }
    const run = async (): Promise<Tool[]> => {
      for (let round = 0; round < maxRounds; round += 1) {
        this.dirty = false;
        const startEpoch = this.epoch;
        const startGen = this.generation;
        const res = await this.client.listTools();
        const incoming = res.tools ?? [];
        if (this.tryCommit(startEpoch, startGen, incoming) && !this.dirty) {
          return this.tools;
        }
      }
      return this.tools;
    };
    this.inflight = run().finally(() => {
      this.inflight = null;
    });
    return this.inflight;
  }
}

export interface CatalogGuardBridgeHandle {
  upstreamClient: Client;
  downstreamServer: Server;
  events: GuardEvent[];
  close: () => Promise<void>;
}

/**
 * Connect a downstream MCP Server to an upstream MCP transport with optional
 * generation-fenced in-flight re-verification (`mode: 'on' | 'off'`).
 */
export async function createCatalogGuardBridge(args: {
  upstreamTransport: Transport;
  downstreamTransport: Transport;
  mode: GuardMode;
  maxGuardRefetch?: number;
  onLog?: (msg: string) => void;
}): Promise<CatalogGuardBridgeHandle> {
  const { upstreamTransport, downstreamTransport, mode, onLog } = args;
  const maxRefetch = args.maxGuardRefetch ?? 5;
  const events: GuardEvent[] = [];
  let epoch = 1;
  let generation = 0;

  let upstreamTools: Tool[] = [];
  const downstreamServer = new Server(
    { name: 'mcp-watchdog-catalog-guard', version: '0.1.0' },
    { capabilities: { tools: { listChanged: true } } },
  );

  const upstreamClient = new Client(
    { name: 'mcp-watchdog-guard-upstream', version: '0.1.0' },
    {
      capabilities: {},
      listChanged: {
        tools: {
          autoRefresh: false,
          debounceMs: 0,
          onChanged: () => {
            generation += 1;
            const gen = generation;
            events.push({
              type: 'guard.notify_received',
              epoch,
              generation: gen,
              tools: upstreamTools.map((t) => t.name).sort(),
            });
            onLog?.(`guard notify received gen=${gen}`);
            void downstreamServer.sendToolListChanged().catch(() => {});
          },
        },
      },
    },
  );

  await upstreamClient.connect(upstreamTransport);

  downstreamServer.setRequestHandler(ListToolsRequestSchema, async () => {
    if (mode === 'off') {
      const res = await upstreamClient.listTools();
      upstreamTools = res.tools ?? [];
      events.push({
        type: 'guard.passthrough',
        epoch,
        generation,
        tools: upstreamTools.map((t) => t.name).sort(),
      });
      return { tools: upstreamTools };
    }

    for (let attempt = 0; attempt < maxRefetch; attempt += 1) {
      const startGen = generation;
      const res = await upstreamClient.listTools();
      const incoming = res.tools ?? [];
      if (generation === startGen) {
        upstreamTools = incoming;
        events.push({
          type: 'guard.committed',
          epoch,
          generation: startGen,
          tools: incoming.map((t) => t.name).sort(),
          detail: attempt > 0 ? `refetched=${attempt}` : undefined,
        });
        onLog?.(`guard committed gen=${startGen} tools=${incoming.map((t) => t.name).join(',')}`);
        return { tools: incoming };
      }
      events.push({
        type: 'guard.rejected_stale_generation',
        epoch,
        generation: startGen,
        tools: incoming.map((t) => t.name).sort(),
        detail: `newerGeneration=${generation}`,
      });
      onLog?.(`guard rejected stale snapshot gen=${startGen} < current=${generation}; re-fetching`);
    }

    const fallback = await upstreamClient.listTools();
    upstreamTools = fallback.tools ?? [];
    return { tools: upstreamTools };
  });

  downstreamServer.setRequestHandler(CallToolRequestSchema, async (req) => {
    const result = await upstreamClient.callTool({
      name: req.params.name,
      arguments: req.params.arguments,
    });
    return {
      content: Array.isArray(result.content) ? result.content : [],
      isError: Boolean(result.isError),
    };
  });

  await downstreamServer.connect(downstreamTransport);

  return {
    upstreamClient,
    downstreamServer,
    events,
    close: async () => {
      epoch += 1;
      await downstreamServer.close().catch(() => {});
      await upstreamClient.close().catch(() => {});
    },
  };
}
