/**
 * Production Watchdog Catalog Guard (`epoch_plus_generation` fence).
 *
 * Shared by:
 *   - Watchdog CLI stdio guard wrapper (`mcp-watchdog guard -- <cmd> [args...]`)
 *   - Watchdog VS Code / Cursor host integration (`src/catalogGuardHost.ts`)
 *   - Reliability bench 4-way on/off ablations & mutation tests
 *
 * Only runtime dependency: `@modelcontextprotocol/sdk`.
 * Capability rule (Workstream D2): never silently drop upstream capabilities.
 * Either forward every advertised capability transparently (`transparent`, default)
 * or fail startup explicitly when unsupported capabilities are advertised (`strict_tools_only`).
 */

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import {
  CallToolRequestSchema,
  CompleteRequestSchema,
  GetPromptRequestSchema,
  ListPromptsRequestSchema,
  ListResourcesRequestSchema,
  ListResourceTemplatesRequestSchema,
  ListToolsRequestSchema,
  LoggingMessageNotificationSchema,
  PromptListChangedNotificationSchema,
  ReadResourceRequestSchema,
  ResourceListChangedNotificationSchema,
  ResourceUpdatedNotificationSchema,
  SetLevelRequestSchema,
  SubscribeRequestSchema,
  UnsubscribeRequestSchema,
  type ServerCapabilities,
  type Tool,
} from '@modelcontextprotocol/sdk/types.js';

export type GuardMode = 'on' | 'off';
export type GuardCapabilityPolicy = 'transparent' | 'strict_tools_only';

/**
 * Single-condition mutants used exclusively by B1 mutation tests to verify that
 * removing any guard check causes the corresponding reference invariant to fail.
 */
export type GuardMutant =
  | 'skip_generation_fence'
  | 'skip_epoch_fence'
  | 'allow_partial_or_cancelled'
  | 'drop_stable_tools'
  | 'skip_upstream_close';

export class UnsupportedUpstreamCapabilitiesError extends Error {
  constructor(readonly unsupportedCapabilities: string[]) {
    super(
      `Upstream MCP server advertises capabilities outside strict_tools_only mode: ${unsupportedCapabilities.join(', ')}`,
    );
    this.name = 'UnsupportedUpstreamCapabilitiesError';
  }
}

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

  constructor(
    private readonly client: Client,
    private readonly _testOnlyMutant?: GuardMutant,
  ) {}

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
    const effective =
      this._testOnlyMutant === 'drop_stable_tools' ? incoming.slice(0, 1) : incoming;
    const names = effective.map((t) => t.name).sort();
    if (
      this._testOnlyMutant !== 'allow_partial_or_cancelled' &&
      (opts?.partial || opts?.cancelled)
    ) {
      this.events.push({
        type: 'guard.rejected_partial_or_cancelled',
        epoch: snapshotEpoch,
        generation: snapshotGen,
        tools: names,
        detail: opts?.cancelled ? 'cancelled' : 'partial_traversal',
      });
      return false;
    }
    if (this._testOnlyMutant !== 'skip_epoch_fence' && snapshotEpoch !== this.epoch) {
      this.events.push({
        type: 'guard.rejected_obsolete_epoch',
        epoch: snapshotEpoch,
        generation: snapshotGen,
        tools: names,
        detail: `activeEpoch=${this.epoch}`,
      });
      return false;
    }
    if (
      this._testOnlyMutant !== 'skip_generation_fence' &&
      (snapshotGen < this.committedGeneration || snapshotGen < this.generation)
    ) {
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
    this.tools = [...effective];
    this.events.push({
      type: 'guard.committed',
      epoch: snapshotEpoch,
      generation: snapshotGen,
      tools: names,
    });
    return true;
  }

  /** Single-inflight coalesced refresh with dirty follow-up and epoch/generation fence. */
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
  upstreamCapabilities: ServerCapabilities;
  forwardedCapabilities: string[];
  events: GuardEvent[];
  close: () => Promise<void>;
}

/**
 * Connect a downstream MCP Server to an upstream MCP transport with generation-fenced
 * tools/list protection (`mode: 'on' | 'off'`) and explicit capability fidelity.
 */
