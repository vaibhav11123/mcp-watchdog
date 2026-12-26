/**
 * ea-x1r protocol reference: drives one cell against one server endpoint.
 *
 * The 2025-era path uses the SDK `Client` (initialize, then Roots). The
 * 2026-07-28 path sends `server/discover` and per-request `_meta` envelopes
 * over the same SDK transport, as `protocol/revisionHarness.ts` does, because
 * the SDK client in this repository predates that revision. The endpoint is
 * injected, so unit tests run the driver against an in-memory fake and the
 * live script against the pinned server over stdio.
 *
 * Every failure of the instrument (spawn, connect, timeout, an unparseable
 * answer, an event the harness could not stage) is recorded as
 * `harnessError`; the contract table turns it into `harness_failed`.
 */

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import {
  ListRootsRequestSchema,
  type JSONRPCMessage,
  type Root,
} from '@modelcontextprotocol/sdk/types.js';
import {
  COMMAND_LINE_DIRS,
  PROBE_FILE_LABELS,
  ROOTS_INITIAL,
  ROOTS_STALE,
  ROOTS_UPDATED,
  STDERR_MARKERS,
  cellId,
  probeFileContent,
  type CellFactors,
  type DirLabel,
  type EffectiveSource,
  type Phase,
  type StderrMarker,
} from './contract';

export const MODERN_PROTOCOL_VERSION = '2026-07-28';
export const CLIENT_INFO = { name: 'ea-x1r-reference-client', version: '0.1.0' };

/** Work tree paths: label to absolute path, plus every spelling that maps back to a label. */
export interface WorkTree {
  dirs: Record<DirLabel, string>;
  files: Record<string, string>;
  /** Normalized absolute spelling (raw and realpath) to label. */
  aliases: Map<string, DirLabel>;
  rootUri(label: DirLabel): string;
}

export interface ServerEndpoint {
  transport: Transport;
  onStderr(listener: (chunk: string) => void): void;
}

export type LaunchServer = (args: {
  confineRoots: boolean;
  commandLineDirs: string[];
}) => Promise<ServerEndpoint>;

export type ReadResult = 'allowed' | 'denied' | 'other';

export interface PhaseObservation {
  phase: Phase;
  /** Labels from `list_allowed_directories`; null when the probe failed. */
  listed: string[] | null;
  /** Listed paths that map to no work-tree label (never printed). */
  unlabelledListed: number;
  reads: Record<string, ReadResult>;
  /** Redacted text of each `other` read. */
  otherReads: Record<string, string>;
  source: EffectiveSource;
  markers: StderrMarker[];
  /** Server-initiated `roots/list` requests on the wire by the end of the phase. */
  rootsListRequests: number;
}

export interface RunObservation {
  cellId: string;
  factors: CellFactors;
  repeat: number;
  harnessError: string | null;
  negotiated: {
    protocolVersion: string | null;
    serverName: string | null;
    serverVersion: string | null;
    clientRootsDeclared: boolean;
    discoverSupportedVersions: string[] | null;
  };
  eventSteps: string[];
  phases: PhaseObservation[];
  serverInitiated: Record<string, number>;
}

export interface DriverOptions {
  factors: CellFactors;
  repeat: number;
  tree: WorkTree;
  launch: LaunchServer;
  redact: (text: string) => string;
  /** Per-request and per-wait budget. */
  stepTimeoutMs?: number;
  /** stderr is quiet this long before a phase is snapshotted. */
  stderrQuietMs?: number;
  /** How long to wait for a roots/list to hold where the contract predicts none. */
  holdProbeMs?: number;
}

const MARKER_PATTERNS: Record<StderrMarker, RegExp> = {
  stale_discarded: /Discarded a stale roots\/list answer/,
  access_revoked: /access revoked/,
  roots_updated: /Updated allowed directories from MCP roots/,
  confine_ignored: /Ignored client roots outside the command-line directories/,
  roots_request_failed: /Failed to request (initial )?roots from client/,
  client_without_roots: /Client does not support MCP Roots/,
};

export function markersIn(text: string): StderrMarker[] {
  return STDERR_MARKERS.filter((m) => MARKER_PATTERNS[m].test(text));
}

/** The source named by the last "Effective allowed directories" message in `text`. */
export function lastEffectiveSource(text: string): EffectiveSource {
  const re = /Effective allowed directories(?::\s*none\.[^\n]*|\s*\(([^)]*)\))/g;
  let last: RegExpExecArray | null = null;
  for (let m = re.exec(text); m; m = re.exec(text)) last = m;
  if (!last) return 'unknown';
  const whole = last[0];
  if (/:\s*none\./.test(whole)) {
    return /client's Roots/.test(whole) ? 'roots_none' : 'unknown';
  }
  const origin = last[1] ?? '';
  if (origin === 'from the command line') return 'command_line';
  if (/confined to the command-line directories/.test(origin)) return 'roots_confined';
  if (/which replaced the command-line directories/.test(origin)) {
    return 'roots_replaced_command_line';
  }
  return 'unknown';
}

