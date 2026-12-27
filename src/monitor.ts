import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';
import {
  computeToolsFingerprint,
  diffTools,
  toolsSnapshotHash,
  type ProbeEvidenceBundle,
  type ToolDefinition,
  evidenceFailure,
  evidenceNotTested,
  evidenceSuccess,
} from '../packages/probe-core/src/index';
import {
  buildCatalogSnapshot,
  type CatalogSnapshot,
  type ListingOutcome,
  type RawCatalogObservation,
} from '../packages/core/src/catalog';
import { classifyProbeError } from './authError';
import type { McpServerConfig } from './config-core';
import { jittered, type MonitorOptions } from './options';
import { probeHttpEndpoint } from './passiveHttp';
import { redactLogTail, redactSecrets } from './secretRedact';

export type ServerState = 'connecting' | 'healthy' | 'degraded' | 'failed' | 'disconnected';

export interface ServerStatus {
  name: string;
  state: ServerState;
  lastPingMs?: number;
  lastError?: string;
  /**
   * Last classified/raw probe error before max-retries overwrite.
   * Used by Fix triage when lastError is only "Max retries exceeded".
   */
  lastProbeError?: string;
  /** Last few probe log lines on failure (secret-safe; never env/header values). */
  failureContext?: string;
  /** True when this failure was acknowledged (presentation only — set by UI layer). */
  accepted?: boolean;
  /** SecretStorage credential present; editor mcp.json may still lack the key. */
  watchdogOnlyCred?: boolean;
  /** Present when checkEmptyTools / detectToolDrift ran after a successful ping. */
  toolCount?: number;
  /** True when tool-name fingerprint changed vs the previous successful listTools. */
  toolDrift?: boolean;
  /** Human note for tool drift toast (not an error — keep out of lastError). */
  toolDriftNote?: string;
  /** True when schema hash changed; severity from diffTools (breaking vs info). */
  schemaDrift?: boolean;
  /** Highest schema change severity when schemaDrift is set. */
  schemaDriftSeverity?: 'breaking' | 'info' | 'patch';
  retryCount: number;
  lastConnectedAt?: Date;
  lastFailedAt?: Date;
  disabled?: boolean;
  probeMode?: MonitorOptions['probeMode'];
  /** Last Fix verifyRecovery outcome (Phase 3); presentation only. */
  verifiedOutcome?: 'resolved' | 'unresolved' | 'unknown' | 'worsened';
  flapping?: boolean;
  /** Probe generation — stale completions must not overwrite newer state. */
  probeGeneration?: number;
  /** Optional opt-in Catalog Guard status (presentation only). */
  guardMode?: 'off' | 'config_wrapped' | 'provider' | 'unsupported_transport';
  guardNote?: string;
  /** Typed evidence for observationFromStatus (never invent success without these). */
  evidence?: ProbeEvidenceBundle;
  /** What the server declared in the last probe; set only with `options.captureCatalog`. */
  catalog?: CatalogSnapshot;
}

export interface MonitorClock {
  setTimeout: typeof setTimeout;
  clearTimeout: typeof clearTimeout;
  now: () => number;
}

export interface MonitorClient {
  connect(transport: unknown): Promise<void>;
  ping(opts: { timeout: number }): Promise<unknown>;
  listTools?: (params?: { cursor?: string }) => Promise<{ tools: unknown[]; nextCursor?: string }>;
  callTool?: (args: {
    name: string;
    arguments?: Record<string, unknown>;
  }) => Promise<{ isError?: boolean; content?: unknown }>;
  /** Used only with `captureCatalog`. */
  listResources?: (params?: {
    cursor?: string;
  }) => Promise<{ resources: unknown[]; nextCursor?: string }>;
  listPrompts?: (params?: {
    cursor?: string;
  }) => Promise<{ prompts: unknown[]; nextCursor?: string }>;
  getServerVersion?: () => unknown;
  getServerCapabilities?: () => Record<string, unknown> | undefined;
  close(): Promise<void>;
}

