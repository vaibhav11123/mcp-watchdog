/**
 * Reference MCP client host (`fd-reference-client`): a deterministic stdio
 * client the controller uses as the host of a connection when no real host
 * driver is attached. It is labelled in every record and is never presented
 * as Claude Code, Codex or Gemini CLI behaviour.
 *
 * The server is launched behind the passive wire tap in this process, so the
 * wire log is the same `mcp-watchdog/wire-tap/v1` evidence a real host's
 * connection produces. The host answers `roots/list`, refreshes its catalog on
 * `notifications/tools/list_changed` when configured to, and tags every
 * diagnostic probe so probe traffic is separable from host traffic.
 */

import { PassThrough } from 'node:stream';
import { pathToFileURL } from 'node:url';
import { startWireTapProxy, type WireTapExit, type WireTapProxyHandle } from '../../wiretap/proxy';
import { createFileSink } from '../../wiretap/recorder';

export const REFERENCE_HOST_ID = 'fd-reference-client';
export const REFERENCE_HOST_VERSION = '1';
export const FLEET_PROBE_META_KEY = 'mcp-watchdog/fleet-probe';
export const FLEET_PROBE_ID_PREFIX = 'fleet-probe:';
export const CLIENT_PROTOCOL_VERSION = '2025-06-18';

export interface ServerLaunch {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
}

export const DEFAULT_CONNECT_TIMEOUT_MS = 60_000;

export interface ReferenceHostOptions {
  readonly launch: ServerLaunch;
  /** `null` runs the tap without recording (observer-effect check). */
  readonly wireLogPath: string | null;
  readonly session: string;
  /** Absolute directories offered as roots; `null` declares no roots capability. */
  readonly roots: readonly string[] | null;
  readonly refreshOnListChanged: boolean;
  readonly callTimeoutMs: number;
  /**
   * Deadline for `initialize` and the first `tools/list` (default 60 s). Separate
   * from `callTimeoutMs` because process start-up time depends on machine load,
   * not on the scenario; no fault is modelled as a slow initialize.
   */
  readonly connectTimeoutMs?: number;
  /** Monotonic clock for the wire tap, so its origin can be placed on the episode clock. */
  readonly clock?: () => bigint;
  /** Each complete line the server writes to stderr, as the host receives it. */
  readonly onStderrLine?: (line: string) => void;
}

export type CallOutcome =
  | { readonly status: 'result'; readonly result: Record<string, unknown> }
  | { readonly status: 'error'; readonly error: { code: number | null; message: string } }
  | { readonly status: 'timeout' }
  | { readonly status: 'closed' };

/** A diagnostic probe's outcome with the wire id it was sent under; `null` when never sent. */
export type ProbeOutcome = CallOutcome & { readonly request_id: string | null };

export type ConnectOutcome =
  | {
      readonly ok: true;
      readonly negotiated_protocol: string | null;
      readonly server_info: { name: string | null; version: string | null };
    }
  | {
      readonly ok: false;
      readonly reason: 'initialize_error' | 'closed' | 'timeout';
      readonly detail: string;
    };

interface Pending {
  resolve: (o: CallOutcome) => void;
  timer: NodeJS.Timeout;
}

export class ReferenceHost {
  private proxy: WireTapProxyHandle | null = null;
  private readonly toServer = new PassThrough();
  private readonly fromServer = new PassThrough();
  private readonly serverErr = new PassThrough();
  private buffer = '';
  private errBuffer = '';
  private nextId = 1;
  private probeSeq = 0;
  private readonly pending = new Map<string, Pending>();
  private roots: string[] | null;
  private closed = false;
  private exitInfo: WireTapExit | null = null;
  private refreshing: Promise<void> = Promise.resolve();
  private readonly waiters: Array<() => void> = [];
  catalog: string[] = [];
  /** Host-side catalog refreshes completed after the initial list. */
  catalogRefreshes = 0;
  listChangedSeen = 0;
  rootsAnswered = 0;

  constructor(private readonly opts: ReferenceHostOptions) {
    this.roots = opts.roots ? [...opts.roots] : null;
    // The tap forwards a frame before recording it. A host in another process
    // answers on a later turn; answering inside the same 'data' emit would put
    // our reply in the log ahead of the request it answers.
    this.fromServer.on('data', (chunk: Buffer) => setImmediate(() => this.onData(chunk)));
    this.serverErr.on('data', (chunk: Buffer) => this.onStderr(chunk));
  }