export async function createCatalogGuardBridge(args: {
  upstreamTransport: Transport;
  downstreamTransport: Transport;
  mode: GuardMode;
  capabilityPolicy?: GuardCapabilityPolicy;
  maxGuardRefetch?: number;
  serverInfo?: { name: string; version: string };
  onLog?: (msg: string) => void;
  _testOnlyMutant?: GuardMutant;
}): Promise<CatalogGuardBridgeHandle> {
  const {
    upstreamTransport,
    downstreamTransport,
    mode,
    capabilityPolicy = 'transparent',
    onLog,
    _testOnlyMutant,
  } = args;
  const maxRefetch = args.maxGuardRefetch ?? 5;
  const events: GuardEvent[] = [];
  let epoch = 1;
  let generation = 0;
  let upstreamTools: Tool[] = [];
  let closed = false;
  let downstreamServerRef: Server | null = null;

  const upstreamClient = new Client(
    { name: 'mcp-watchdog-guard-upstream', version: '0.5.18' },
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
            if (downstreamServerRef && !closed) {
              void downstreamServerRef.sendToolListChanged().catch(() => {});
            }
          },
        },
      },
    },
  );

  await upstreamClient.connect(upstreamTransport);

  const upstreamCaps = upstreamClient.getServerCapabilities() ?? {};
  const unsupportedForStrict: string[] = [];
  if (upstreamCaps.prompts) unsupportedForStrict.push('prompts');
  if (upstreamCaps.resources) unsupportedForStrict.push('resources');
  if (upstreamCaps.completions) unsupportedForStrict.push('completions');

  if (capabilityPolicy === 'strict_tools_only' && unsupportedForStrict.length > 0) {
    await upstreamClient.close().catch(() => {});
    throw new UnsupportedUpstreamCapabilitiesError(unsupportedForStrict);
  }

  const forwardedCapabilities: string[] = [];
  const downstreamCaps: ServerCapabilities = {};
  if (upstreamCaps.tools || capabilityPolicy === 'strict_tools_only') {
    downstreamCaps.tools = { listChanged: true };
    forwardedCapabilities.push('tools');
  }
  if (capabilityPolicy === 'transparent') {
    if (upstreamCaps.prompts) {
      downstreamCaps.prompts = { ...upstreamCaps.prompts };
      forwardedCapabilities.push('prompts');
    }
    if (upstreamCaps.resources) {
      downstreamCaps.resources = { ...upstreamCaps.resources };
      forwardedCapabilities.push('resources');
    }
    if (upstreamCaps.logging) {
      downstreamCaps.logging = { ...upstreamCaps.logging };
      forwardedCapabilities.push('logging');
    }
    if (upstreamCaps.completions) {
      downstreamCaps.completions = { ...upstreamCaps.completions };
      forwardedCapabilities.push('completions');
    }
    if (upstreamCaps.experimental) {
      downstreamCaps.experimental = { ...upstreamCaps.experimental };
      forwardedCapabilities.push('experimental');
    }
  }

  const downstreamServer = new Server(
    args.serverInfo ?? { name: 'mcp-watchdog-catalog-guard', version: '0.5.18' },
    { capabilities: downstreamCaps },
  );
  downstreamServerRef = downstreamServer;

  if (downstreamCaps.tools) {
    downstreamServer.setRequestHandler(ListToolsRequestSchema, async (req, extra) => {
      if (mode === 'off') {
        const res = await upstreamClient.listTools(req.params, { signal: extra.signal });
        upstreamTools = res.tools ?? [];
        events.push({
          type: 'guard.passthrough',
          epoch,
          generation,
          tools: upstreamTools.map((t) => t.name).sort(),
        });
        return {
          tools: upstreamTools,
          ...(res.nextCursor ? { nextCursor: res.nextCursor } : {}),
        };
      }

      // Guarded pagination preserves exact cursor passthrough without partial truncation.
      if (req.params?.cursor) {
        const page = await upstreamClient.listTools(req.params, { signal: extra.signal });
        return {
          tools: page.tools ?? [],
          ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
        };
      }

      for (let attempt = 0; attempt < maxRefetch; attempt += 1) {
        if (extra.signal.aborted) {
          events.push({
            type: 'guard.rejected_partial_or_cancelled',
            epoch,
            generation,
            tools: [],
            detail: 'aborted_before_list',
          });
          throw new Error('tools/list cancelled');
        }
        const startGen = generation;
        const startEpoch = epoch;
        const res = await upstreamClient.listTools(req.params, { signal: extra.signal });
        const rawIncoming = res.tools ?? [];
        const incoming =
          _testOnlyMutant === 'drop_stable_tools' ? rawIncoming.slice(0, 1) : rawIncoming;

        if (extra.signal.aborted && _testOnlyMutant !== 'allow_partial_or_cancelled') {
          events.push({
            type: 'guard.rejected_partial_or_cancelled',
            epoch: startEpoch,
            generation: startGen,
            tools: incoming.map((t) => t.name).sort(),
            detail: 'aborted_mid_list',
          });
          throw new Error('tools/list cancelled');
        }
        if (startEpoch !== epoch && _testOnlyMutant !== 'skip_epoch_fence') {
          events.push({
            type: 'guard.rejected_obsolete_epoch',
            epoch: startEpoch,
            generation: startGen,
            tools: incoming.map((t) => t.name).sort(),
          });
          continue;
        }
        if (_testOnlyMutant === 'skip_generation_fence' || generation === startGen) {
          upstreamTools = incoming;
          events.push({
            type: 'guard.committed',
            epoch,
            generation: startGen,
            tools: incoming.map((t) => t.name).sort(),
            detail: attempt > 0 ? `refetched=${attempt}` : undefined,
          });
          onLog?.(`guard committed gen=${startGen} tools=${incoming.map((t) => t.name).join(',')}`);
          return {
            tools: incoming,
            ...(res.nextCursor ? { nextCursor: res.nextCursor } : {}),
          };
        }
        events.push({
          type: 'guard.rejected_stale_generation',
          epoch,
          generation: startGen,
          tools: incoming.map((t) => t.name).sort(),
          detail: `newerGeneration=${generation}`,
        });
        onLog?.(
          `guard rejected stale snapshot gen=${startGen} < current=${generation}; re-fetching`,
        );
      }

      const fallback = await upstreamClient.listTools(req.params, { signal: extra.signal });
      upstreamTools = fallback.tools ?? [];
      return {
        tools: upstreamTools,
        ...(fallback.nextCursor ? { nextCursor: fallback.nextCursor } : {}),
      };
    });

    downstreamServer.setRequestHandler(CallToolRequestSchema, async (req, extra) => {
      const result = await upstreamClient.callTool(
        {
          name: req.params.name,
          arguments: req.params.arguments,
        },
        undefined,
        { signal: extra.signal },
      );
      return {
        content: Array.isArray(result.content) ? result.content : [],
        isError: Boolean(result.isError),
        ...(result.structuredContent !== undefined
          ? { structuredContent: result.structuredContent as Record<string, unknown> }
          : {}),
      };
    });
  }

  if (downstreamCaps.prompts) {
    downstreamServer.setRequestHandler(ListPromptsRequestSchema, async (req, extra) =>
      upstreamClient.listPrompts(req.params, { signal: extra.signal }),
    );
    downstreamServer.setRequestHandler(GetPromptRequestSchema, async (req, extra) =>
      upstreamClient.getPrompt(req.params, { signal: extra.signal }),
    );
    upstreamClient.setNotificationHandler(PromptListChangedNotificationSchema, async () => {
      if (!closed) await downstreamServer.sendPromptListChanged().catch(() => {});
    });
  }

  if (downstreamCaps.resources) {
    downstreamServer.setRequestHandler(ListResourcesRequestSchema, async (req, extra) =>
      upstreamClient.listResources(req.params, { signal: extra.signal }),
    );
    downstreamServer.setRequestHandler(ListResourceTemplatesRequestSchema, async (req, extra) =>
      upstreamClient.listResourceTemplates(req.params, { signal: extra.signal }),
    );
    downstreamServer.setRequestHandler(ReadResourceRequestSchema, async (req, extra) =>
      upstreamClient.readResource(req.params, { signal: extra.signal }),
    );
    if (upstreamCaps.resources?.subscribe) {
      downstreamServer.setRequestHandler(SubscribeRequestSchema, async (req, extra) =>
        upstreamClient.subscribeResource(req.params, { signal: extra.signal }),
      );
      downstreamServer.setRequestHandler(UnsubscribeRequestSchema, async (req, extra) =>
        upstreamClient.unsubscribeResource(req.params, { signal: extra.signal }),
      );
      upstreamClient.setNotificationHandler(ResourceUpdatedNotificationSchema, async (notif) => {
        if (!closed) await downstreamServer.sendResourceUpdated(notif.params).catch(() => {});
      });
    }
    upstreamClient.setNotificationHandler(ResourceListChangedNotificationSchema, async () => {
      if (!closed) await downstreamServer.sendResourceListChanged().catch(() => {});
    });
  }

  if (downstreamCaps.logging) {
    downstreamServer.setRequestHandler(SetLevelRequestSchema, async (req, extra) =>
      upstreamClient.setLoggingLevel(req.params.level, { signal: extra.signal }),
    );
    upstreamClient.setNotificationHandler(LoggingMessageNotificationSchema, async (notif) => {
      if (!closed) await downstreamServer.sendLoggingMessage(notif.params).catch(() => {});
    });
  }

  if (downstreamCaps.completions) {
    downstreamServer.setRequestHandler(CompleteRequestSchema, async (req, extra) =>
      upstreamClient.complete(req.params, { signal: extra.signal }),
    );
  }

  await downstreamServer.connect(downstreamTransport);

  return {
    upstreamClient,
    downstreamServer,
    upstreamCapabilities: upstreamCaps,
    forwardedCapabilities,
    events,
    close: async () => {
      if (closed) return;
      closed = true;
      epoch += 1;
      await downstreamServer.close().catch(() => {});
      if (_testOnlyMutant !== 'skip_upstream_close') {
        await upstreamClient.close().catch(() => {});
      }
    },
  };
}