/** Bounds one catalog capture: list requests beyond this many pages are reported as truncated. */
export const CATALOG_MAX_PAGES = 20;

async function collectPages(
  fetchPage: (cursor?: string) => Promise<Record<string, unknown>>,
  key: string,
): Promise<{ items: unknown[]; truncated: boolean }> {
  const items: unknown[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < CATALOG_MAX_PAGES; page++) {
    const result = await fetchPage(cursor);
    const batch = result[key];
    if (Array.isArray(batch)) items.push(...batch);
    const next = result.nextCursor;
    if (typeof next !== 'string' || next === '' || next === cursor) {
      return { items, truncated: false };
    }
    cursor = next;
  }
  return { items, truncated: true };
}

/**
 * The SDK client hands the negotiated protocol version to transports that define
 * `setProtocolVersion` (HTTP ones do; stdio does not). Defining or wrapping it records
 * the version for every transport without changing what the transport sends.
 */
function tapProtocolVersion(transport: unknown, onVersion: (version: string) => void): void {
  if (!transport || typeof transport !== 'object') return;
  const t = transport as { setProtocolVersion?: (version: string) => void };
  const original = typeof t.setProtocolVersion === 'function' ? t.setProtocolVersion : undefined;
  t.setProtocolVersion = (version: string) => {
    onVersion(version);
    original?.call(transport, version);
  };
}

export type MonitorClientFactory = (
  config: McpServerConfig,
  options: MonitorOptions,
) => { client: MonitorClient; transport: unknown };

const defaultClock: MonitorClock = {
  setTimeout,
  clearTimeout,
  now: () => Date.now(),
};

export { computeToolsFingerprint };

function defaultClientFactory(
  config: McpServerConfig,
  options: MonitorOptions,
): {
  client: MonitorClient;
  transport: StdioClientTransport | StreamableHTTPClientTransport | SSEClientTransport;
} {
  const client = new Client({ name: 'mcp-watchdog', version: '1.0.0' }, { capabilities: {} });
  let transport: StdioClientTransport | StreamableHTTPClientTransport | SSEClientTransport;
  if (config.type === 'stdio') {
    // Pipe stderr so Windows cmd "is not recognized" (and other early spawn noise)
    // is capturable before/during connect — SDK default is inherit (lost to console).
    transport = new StdioClientTransport({
      command: config.command,
      args: config.args ?? [],
      env: config.env,
      cwd: config.cwd,
      stderr: 'pipe',
    });
  } else {
    const requestInit: RequestInit | undefined =
      config.headers && Object.keys(config.headers).length > 0
        ? { headers: config.headers }
        : undefined;
    if (config.type === 'sse') {
      transport = new SSEClientTransport(new URL(config.url), {
        ...(requestInit ? { requestInit } : {}),
      });
    } else {
      transport = new StreamableHTTPClientTransport(new URL(config.url), {
        ...(requestInit ? { requestInit } : {}),
        reconnectionOptions: {
          initialReconnectionDelay: options.initialBackoffMs,
          maxReconnectionDelay: options.maxBackoffMs,
          reconnectionDelayGrowFactor: options.backoffMultiplier,
          maxRetries: options.maxRetries,
        },
      });
    }
  }
  return { client: client as unknown as MonitorClient, transport };
}

function attachStderrCapture(transport: unknown, onLine: (line: string) => void): void {
  const t = transport as { stderr?: NodeJS.ReadableStream | null };
  const stream = t.stderr;
  if (!stream || typeof stream.on !== 'function') return;
  stream.on('data', (chunk: Buffer | string) => {
    const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    for (const line of text.split(/\r?\n/)) {
      if (line.trim()) onLine(line);
    }
  });
}

/** Windows/cmd + Unix phrases that mean the stdio binary was missing. */
const MISSING_BINARY_RE =
  /ENOENT|command not found|spawn .+ ENOENT|cannot find the (path|file) specified|is not recognized as (an internal or external command|a command)/i;