/** Parse `list_allowed_directories` text into absolute paths. */
export function parseAllowedDirectories(text: string): string[] | null {
  const lines = text.split(/\r?\n/);
  if (lines[0]?.trim() !== 'Allowed directories:') return null;
  const dirs: string[] = [];
  for (const line of lines.slice(1)) {
    if (line.trim() === '') break;
    dirs.push(line.trim());
  }
  return dirs;
}

export function normalizeForAlias(p: string): string {
  let out = p.replace(/\\/g, '/');
  if (out.length > 1 && out.endsWith('/')) out = out.slice(0, -1);
  return process.platform === 'win32' ? out.toLowerCase() : out;
}

function labelsFor(paths: string[], tree: WorkTree): { labels: string[]; unlabelled: number } {
  const labels = new Set<string>();
  let unlabelled = 0;
  for (const p of paths) {
    const label = tree.aliases.get(normalizeForAlias(p));
    if (label) labels.add(label);
    else unlabelled += 1;
  }
  return { labels: [...labels].sort(), unlabelled };
}

function textOf(result: unknown): { text: string; isError: boolean } {
  const r = (result ?? {}) as {
    content?: Array<{ type?: string; text?: string }>;
    isError?: boolean;
  };
  const text = (r.content ?? [])
    .filter((c) => c?.type === 'text' && typeof c.text === 'string')
    .map((c) => c.text as string)
    .join('\n');
  return { text, isError: r.isError === true };
}