  get exited(): WireTapExit | null {
    return this.exitInfo;
  }

  get pid(): number | null {
    return this.proxy?.child.pid ?? null;
  }

  /** Resolves once the server process has exited and its streams drained. */
  get done(): Promise<WireTapExit> {
    if (!this.proxy) return Promise.resolve({ code: null, signal: null, spawnError: null });
    return this.proxy.done;
  }

  start(): void {
    this.proxy = startWireTapProxy({
      command: this.opts.launch.command,
      args: this.opts.launch.args,
      cwd: this.opts.launch.cwd,
      env: { ...this.opts.launch.env },
      envNames: Object.keys(this.opts.launch.env).sort(),
      session: this.opts.session,
      sink: this.opts.wireLogPath === null ? null : createFileSink(this.opts.wireLogPath),
      clientIn: this.toServer,
      clientOut: this.fromServer,
      clientErr: this.serverErr,
      closeGraceMs: 2000,
      ...(this.opts.clock ? { clock: this.opts.clock } : {}),
    });
    void this.proxy.done.then((exit) => {
      this.exitInfo = exit;
      this.closed = true;
      for (const [id, p] of this.pending) {
        clearTimeout(p.timer);
        p.resolve({ status: 'closed' });
        this.pending.delete(id);
      }
      this.notify();
    });
  }

  private notify(): void {
    for (const w of this.waiters.splice(0)) w();
  }

  /** Wait until `predicate` holds, re-checked after every inbound message; false on timeout. */
  async waitFor(predicate: () => boolean, timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (!predicate()) {
      const left = deadline - Date.now();
      if (left <= 0) return false;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, Math.min(left, 50));
        this.waiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
    return true;
  }

  /** Settles any catalog refresh in progress. */
  settled(): Promise<void> {
    return this.refreshing;
  }

  private write(message: Record<string, unknown>): void {
    if (this.closed) return;
    this.toServer.write(`${JSON.stringify(message)}\n`);
  }

  private onStderr(chunk: Buffer): void {
    this.errBuffer += chunk.toString('utf8');
    let nl = this.errBuffer.indexOf('\n');
    while (nl >= 0) {
      const line = this.errBuffer.slice(0, nl).replace(/\r$/, '');
      this.errBuffer = this.errBuffer.slice(nl + 1);
      this.opts.onStderrLine?.(line);
      nl = this.errBuffer.indexOf('\n');
    }
    this.notify();
  }

  private onData(chunk: Buffer): void {
    this.buffer += chunk.toString('utf8');
    let nl = this.buffer.indexOf('\n');
    while (nl >= 0) {
      const line = this.buffer.slice(0, nl).trim();
      this.buffer = this.buffer.slice(nl + 1);
      if (line !== '') {
        try {
          this.onMessage(JSON.parse(line) as Record<string, unknown>);
        } catch {
          /* unparseable frames stay in the wire log */
        }
      }
      nl = this.buffer.indexOf('\n');
    }
    this.notify();
  }

  private onMessage(msg: Record<string, unknown>): void {
    const method = typeof msg.method === 'string' ? msg.method : null;
    if (method === null) {
      const p = this.pending.get(String(msg.id));
      if (!p) return;
      clearTimeout(p.timer);
      this.pending.delete(String(msg.id));
      if (msg.error && typeof msg.error === 'object') {
        const e = msg.error as { code?: unknown; message?: unknown };
        p.resolve({
          status: 'error',
          error: {
            code: typeof e.code === 'number' ? e.code : null,
            message: typeof e.message === 'string' ? e.message : '',
          },
        });
      } else {
        p.resolve({ status: 'result', result: (msg.result ?? {}) as Record<string, unknown> });
      }
      return;
    }
    if (method === 'roots/list' && msg.id !== undefined) {
      this.rootsAnswered += 1;
      const roots = (this.roots ?? []).map((p) => ({ uri: pathToFileURL(p).href, name: p }));
      this.write({ jsonrpc: '2.0', id: msg.id, result: { roots } });
      return;
    }
    if (method === 'notifications/tools/list_changed') {
      this.listChangedSeen += 1;
      if (this.opts.refreshOnListChanged) {
        this.refreshing = this.refreshing.then(async () => {
          const out = await this.request('tools/list', {});
          if (out.status === 'result') {
            this.catalog = toolNames(out.result);
            this.catalogRefreshes += 1;
          }
        });
      }
      return;
    }
    if (method === 'ping' && msg.id !== undefined)
      this.write({ jsonrpc: '2.0', id: msg.id, result: {} });
  }