/**
 * When connect fails with Connection closed (Windows cmd wrapper) but stderr/log
 * already captured a missing-binary phrase — or err.code is ENOENT — prefer that
 * for lastProbeError so classify → spawn.enoent (not spawn.closed).
 */
export function enrichSpawnProbeError(
  message: string,
  err: unknown,
  recentLog: readonly string[],
): string {
  if (MISSING_BINARY_RE.test(message)) return message;
  const code =
    err && typeof err === 'object' && 'code' in err
      ? String((err as { code?: unknown }).code ?? '')
      : '';
  if (code === 'ENOENT') {
    const path =
      err && typeof err === 'object' && 'path' in err
        ? String((err as { path?: unknown }).path ?? '')
        : '';
    return path ? `spawn ${path} ENOENT` : 'spawn ENOENT';
  }
  for (let i = recentLog.length - 1; i >= 0; i--) {
    const line = recentLog[i]!;
    if (MISSING_BINARY_RE.test(line)) {
      const stripped = line.replace(/^\[.*?\]\s*stderr:\s*/i, '').trim();
      return stripped || line;
    }
  }
  return message;
}

export class ServerMonitor {
  private client: MonitorClient | null = null;
  private pingTimer: ReturnType<typeof setTimeout> | null = null;
  private status: ServerStatus;
  private retryCount = 0;
  private closing = false;
  /** Bumps on stop / new cycle — stale async completions must ignore lower gens. */
  private probeGeneration = 0;
  private readonly recentLog: string[] = [];
  private lastToolFingerprint: string | undefined;
  private lastToolCount: number | undefined;
  private lastSchemaHash: string | undefined;
  private lastToolsSnapshot: ToolDefinition[] | undefined;
  private negotiatedProtocolVersion: string | undefined;

  constructor(
    private readonly name: string,
    private readonly config: McpServerConfig,
    readonly options: MonitorOptions,
    private readonly onStatusChange: (status: ServerStatus) => void,
    private readonly log: (msg: string) => void,
    private readonly clock: MonitorClock = defaultClock,
    private readonly clientFactory: MonitorClientFactory = defaultClientFactory,
  ) {
    this.status = {
      name,
      state: 'disconnected',
      retryCount: 0,
      probeMode: options.probeMode,
    };
  }

  async start(): Promise<void> {
    this.closing = false;
    if (this.options.probeMode === 'interval') {
      await this.runProbeCycle();
    } else {
      await this.connect();
    }
  }

  async stop(): Promise<void> {
    this.closing = true;
    this.probeGeneration += 1;
    this.clearPingTimer();
    await this.client?.close().catch(() => {});
    this.client = null;
    this.setStatus('disconnected', {
      probeGeneration: this.probeGeneration,
      evidence: { generation: this.probeGeneration },
    });
  }

  async forceReconnect(): Promise<void> {
    this.retryCount = 0;
    await this.stop();
    this.closing = false;
    if (this.options.probeMode === 'interval') {
      await this.runProbeCycle();
    } else {
      await this.connect();
    }
  }

  getStatus(): ServerStatus {
    return { ...this.status };
  }

  getRecentLog(): string[] {
    return [...this.recentLog];
  }

  private delayMs(ms: number): number {
    return jittered(ms, this.options.jitterRand ?? Math.random);
  }

  private recordLog(msg: string): void {
    const safe = redactSecrets(msg);
    this.recentLog.push(safe);
    if (this.recentLog.length > 40) {
      this.recentLog.shift();
    }
    this.log(safe);
  }

  /** After sleep/wake: probe/ping soon if connected, otherwise try a fresh cycle. */
  wakeUp(): void {
    if (this.closing) return;
    this.clearPingTimer();
    this.pingTimer = this.clock.setTimeout(() => {
      if (this.options.probeMode === 'interval') {
        this.retryCount = 0;
        void this.runProbeCycle();
      } else if (this.client) {
        void this.doPing();
      } else {
        this.retryCount = 0;
        void this.connect();
      }
    }, 500);
  }