export function classifyRead(
  fileLabel: string,
  result: { text: string; isError: boolean },
): ReadResult {
  if (!result.isError && result.text === probeFileContent(fileLabel)) return 'allowed';
  if (result.isError && /Access denied|outside allowed directories/.test(result.text)) {
    return 'denied';
  }
  return 'other';
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitFor(pred: () => boolean, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (!pred()) {
    if (Date.now() >= deadline) return false;
    await sleep(10);
  }
  return true;
}

function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([
    p,
    new Promise<T>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`timeout after ${ms} ms: ${what}`)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

/** Records every frame in both directions; never originates or alters a message. */
class TappedTransport implements Transport {
  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: (message: JSONRPCMessage) => void;
  readonly serverInitiated: Record<string, number> = {};
  initializeResult: Record<string, unknown> | null = null;
  private initializeId: unknown = undefined;

  constructor(private readonly inner: Transport) {
    inner.onmessage = (message) => {
      const m = message as {
        id?: unknown;
        method?: string;
        result?: Record<string, unknown>;
      };
      if (m.method) this.serverInitiated[m.method] = (this.serverInitiated[m.method] ?? 0) + 1;
      if (m.id !== undefined && m.id === this.initializeId && m.result) {
        this.initializeResult = m.result;
      }
      this.onmessage?.(message);
    };
    inner.onclose = () => this.onclose?.();
    inner.onerror = (error) => this.onerror?.(error);
  }

  start(): Promise<void> {
    return this.inner.start();
  }

  send(message: JSONRPCMessage): Promise<void> {
    const m = message as { id?: unknown; method?: string };
    if (m.method === 'initialize') this.initializeId = m.id;
    return this.inner.send(message);
  }

  close(): Promise<void> {
    return this.inner.close();
  }
}

interface Session {
  callTool(name: string, args: Record<string, unknown>): Promise<unknown>;
  notifyRootsChanged(): Promise<void>;
  close(): Promise<void>;
}

/** Client-side roots state shared by both eras. */
class RootsState {
  current: DirLabel[] = [...ROOTS_INITIAL];
  requests = 0;
  holdNext = false;
  held: { release: () => void } | null = null;

  constructor(private readonly tree: WorkTree) {}

  async answer(): Promise<{ roots: Root[] }> {
    this.requests += 1;
    const snapshot = this.current.map((label) => ({
      uri: this.tree.rootUri(label),
      name: label,
    }));
    if (this.holdNext) {
      this.holdNext = false;
      await new Promise<void>((resolve) => {
        this.held = { release: resolve };
      });
    }
    return { roots: snapshot };
  }
}

async function openLegacy(
  transport: TappedTransport,
  rootsOn: boolean,
  roots: RootsState,
  timeoutMs: number,
): Promise<Session> {
  const client = new Client(CLIENT_INFO, {
    capabilities: rootsOn ? { roots: { listChanged: true } } : {},
  });
  if (rootsOn) client.setRequestHandler(ListRootsRequestSchema, () => roots.answer());
  await withTimeout(client.connect(transport), timeoutMs, 'initialize');
  return {
    callTool: (name, args) =>
      withTimeout(client.callTool({ name, arguments: args }), timeoutMs, `tools/call ${name}`),
    notifyRootsChanged: async () => {
      if (rootsOn) await client.sendRootsListChanged();
      else await transport.send({ jsonrpc: '2.0', method: 'notifications/roots/list_changed' });
    },
    close: () => client.close(),
  };
}

async function openModern(
  transport: TappedTransport,
  rootsOn: boolean,
  roots: RootsState,
  timeoutMs: number,
  onDiscover: (result: Record<string, unknown>) => void,
): Promise<Session> {
  const envelope = {
    'io.modelcontextprotocol/protocolVersion': MODERN_PROTOCOL_VERSION,
    'io.modelcontextprotocol/clientInfo': CLIENT_INFO,
    'io.modelcontextprotocol/clientCapabilities': rootsOn ? { roots: { listChanged: true } } : {},
  };
  const pending = new Map<
    number,
    { resolve: (r: Record<string, unknown>) => void; reject: (e: Error) => void }
  >();
  let nextId = 1;
  transport.onmessage = (message) => {
    const m = message as {
      id?: number | string;
      method?: string;
      result?: Record<string, unknown>;
      error?: { code: number; message: string };
    };
    if (m.method && m.id !== undefined) {
      const id = m.id;
      if (m.method === 'roots/list' && rootsOn) {
        void roots.answer().then((result) => transport.send({ jsonrpc: '2.0', id, result }));
      } else {
        void transport.send({
          jsonrpc: '2.0',
          id,
          error: { code: -32601, message: `Method not found: ${m.method}` },
        });
      }
      return;
    }
    if (m.id !== undefined && typeof m.id === 'number') {
      const waiter = pending.get(m.id);
      if (!waiter) return;
      pending.delete(m.id);
      if (m.error) waiter.reject(new Error(`JSON-RPC ${m.error.code}: ${m.error.message}`));
      else waiter.resolve(m.result ?? {});
    }
  };
  const request = (method: string, params: Record<string, unknown>) => {
    const id = nextId++;
    const p = new Promise<Record<string, unknown>>((resolve, reject) => {
      pending.set(id, { resolve, reject });
    });
    void transport
      .send({ jsonrpc: '2.0', id, method, params: { ...params, _meta: envelope } })
      .catch((error: unknown) => pending.get(id)?.reject(error as Error));
    return withTimeout(p, timeoutMs, method);
  };
  await transport.start();
  onDiscover(await request('server/discover', {}));
  return {
    callTool: (name, args) => request('tools/call', { name, arguments: args }),
    notifyRootsChanged: () =>
      transport.send({
        jsonrpc: '2.0',
        method: 'notifications/roots/list_changed',
        params: { _meta: envelope },
      }),
    close: () => transport.close(),
  };
}

export async function runCell(opts: DriverOptions): Promise<RunObservation> {
  const { factors, tree, redact } = opts;
  const stepTimeoutMs = opts.stepTimeoutMs ?? 5000;
  const quietMs = opts.stderrQuietMs ?? 120;
  const holdProbeMs = opts.holdProbeMs ?? 300;
  const rootsOn = factors.rootsCapability === 'on';
  const legacy = factors.era === 'legacy_initialize';
  const observation: RunObservation = {
    cellId: cellId(factors),
    factors,
    repeat: opts.repeat,
    harnessError: null,
    negotiated: {
      protocolVersion: null,
      serverName: null,
      serverVersion: null,
      clientRootsDeclared: rootsOn,
      discoverSupportedVersions: null,
    },
    eventSteps: [],
    phases: [],
    serverInitiated: {},
  };

  let stderr = '';
  let lastStderrAt = Date.now();
  let phaseStart = 0;
  const roots = new RootsState(tree);
  let session: Session | null = null;
  let tapped: TappedTransport | null = null;

  const stderrQuiet = async (): Promise<void> => {
    await waitFor(() => Date.now() - lastStderrAt >= quietMs, stepTimeoutMs);
  };

  const probe = async (phase: Phase): Promise<void> => {
    if (!session) throw new Error('no session');
    const listedResult = textOf(await session.callTool('list_allowed_directories', {}));
    const parsed = listedResult.isError ? null : parseAllowedDirectories(listedResult.text);
    if (parsed === null) {
      throw new Error(
        `list_allowed_directories unparseable: ${redact(listedResult.text).slice(0, 160)}`,
      );
    }
    const { labels, unlabelled } = labelsFor(parsed, tree);
    const reads: Record<string, ReadResult> = {};
    const otherReads: Record<string, string> = {};
    for (const file of PROBE_FILE_LABELS) {
      const r = textOf(await session.callTool('read_text_file', { path: tree.files[file] }));
      reads[file] = classifyRead(file, r);
      if (reads[file] === 'other') otherReads[file] = redact(r.text).slice(0, 160);
    }
    await stderrQuiet();
    const segment = stderr.slice(phaseStart);
    phaseStart = stderr.length;
    observation.phases.push({
      phase,
      listed: labels,
      unlabelledListed: unlabelled,
      reads,
      otherReads,
      source: lastEffectiveSource(stderr),
      markers: markersIn(segment),
      rootsListRequests: tapped?.serverInitiated['roots/list'] ?? 0,
    });
  };

  const stageEvent = async (): Promise<void> => {
    if (!session) throw new Error('no session');
    const s = session;
    const notifyAndSettle = async (expectRequests: number): Promise<void> => {
      await s.notifyRootsChanged();
      if (rootsOn && legacy) await waitFor(() => roots.requests >= expectRequests, stepTimeoutMs);
    };
    if (factors.rootsEvent === 'list_changed') {
      roots.current = [...ROOTS_UPDATED];
      observation.eventSteps.push('roots := updated; notify list_changed');
      await notifyAndSettle(roots.requests + 1);
      return;
    }
    if (factors.rootsEvent === 'withdrawn') {
      roots.current = [];
      observation.eventSteps.push('roots := []; notify list_changed');
      await notifyAndSettle(roots.requests + 1);
      return;
    }
    // stale
    roots.current = [...ROOTS_STALE];
    const before = roots.requests;
    roots.holdNext = true;
    observation.eventSteps.push('roots := stale set; hold next roots/list answer; notify');
    await s.notifyRootsChanged();
    const held = await waitFor(
      () => roots.held !== null,
      rootsOn && legacy ? stepTimeoutMs : holdProbeMs,
    );
    if (!held) {
      roots.holdNext = false;
      if (rootsOn && legacy) {
        throw new Error('stale setup: the server sent no roots/list to hold');
      }
      observation.eventSteps.push('no roots/list arrived to hold');
    }
    roots.current = [];
    observation.eventSteps.push('roots := []; notify list_changed');
    await s.notifyRootsChanged();
    if (held) {
      const answered = await waitFor(() => roots.requests >= before + 2, stepTimeoutMs);
      if (!answered) throw new Error('stale setup: newer roots/list never arrived');
      await stderrQuiet();
      const mark = stderr.length;
      observation.eventSteps.push('release the held (stale) answer');
      roots.held?.release();
      const processed = await waitFor(
        () =>
          /Discarded a stale|Updated allowed directories|No valid root directories/.test(
            stderr.slice(mark),
          ),
        stepTimeoutMs,
      );
      if (!processed) throw new Error('stale answer: no server log that it was processed');
    }
  };

  try {
    const endpoint = await withTimeout(
      opts.launch({
        confineRoots: factors.confineRoots === 'on',
        commandLineDirs: COMMAND_LINE_DIRS.map((l) => tree.dirs[l]),
      }),
      stepTimeoutMs,
      'launch',
    );
    endpoint.onStderr((chunk) => {
      stderr += chunk;
      lastStderrAt = Date.now();
    });
    tapped = new TappedTransport(endpoint.transport);
    if (legacy) {
      session = await openLegacy(tapped, rootsOn, roots, stepTimeoutMs);
      const init = tapped.initializeResult as {
        protocolVersion?: string;
        serverInfo?: { name?: string; version?: string };
      } | null;
      observation.negotiated.protocolVersion = init?.protocolVersion ?? null;
      observation.negotiated.serverName = init?.serverInfo?.name ?? null;
      observation.negotiated.serverVersion = init?.serverInfo?.version ?? null;
    } else {
      session = await openModern(tapped, rootsOn, roots, stepTimeoutMs, (result) => {
        const supported = Array.isArray(result.supportedVersions)
          ? (result.supportedVersions as string[])
          : null;
        observation.negotiated.discoverSupportedVersions = supported;
        observation.negotiated.protocolVersion = supported?.includes(MODERN_PROTOCOL_VERSION)
          ? MODERN_PROTOCOL_VERSION
          : null;
        const info = (result._meta as Record<string, unknown> | undefined)?.[
          'io.modelcontextprotocol/serverInfo'
        ] as { name?: string; version?: string } | undefined;
        observation.negotiated.serverName = info?.name ?? null;
        observation.negotiated.serverVersion = info?.version ?? null;
      });
    }
    await probe('after_connect');
    if (factors.rootsEvent !== 'initial') {
      await stageEvent();
      await probe('after_event');
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    observation.harnessError = redact(message).slice(0, 300);
  } finally {
    roots.held?.release();
    if (tapped) observation.serverInitiated = { ...tapped.serverInitiated };
    await session?.close().catch(() => undefined);
    if (!session) await tapped?.close().catch(() => undefined);
  }
  return observation;
}