  private request(
    method: string,
    params: Record<string, unknown>,
    id: string | number = this.nextId++,
    timeoutMs = this.opts.callTimeoutMs,
  ): Promise<CallOutcome> {
    if (this.closed) return Promise.resolve({ status: 'closed' });
    return new Promise<CallOutcome>((resolve) => {
      const timer = setTimeout(() => {
        if (!this.pending.delete(String(id))) return;
        this.write({
          jsonrpc: '2.0',
          method: 'notifications/cancelled',
          params: { requestId: id, reason: 'timeout' },
        });
        resolve({ status: 'timeout' });
      }, timeoutMs);
      this.pending.set(String(id), { resolve, timer });
      this.write({ jsonrpc: '2.0', id, method, params });
    });
  }

  async connect(): Promise<ConnectOutcome> {
    const connectTimeoutMs = this.opts.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
    const init = await this.request(
      'initialize',
      {
        protocolVersion: CLIENT_PROTOCOL_VERSION,
        capabilities: this.roots ? { roots: { listChanged: true } } : {},
        clientInfo: { name: REFERENCE_HOST_ID, version: REFERENCE_HOST_VERSION },
      },
      this.nextId++,
      connectTimeoutMs,
    );
    if (init.status === 'error')
      return { ok: false, reason: 'initialize_error', detail: init.error.message };
    if (init.status !== 'result') return { ok: false, reason: init.status, detail: init.status };
    this.write({ jsonrpc: '2.0', method: 'notifications/initialized' });
    const list = await this.request('tools/list', {}, this.nextId++, connectTimeoutMs);
    if (list.status === 'result') this.catalog = toolNames(list.result);
    const info = (init.result.serverInfo ?? {}) as { name?: unknown; version?: unknown };
    return {
      ok: true,
      negotiated_protocol:
        typeof init.result.protocolVersion === 'string' ? init.result.protocolVersion : null,
      server_info: {
        name: typeof info.name === 'string' ? info.name : null,
        version: typeof info.version === 'string' ? info.version : null,
      },
    };
  }

  /** A host (task) tool call. */
  callTool(name: string, args: Record<string, unknown> = {}): Promise<CallOutcome> {
    return this.request('tools/call', { name, arguments: args });
  }

  /** A tagged diagnostic request; the id and `_meta` both carry the probe tag. */
  async probe(
    method: 'tools/list' | 'tools/call',
    params: Record<string, unknown>,
    label: string,
  ): Promise<ProbeOutcome> {
    this.probeSeq += 1;
    const id = `${FLEET_PROBE_ID_PREFIX}${this.probeSeq}`;
    const out = await this.request(
      method,
      { ...params, _meta: { [FLEET_PROBE_META_KEY]: { seq: this.probeSeq, label } } },
      id,
    );
    return { ...out, request_id: id };
  }

  /** Replace the offered roots and announce the change. */
  setRoots(roots: readonly string[]): void {
    this.roots = [...roots];
    this.write({ jsonrpc: '2.0', method: 'notifications/roots/list_changed' });
  }

  /** Close stdin and wait for the server to exit; kill it after `graceMs`. */
  async close(graceMs = 2000): Promise<WireTapExit> {
    if (!this.proxy) return { code: null, signal: null, spawnError: null };
    this.toServer.end();
    const timer = setTimeout(() => this.proxy?.child.kill('SIGKILL'), graceMs);
    const exit = await this.proxy.done;
    clearTimeout(timer);
    return exit;
  }

  kill(): void {
    this.proxy?.child.kill('SIGKILL');
  }
}

export function toolNames(result: Record<string, unknown>): string[] {
  const tools = Array.isArray(result.tools) ? (result.tools as { name?: unknown }[]) : [];
  return tools.map((t) => (typeof t.name === 'string' ? t.name : '')).filter((n) => n !== '');
}