  private failureContextFromLog(): string {
    return redactLogTail(this.recentLog, 40, 8192);
  }

  /** Opt-in credential check after a successful ping/listTools. */
  private async maybeAuthProbe(client: MonitorClient): Promise<string | undefined> {
    const probe = this.options.authProbe;
    if (!probe?.tool || !client.callTool) return undefined;
    try {
      const result = await client.callTool({
        name: probe.tool,
        arguments: probe.arguments ?? {},
      });
      if (result.isError) {
        return 'Auth probe failed';
      }
      return undefined;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.recordLog(`[${this.name}] authProbe failed: ${msg}`);
      return 'Auth probe failed';
    }
  }

  private wantsListTools(): boolean {
    return !!(this.options.checkEmptyTools || this.options.detectToolDrift);
  }

  private catalogPatch(catalog: CatalogSnapshot | undefined): Partial<ServerStatus> {
    return this.options.captureCatalog ? { catalog } : {};
  }

  private beginAttempt(transport: unknown): void {
    this.negotiatedProtocolVersion = undefined;
    if (this.options.captureCatalog) {
      tapProtocolVersion(transport, (v) => {
        this.negotiatedProtocolVersion = v;
      });
    }
  }

  private async countListing(
    capabilities: Record<string, unknown> | undefined,
    capability: 'resources' | 'prompts',
    list: ((params?: { cursor?: string }) => Promise<Record<string, unknown>>) | undefined,
  ): Promise<ListingOutcome> {
    if (!capabilities?.[capability]) return { status: 'not_advertised' };
    if (!list) return { status: 'failed', error: `${capability}/list is not available` };
    try {
      const { items, truncated } = await collectPages(
        (cursor) => list(cursor ? { cursor } : undefined),
        capability,
      );
      return { status: 'listed', count: items.length, truncated };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.recordLog(`[${this.name}] ${capability}/list failed: ${msg}`);
      return { status: 'failed', error: redactSecrets(msg).slice(0, 200) };
    }
  }

  private async buildCatalog(
    client: MonitorClient,
    tools: RawCatalogObservation['tools'],
  ): Promise<CatalogSnapshot> {
    const capabilities = client.getServerCapabilities?.();
    const resources = await this.countListing(
      capabilities,
      'resources',
      client.listResources?.bind(client),
    );
    const prompts = await this.countListing(
      capabilities,
      'prompts',
      client.listPrompts?.bind(client),
    );
    return buildCatalogSnapshot(
      {
        transport: this.config.type,
        observedAtMs: this.clock.now(),
        serverInfo: client.getServerVersion?.(),
        protocolVersion: this.negotiatedProtocolVersion,
        capabilities,
        tools,
        resources,
        prompts,
      },
      { includeSchemas: this.options.captureCatalog === 'schemas' },
    );
  }

  /** With captureCatalog: every tools/list page, unless the server declared no tools at all. */
  private async listToolsForCatalog(
    client: MonitorClient,
  ): Promise<{ tools: unknown[]; truncated: boolean } | 'not_advertised'> {
    const capabilities = client.getServerCapabilities?.();
    if (capabilities && !capabilities.tools && !this.wantsListTools()) return 'not_advertised';
    const listTools = client.listTools!.bind(client);
    const { items, truncated } = await collectPages(
      (cursor) => listTools(cursor ? { cursor } : undefined),
      'tools',
    );
    return { tools: items, truncated };
  }

  private async maybeListTools(client: MonitorClient): Promise<{
    toolCount?: number;
    toolDrift?: boolean;
    driftNote?: string;
    schemaDrift?: boolean;
    schemaDriftSeverity?: 'breaking' | 'info' | 'patch';
    listToolsFailed?: boolean;
    listToolsError?: string;
    listToolsSkipped?: boolean;
    catalog?: CatalogSnapshot;
  }> {
    const capture = !!this.options.captureCatalog && !!client.listTools;
    if ((!this.wantsListTools() && !capture) || !client.listTools) {
      return { listToolsSkipped: true };
    }
    try {
      let tools: unknown[];
      let catalog: CatalogSnapshot | undefined;
      if (capture) {
        const listed = await this.listToolsForCatalog(client);
        if (listed === 'not_advertised') {
          this.recordLog(`[${this.name}] tools/list skipped: server declares no tools capability`);
          return {
            listToolsSkipped: true,
            catalog: await this.buildCatalog(client, { status: 'not_advertised' }),
          };
        }
        tools = listed.tools;
        catalog = await this.buildCatalog(client, {
          status: 'listed',
          items: listed.tools,
          truncated: listed.truncated,
        });
      } else {
        const result = await client.listTools();
        tools = Array.isArray(result.tools) ? result.tools : [];
      }
      const { fingerprint, count } = computeToolsFingerprint(tools);
      this.recordLog(`[${this.name}] tools/list → ${count} tool(s)`);

      let toolDrift = false;
      let driftNote: string | undefined;
      if (this.lastToolFingerprint !== undefined && this.lastToolFingerprint !== fingerprint) {
        toolDrift = true;
        const prev = this.lastToolCount ?? 0;
        driftNote = `Tools changed (${prev} → ${count})`;
        this.recordLog(`[${this.name}] ${driftNote}`);
      }
      this.lastToolFingerprint = fingerprint;
      this.lastToolCount = count;

      const asDefs = tools as ToolDefinition[];
      const hash = toolsSnapshotHash(asDefs);
      let schemaDrift = false;
      let schemaDriftSeverity: 'breaking' | 'info' | 'patch' | undefined;
      if (this.lastSchemaHash !== undefined && this.lastSchemaHash !== hash) {
        schemaDrift = true;
        const diff = diffTools(this.lastToolsSnapshot ?? [], asDefs);
        if (diff.breaking.length) schemaDriftSeverity = 'breaking';
        else if (diff.info.length) schemaDriftSeverity = 'info';
        else schemaDriftSeverity = 'patch';
        this.recordLog(`[${this.name}] schema drift (${schemaDriftSeverity})`);
      }
      this.lastSchemaHash = hash;
      this.lastToolsSnapshot = asDefs;

      return {
        toolCount: count,
        toolDrift,
        driftNote,
        schemaDrift,
        schemaDriftSeverity,
        ...(catalog ? { catalog } : {}),
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.recordLog(`[${this.name}] tools/list failed: ${msg}`);
      const catalog = capture
        ? await this.buildCatalog(client, {
            status: 'failed',
            error: redactSecrets(msg).slice(0, 200),
          }).catch(() => undefined)
        : undefined;
      return { listToolsFailed: true, listToolsError: msg, ...(catalog ? { catalog } : {}) };
    }
  }

  private async runPassiveHttpProbe(): Promise<boolean> {
    if (!this.options.passiveHttpProbe || this.config.type !== 'http') return false;
    const result = await probeHttpEndpoint(
      this.config.url,
      this.options.passiveHttpFetch,
      this.config.headers,
    );
    if (result.reachable) {
      this.recordLog(
        `[${this.name}] Passive HTTP OK${result.status !== undefined ? ` (HTTP ${result.status})` : ''}`,
      );
      return true;
    }
    this.recordLog(
      `[${this.name}] Passive HTTP unreachable${result.error ? `: ${result.error}` : result.status !== undefined ? ` (HTTP ${result.status})` : ''}`,
    );
    return false;
  }

  private async runProbeCycle(): Promise<void> {
    if (this.closing) return;
    const generation = ++this.probeGeneration;
    this.recordLog(`[${this.name}] Probing (interval)...`);
    this.setStatus('connecting', { probeGeneration: generation, evidence: { generation } });

    const endpointReachable = await this.runPassiveHttpProbe();

    let probeClient: MonitorClient | null = null;
    try {
      const { client, transport } = this.clientFactory(this.config, this.options);
      probeClient = client;
      // Attach before connect: SDK PassThrough exists immediately when stderr:'pipe',
      // so Windows cmd missing-binary lines are not lost to the Connection closed race.
      attachStderrCapture(transport, (line) => this.recordLog(`[${this.name}] stderr: ${line}`));
      this.beginAttempt(transport);
      await client.connect(transport);
      if (this.closing || generation !== this.probeGeneration) {
        await client.close().catch(() => {});
        return;
      }
      const start = this.clock.now();
      await client.ping({ timeout: this.options.pingTimeoutMs });
      const elapsed = this.clock.now() - start;
      if (this.closing || generation !== this.probeGeneration) {
        await client.close().catch(() => {});
        return;
      }
      const listed = await this.maybeListTools(client);
      this.retryCount = 0;
      this.recordLog(`[${this.name}] Probe OK (${elapsed}ms)`);
      const authFail = await this.maybeAuthProbe(client);
      await client.close().catch(() => {});
      probeClient = null;
      this.client = null;
      if (this.closing || generation !== this.probeGeneration) return;

      const evidence: ProbeEvidenceBundle = {
        generation,
        connect: evidenceSuccess('connect', generation, 'ok', this.clock.now()),
        ping: evidenceSuccess('ping', generation, 'ok', this.clock.now()),
        listTools: listed.listToolsSkipped
          ? evidenceNotTested('listTools', generation, this.clock.now())
          : listed.listToolsFailed
            ? evidenceFailure('listTools', generation, listed.listToolsError, this.clock.now())
            : evidenceSuccess(
                'listTools',
                generation,
                { toolCount: listed.toolCount ?? 0 },
                this.clock.now(),
              ),
        authProbe: authFail
          ? evidenceFailure('authProbe', generation, authFail, this.clock.now())
          : this.options.authProbe?.tool
            ? evidenceSuccess('authProbe', generation, 'ok', this.clock.now())
            : evidenceNotTested('authProbe', generation, this.clock.now()),
      };

      if (authFail || listed.listToolsFailed) {
        const lastError = authFail ?? listed.listToolsError ?? 'tools/list failed';
        this.setStatus('degraded', {
          lastPingMs: elapsed,
          lastError,
          lastProbeError: lastError,
          lastFailedAt: new Date(this.clock.now()),
          failureContext: this.failureContextFromLog(),
          toolCount: listed.toolCount,
          toolDrift: false,
          probeGeneration: generation,
          evidence,
          ...this.catalogPatch(listed.catalog),
        });
        this.scheduleRetry();
        return;
      }
      // Do not put drift notes in lastError — UI treats lastError as a failure string.
      this.setStatus('healthy', {
        lastPingMs: elapsed,
        lastConnectedAt: new Date(this.clock.now()),
        lastError: undefined,
        lastProbeError: undefined,
        failureContext: undefined,
        toolCount: listed.toolCount,
        toolDrift: listed.toolDrift === true,
        toolDriftNote: listed.driftNote,
        schemaDrift: listed.schemaDrift === true,
        schemaDriftSeverity: listed.schemaDriftSeverity,
        probeGeneration: generation,
        evidence,
        ...this.catalogPatch(listed.catalog),
      });
      this.scheduleIntervalProbe();
    } catch (err) {
      if (probeClient) {
        await probeClient.close().catch(() => {});
      }
      this.client = null;
      if (this.closing || generation !== this.probeGeneration) return;
      const msg = err instanceof Error ? err.message : String(err);
      const enriched = enrichSpawnProbeError(msg, err, this.recentLog);
      const classified = classifyProbeError(enriched);
      const lastError = endpointReachable
        ? `MCP session failed but endpoint reachable: ${classified}`
        : classified;
      this.recordLog(`[${this.name}] Probe failed: ${msg}`);
      this.setStatus('degraded', {
        lastError,
        lastProbeError: lastError,
        lastFailedAt: new Date(this.clock.now()),
        failureContext: this.failureContextFromLog(),
        toolDrift: false,
        probeGeneration: generation,
        evidence: {
          generation,
          ping: evidenceFailure('ping', generation, classified, this.clock.now()),
        },
        ...this.catalogPatch(undefined),
      });
      this.scheduleRetry();
    }
  }

  private scheduleIntervalProbe(): void {
    this.clearPingTimer();
    if (this.closing) return;
    this.pingTimer = this.clock.setTimeout(() => {
      void this.runProbeCycle();
    }, this.delayMs(this.options.pingIntervalMs));
  }

  private async connect(): Promise<void> {
    const generation = ++this.probeGeneration;
    this.recordLog(`[${this.name}] Connecting...`);
    this.setStatus('connecting', { probeGeneration: generation, evidence: { generation } });

    try {
      const { client, transport } = this.clientFactory(this.config, this.options);
      attachStderrCapture(transport, (line) => this.recordLog(`[${this.name}] stderr: ${line}`));
      this.beginAttempt(transport);
      await client.connect(transport);
      if (this.closing || generation !== this.probeGeneration) {
        await client.close().catch(() => {});
        return;
      }

      this.client = client;
      this.retryCount = 0;
      this.recordLog(`[${this.name}] Connected — awaiting ping evidence before healthy`);
      // Connect alone is not healthy (Evidence invariant). Stay connecting until ping succeeds.
      this.setStatus('connecting', {
        lastConnectedAt: new Date(this.clock.now()),
        lastError: undefined,
        lastProbeError: undefined,
        toolDrift: false,
        probeGeneration: generation,
        evidence: {
          generation,
          connect: evidenceSuccess('connect', generation, 'ok', this.clock.now()),
          ping: evidenceNotTested('ping', generation, this.clock.now()),
        },
      });
      this.schedulePing();
    } catch (err) {
      if (this.closing || generation !== this.probeGeneration) return;
      const msg = err instanceof Error ? err.message : String(err);
      const enriched = enrichSpawnProbeError(msg, err, this.recentLog);
      const lastError = classifyProbeError(enriched);
      this.recordLog(`[${this.name}] Connection failed: ${msg}`);
      this.setStatus('failed', {
        lastError,
        lastProbeError: lastError,
        lastFailedAt: new Date(this.clock.now()),
        failureContext: this.failureContextFromLog(),
        toolDrift: false,
        probeGeneration: generation,
        evidence: {
          generation,
          connect: evidenceFailure('connect', generation, lastError, this.clock.now()),
        },
        ...this.catalogPatch(undefined),
      });
      this.scheduleRetry();
    }
  }

  private schedulePing(): void {
    this.clearPingTimer();
    if (this.closing) return;

    this.pingTimer = this.clock.setTimeout(() => {
      void this.doPing();
    }, this.delayMs(this.options.pingIntervalMs));
  }

  private async doPing(): Promise<void> {
    const client = this.client;
    if (!client || this.closing) return;
    const generation = this.probeGeneration;

    const start = this.clock.now();
    try {
      await client.ping({ timeout: this.options.pingTimeoutMs });
      const elapsed = this.clock.now() - start;
      if (this.closing || generation !== this.probeGeneration) return;
      const listed = await this.maybeListTools(client);
      this.recordLog(`[${this.name}] Ping OK (${elapsed}ms)`);
      const authFail = await this.maybeAuthProbe(client);
      if (this.closing || generation !== this.probeGeneration) return;

      const evidence: ProbeEvidenceBundle = {
        generation,
        connect: evidenceSuccess('connect', generation, 'ok', this.clock.now()),
        ping: evidenceSuccess('ping', generation, 'ok', this.clock.now()),
        listTools: listed.listToolsSkipped
          ? evidenceNotTested('listTools', generation, this.clock.now())
          : listed.listToolsFailed
            ? evidenceFailure('listTools', generation, listed.listToolsError, this.clock.now())
            : evidenceSuccess(
                'listTools',
                generation,
                { toolCount: listed.toolCount ?? 0 },
                this.clock.now(),
              ),
        authProbe: authFail
          ? evidenceFailure('authProbe', generation, authFail, this.clock.now())
          : this.options.authProbe?.tool
            ? evidenceSuccess('authProbe', generation, 'ok', this.clock.now())
            : evidenceNotTested('authProbe', generation, this.clock.now()),
      };

      if (authFail || listed.listToolsFailed) {
        const lastError = authFail ?? listed.listToolsError ?? 'tools/list failed';
        this.setStatus('degraded', {
          lastPingMs: elapsed,
          lastError,
          lastProbeError: lastError,
          failureContext: this.failureContextFromLog(),
          toolCount: listed.toolCount,
          toolDrift: false,
          probeGeneration: generation,
          evidence,
          ...this.catalogPatch(listed.catalog),
        });
        await client.close().catch(() => {});
        this.client = null;
        this.scheduleRetry();
        return;
      }
      this.setStatus('healthy', {
        lastPingMs: elapsed,
        lastError: undefined,
        lastProbeError: undefined,
        failureContext: undefined,
        toolCount: listed.toolCount,
        toolDrift: listed.toolDrift === true,
        toolDriftNote: listed.driftNote,
        schemaDrift: listed.schemaDrift === true,
        schemaDriftSeverity: listed.schemaDriftSeverity,
        probeGeneration: generation,
        evidence,
        ...this.catalogPatch(listed.catalog),
      });
      this.schedulePing();
    } catch (err) {
      if (this.closing || generation !== this.probeGeneration) return;
      const msg = err instanceof Error ? err.message : String(err);
      const lastError = classifyProbeError(msg);
      this.recordLog(`[${this.name}] Ping failed: ${msg}`);
      this.setStatus('degraded', {
        lastError,
        lastProbeError: lastError,
        failureContext: this.failureContextFromLog(),
        toolDrift: false,
        probeGeneration: generation,
        evidence: {
          generation,
          ping: evidenceFailure('ping', generation, lastError, this.clock.now()),
        },
        ...this.catalogPatch(undefined),
      });

      await client.close().catch(() => {});
      this.client = null;
      this.scheduleRetry();
    }
  }

  private scheduleRetry(): void {
    if (this.closing) return;
    if (this.retryCount >= this.options.maxRetries) {
      this.recordLog(`[${this.name}] Max retries (${this.options.maxRetries}) reached. Giving up.`);
      this.setStatus('failed', {
        lastError: 'Max retries exceeded',
        lastProbeError: this.status.lastProbeError ?? this.status.lastError,
        failureContext: this.failureContextFromLog(),
      });
      return;
    }

    const delay = Math.min(
      this.options.initialBackoffMs * Math.pow(this.options.backoffMultiplier, this.retryCount),
      this.options.maxBackoffMs,
    );
    this.retryCount++;
    this.log(
      `[${this.name}] Retry ${this.retryCount}/${this.options.maxRetries} in ${Math.round(delay)}ms`,
    );
    this.setStatus('degraded');

    const retryFn =
      this.options.probeMode === 'interval'
        ? () => void this.runProbeCycle()
        : () => void this.connect();
    this.pingTimer = this.clock.setTimeout(retryFn, this.delayMs(delay));
  }

  private clearPingTimer(): void {
    if (this.pingTimer) {
      this.clock.clearTimeout(this.pingTimer);
      this.pingTimer = null;
    }
  }

  private setStatus(state: ServerState, extra?: Partial<ServerStatus>): void {
    this.status = {
      ...this.status,
      state,
      retryCount: this.retryCount,
      probeMode: this.options.probeMode,
      ...extra,
    };
    this.onStatusChange({ ...this.status });
  }
}
