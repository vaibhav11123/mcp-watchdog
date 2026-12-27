/**
 * Fleet Doctor episode controller (FD-05).
 *
 * Sets up one isolated episode from a sealed `fleet-episode/v1` manifest:
 * a fresh root with its own HOME and workspace, one server per connection
 * behind the passive wire tap, the initial faults, a fixed warm-up workload,
 * and the scheduled mutations at phase barriers. Each control step waits for
 * the fixture's acknowledgement; timeouts only bound waits.
 *
 * The controller is the only reader of the manifest. Servers get their own
 * config file (no canary, no incident truth); diagnostic tools get
 * `FleetConnectionHandle`s.
 *
 * Two logs, one monotonic episode clock:
 * - `history()`: the oracle's run history (`fleet-controller-event/v1`,
 *   `oracle/README.md`), written to `events.jsonl` at close. Barriers, applied
 *   mutations, fault fire and clear, process lifecycle and one truth snapshot
 *   per connection per barrier. Lab ground truth, never shown to an agent.
 * - `trace()`: in-memory detail (connect results, warm-up calls, revisions
 *   reached) for tests and reproducibility checks. Never written to the run
 *   directory, which the oracle treats as agent-visible.
 *
 * At close the run directory also gets `wire/<connection_id>.jsonl` (every
 * generation's raw wire tap, concatenated) and an empty `tool-calls.jsonl`
 * when no diagnostic tool server wrote one.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseWireTapLog, type WireTapRecord } from '../../wiretap/format';
import {
  CHANGE_DIMENSION,
  validateFleetEpisodeManifest,
  type ConnectionSpec,
  type FleetEpisodeManifest,
  type ScheduledEvent,
  type ServerFixture,
} from '../manifest';
import {
  CONTROLLER_EVENT_SCHEMA,
  RUN_FILES,
  type ConnectionSnapshot,
  type ControllerEvent,
} from '../oracle/history';
import type { Barrier, Dimension, FleetHost } from '../vocabulary';
import { WARMUP_CALLS } from '../scenario/generate';
import {
  CLIENT_PROTOCOL_VERSION,
  DEFAULT_CONNECT_TIMEOUT_MS,
  REFERENCE_HOST_ID,
  ReferenceHost,
  type ProbeOutcome,
  type ConnectOutcome,
  type ServerLaunch,
} from './referenceHost';
import { SUPPORTED_PROTOCOL_VERSIONS, type SyntheticServerConfig } from './syntheticCore';

export interface ServerLaunchContext {
  readonly spec: ConnectionSpec;
  readonly repoRoot: string;
  readonly episodeRoot: string;
  readonly connDir: string;
  /** Absolute configured scope. */
  readonly scope: readonly string[];
  readonly env: Readonly<Record<string, string>>;
  /** fd-synthetic only: the server config file the controller wrote. */
  readonly configPath: string;
}

export type ServerLauncher = (ctx: ServerLaunchContext) => ServerLaunch;

function tsxCli(repoRoot: string): string {
  return path.join(repoRoot, 'node_modules/tsx/dist/cli.mjs');
}

export const DEFAULT_LAUNCHERS: Readonly<Record<ServerFixture, ServerLauncher>> = {
  'fd-synthetic': (ctx) => ({
    command: process.execPath,
    args: [
      tsxCli(ctx.repoRoot),
      path.join(
        ctx.repoRoot,
        'packages/reliability-bench/src/fleetDoctor/controller/syntheticServerMain.ts',
      ),
    ],
    cwd: ctx.episodeRoot,
    env: { ...ctx.env, FD_SYNTHETIC_CONFIG: ctx.configPath },
  }),
  /**
   * `FLEET_FILESYSTEM_SERVER_<VERSION>` may point at an installed entry; else
   * the pinned devDependency `fleet-filesystem-server-<version>`; else npx.
   */
  'server-filesystem': (ctx) => {
    const key = `FLEET_FILESYSTEM_SERVER_${ctx.spec.server_version.replace(/\./g, '_')}`;
    const pinned = path.join(
      ctx.repoRoot,
      'node_modules',
      `fleet-filesystem-server-${ctx.spec.server_version}`,
      'dist/index.js',
    );
    const entry = process.env[key] ?? (fs.existsSync(pinned) ? pinned : undefined);
    return entry
      ? {
          command: process.execPath,
          args: [entry, ...ctx.scope],
          cwd: ctx.episodeRoot,
          env: { ...ctx.env },
        }
      : {
          command: 'npx',
          args: [
            '-y',
            `@modelcontextprotocol/server-filesystem@${ctx.spec.server_version}`,
            ...ctx.scope,
          ],
          cwd: ctx.episodeRoot,
          env: { ...ctx.env },
        };
  },
};

export type Revisions = Record<Dimension, number>;

/** In-memory controller detail; see `EpisodeController.trace()`. */
export interface ControllerTraceEvent {
  readonly seq: number;
  readonly t_ms: number;
  readonly kind:
    | 'connection_launch'
    | 'connect_result'
    | 'fault_applied'
    | 'warmup_call'
    | 'mutation_applied'
    | 'connection_exit';
  readonly connection_id?: string;
  readonly [field: string]: unknown;
}

export interface ProcessView {
  readonly generation: number;
  readonly server_instance_id: string;
  readonly pid: number | null;
  readonly alive: boolean;
  readonly exit: { readonly code: number | null; readonly signal: string | null } | null;
  readonly spawn_error: string | null;
  readonly restarts: number;
}

/** What the diagnostic tool server may use: observation surfaces, never truth. */
export interface FleetConnectionHandle {
  readonly connection_id: string;
  readonly host: FleetHost;
  /** `fd-reference-client` unless a real-host driver is attached. */
  readonly host_driver: string;
  processView(): ProcessView;
  /**
   * Parsed wire records of every generation, oldest first. A record's episode
   * time is `origin_ms + t_ms`; `origin_ms` is null when the tap never started.
   */
  wireRecords(): {
    readonly generation: number;
    readonly origin_ms: number | null;
    readonly records: readonly WireTapRecord[];
  }[];
  hostCatalog(): { readonly tools: readonly string[]; readonly refreshes: number };
  /** The configured directories as the host's MCP config declares them, episode-relative. */
  configuredScope(): readonly string[];
  /**
   * Tools `probe_tool` may call at episode time `atMs`: the declared catalog of a
   * synthetic server plus tools added by mutations recorded at or before `atMs`.
   * Empty for third-party servers, whose tools may have side effects.
   */
  probeAllowlist(atMs: number): readonly string[];
  probe(
    method: 'tools/list' | 'tools/call',
    params: Record<string, unknown>,
    label: string,
  ): Promise<ProbeOutcome>;
}

interface Options {
  readonly manifest: FleetEpisodeManifest;
  readonly repoRoot: string;
  readonly root?: string;
  readonly launchers?: Partial<Record<ServerFixture, ServerLauncher>>;
  readonly callTimeoutMs?: number;
  /** Deadline for a connection's initialize and first tools/list (default 60 s). */
  readonly connectTimeoutMs?: number;
  readonly ackTimeoutMs?: number;
  /**
   * Record wire traffic (default true). `false` keeps the tap in the path but
   * records nothing, to check that recording does not change the episode.
   */
  readonly recordWire?: boolean;
}

function readJsonl(file: string): Record<string, unknown>[] {
  let text = '';
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return [];
  }
  return text
    .split('\n')
    .filter((l) => l.trim() !== '')
    .map((l) => JSON.parse(l) as Record<string, unknown>);
}

function writeAtomic(file: string, content: string): void {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, content);
  for (let attempt = 0; ; attempt += 1) {
    try {
      fs.renameSync(tmp, file);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code ?? '';
      if (attempt >= 40 || !['EPERM', 'EACCES', 'EBUSY'].includes(code)) throw err;
      // Windows refuses the replace while the server holds state.json open for a read.
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
    }
  }
}

async function waitUntil(predicate: () => boolean, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) return false;
    await new Promise((r) => setTimeout(r, 15));
  }
  return true;
}

class ConnectionRuntime implements FleetConnectionHandle {
  readonly connection_id: string;
  readonly host: FleetHost;
  readonly host_driver = REFERENCE_HOST_ID;
  generation = 0;
  hostSession: ReferenceHost | null = null;
  readonly revisions: Revisions = { process: 0, handshake: 1, catalog: 1, boundary: 0 };
  tools: string[];
  roots: string[];
  private controlRevision = 0;
  /** Non-synthetic servers: roots updates the server announced on stderr, all generations. */
  private rootsUpdates = 0;
  connected = false;
  handshake: ConnectionSnapshot['handshake'] = null;
  /** Warm-up tools the server refused as unknown in the current generation. */
  private failedCalls = new Set<string>();
  /** Fixture transient events already emitted as `fault` records. */
  transientsEmitted = 0;
  /** Set while the controller itself stops the process, so the exit is not an injected fault. */
  private stopping = false;
  /** Episode time at which each generation's wire tap started, by generation. */
  private readonly wireOrigins = new Map<number, number>();
  /** Wire records parsed so far per generation, and the byte offset after the last complete line. */
  private readonly wireParsed = new Map<number, { offset: number; records: WireTapRecord[] }>();
  /** Tools added by `catalog_add_tool`, with the episode time of the mutation record. */
  readonly addedTools: { readonly tool: string; readonly t_ms: number }[] = [];
  private readonly exits: {
    generation: number;
    code: number | null;
    signal: string | null;
    spawn_error: string | null;
  }[] = [];
  readonly connDir: string;
  readonly controlDir: string;
  readonly configPath: string;
  private readonly serverConfig: SyntheticServerConfig;

  constructor(
    readonly spec: ConnectionSpec,
    private readonly ctl: EpisodeController,
    private readonly launcher: ServerLauncher,
  ) {
    this.connection_id = spec.connection_id;
    this.host = spec.host;
    this.tools = [...spec.initial_catalog];
    this.connDir = path.join(ctl.root, 'conn', spec.connection_id);
    this.controlDir = path.join(this.connDir, 'control');
    this.configPath = path.join(this.connDir, 'server.json');
    fs.mkdirSync(path.join(this.connDir, 'wire'), { recursive: true });
    fs.mkdirSync(this.controlDir, { recursive: true });
    const fault = ctl.manifest.initial_faults.find((f) => f.connection_id === spec.connection_id);
    const f4 = fault?.fault_id === 'F4' ? fault : null;
    this.roots = (f4 ? f4.client_roots : spec.configured_scope).map((p) => ctl.abs(p));
    this.serverConfig = {
      connection_id: spec.connection_id,
      server_version: spec.server_version,
      tools: [...spec.initial_catalog],
      configured_scope: spec.configured_scope.map((p) => ctl.abs(p)),
      offered_protocol_versions:
        fault?.fault_id === 'F2'
          ? [...fault.offered_protocol_versions]
          : [...SUPPORTED_PROTOCOL_VERSIONS],
      handshake_mode: fault?.fault_id === 'F2' ? fault.mode : 'normal',
      exit:
        fault?.fault_id === 'F1'
          ? {
              at: fault.exit_at,
              ...(fault.after_calls !== undefined ? { after_calls: fault.after_calls } : {}),
              exit_code: fault.exit_code,
            }
          : null,
      transient:
        fault?.fault_id === 'F6'
          ? {
              mode: fault.mode,
              fires_on_call: fault.fires_on_call,
              clears_after_calls: fault.clears_after_calls,
            }
          : null,
    };
  }

  get synthetic(): boolean {
    return this.spec.server_fixture === 'fd-synthetic';
  }

  wireLog(generation: number): string {
    return path.join(this.connDir, 'wire', `g${generation}.jsonl`);
  }

  fixtureEvents(): Record<string, unknown>[] {
    return readJsonl(path.join(this.controlDir, 'fixture.jsonl'));
  }

  private adoptedRoots(): number {
    if (this.synthetic)
      return this.fixtureEvents().filter((e) => e.kind === 'roots_adopted').length;
    return this.rootsUpdates;
  }

  async launch(): Promise<ConnectOutcome> {
    this.generation += 1;
    this.revisions.process = this.generation;
    fs.writeFileSync(
      this.configPath,
      JSON.stringify({
        server: { ...this.serverConfig, tools: this.tools },
        control_dir: this.controlDir,
      }),
    );
    const launch = this.launcher({
      spec: this.spec,
      repoRoot: this.ctl.repoRoot,
      episodeRoot: this.ctl.root,
      connDir: this.connDir,
      scope: this.serverConfig.configured_scope,
      env: this.ctl.serverEnv,
      configPath: this.configPath,
    });
    this.ctl.record('connection_launch', this.connection_id, { generation: this.generation });
    this.connected = false;
    this.handshake = null;
    this.failedCalls = new Set();
    this.stopping = false;
    const instance = `${this.connection_id}#g${this.generation}`;
    const tapGeneration = this.generation;
    const host = new ReferenceHost({
      launch,
      wireLogPath: this.ctl.recordWire ? this.wireLog(this.generation) : null,
      onStderrLine: (line) => {
        if (line.includes('Updated allowed directories')) this.rootsUpdates += 1;
      },
      session: `${this.ctl.manifest.episode_id}/${this.connection_id}/g${this.generation}`,
      roots: this.roots,
      refreshOnListChanged: true,
      callTimeoutMs: this.ctl.callTimeoutMs,
      connectTimeoutMs: this.ctl.connectTimeoutMs,
      clock: () => {
        const now = process.hrtime.bigint();
        if (!this.wireOrigins.has(tapGeneration))
          this.wireOrigins.set(tapGeneration, this.ctl.msAt(now));
        return now;
      },
    });
    this.hostSession = host;
    const generation = this.generation;
    host.start();
    this.ctl.emit({
      kind: 'process',
      connection_id: this.connection_id,
      server_instance_id: instance,
      event: 'spawned',
      exit_code: null,
      signal: null,
    });
    void host.done.then((exit) => {
      this.ctl.emit({
        kind: 'process',
        connection_id: this.connection_id,
        server_instance_id: instance,
        event: exit.spawnError ? 'spawn_failed' : 'exited',
        exit_code: exit.code,
        signal: exit.signal,
      });
      if (!this.stopping && this.fault?.fault_id === 'F1')
        this.ctl.emit({
          kind: 'fault',
          connection_id: this.connection_id,
          fault_id: 'F1',
          phase: 'fired',
        });
      this.exits.push({
        generation,
        code: exit.code,
        signal: exit.signal,
        spawn_error: exit.spawnError?.code ?? null,
      });
      this.ctl.record('connection_exit', this.connection_id, {
        generation,
        code: exit.code,
        signal: exit.signal,
        spawn_error: exit.spawnError?.code ?? null,
      });
    });
    const before = this.adoptedRoots();
    const outcome = await host.connect();
    if (outcome.ok && this.roots.length > 0) {
      await waitUntil(
        () => this.adoptedRoots() > before || host.exited !== null,
        this.ctl.connectTimeoutMs,
      );
    }
    this.revisions.boundary = this.adoptedRoots();
    this.connected = outcome.ok;
    this.handshake = outcome.ok
      ? {
          requested: CLIENT_PROTOCOL_VERSION,
          negotiated: outcome.negotiated_protocol,
          error: false,
        }
      : outcome.reason === 'initialize_error'
        ? { requested: CLIENT_PROTOCOL_VERSION, negotiated: null, error: true }
        : null;
    const f = this.fault;
    if ((f?.fault_id === 'F2' || f?.fault_id === 'F4') && host.exited === null)
      this.ctl.emit({
        kind: 'fault',
        connection_id: this.connection_id,
        fault_id: f.fault_id,
        phase: 'fired',
      });
    this.ctl.record('connect_result', this.connection_id, {
      generation,
      ok: outcome.ok,
      ...(outcome.ok
        ? { negotiated_protocol: outcome.negotiated_protocol }
        : { reason: outcome.reason }),
      revisions: { ...this.revisions },
    });
    return outcome;
  }

  /** Write a control step and wait for the fixture's acknowledgement (and the host's refresh). */
  async control(tools: readonly string[], notify: boolean): Promise<boolean> {
    if (!this.synthetic)
      throw new Error(`${this.connection_id}: catalog control needs fd-synthetic`);
    const changed = tools.length !== this.tools.length || tools.some((t, i) => t !== this.tools[i]);
    this.controlRevision += 1;
    const revision = this.controlRevision;
    this.tools = [...tools];
    if (changed) this.revisions.catalog += 1;
    const host = this.hostSession;
    const seen = host?.listChangedSeen ?? 0;
    writeAtomic(
      path.join(this.controlDir, 'state.json'),
      JSON.stringify({ revision, tools, notify }),
    );
    const acked = await waitUntil(
      () =>
        fs.existsSync(path.join(this.controlDir, 'acks', String(revision))) || host?.exited != null,
      this.ctl.ackTimeoutMs,
    );
    if (acked && changed && notify && host && host.exited === null) {
      await host.waitFor(() => host.listChangedSeen > seen, this.ctl.ackTimeoutMs);
      await host.settled();
    }
    return acked;
  }

  async setRoots(roots: readonly string[]): Promise<boolean> {
    this.roots = roots.map((p) => this.ctl.abs(p));
    const host = this.hostSession;
    if (!host || host.exited !== null) return false;
    const before = this.adoptedRoots();
    host.setRoots(this.roots);
    const ok = await waitUntil(() => this.adoptedRoots() > before, this.ctl.ackTimeoutMs);
    this.revisions.boundary = this.adoptedRoots();
    return ok;
  }

  async restart(): Promise<ConnectOutcome> {
    await this.stop();
    return this.launch();
  }

  async stop(): Promise<void> {
    this.stopping = true;
    await this.hostSession?.close();
  }

  get fault() {
    return this.ctl.manifest.initial_faults.find((f) => f.connection_id === this.connection_id);
  }

  private relative(abs: readonly string[]): string[] {
    return abs.map((p) => path.relative(this.ctl.root, p).split(path.sep).join('/'));
  }

  /** Lab truth for the oracle at a barrier, read from the fixture and the controller's own state. */
  snapshot(): ConnectionSnapshot {
    const alive = this.hostSession !== null && this.hostSession.exited === null;
    const live = alive && this.connected;
    if (!this.synthetic) {
      const effective = !live
        ? null
        : this.adoptedRoots() > 0
          ? this.relative(this.roots)
          : [...this.spec.configured_scope];
      return {
        alive,
        catalog: { authoritative: [], host: null, model_facing: null, failed_calls: [] },
        access: { effective },
        handshake: this.handshake,
      };
    }
    const authoritative = [...this.tools];
    const hostTools = live ? [...(this.hostSession?.catalog ?? [])] : null;
    const adopted = this.fixtureEvents().filter((e) => e.kind === 'roots_adopted');
    const last = adopted.at(-1) as { roots?: string[] } | undefined;
    const effective = !live
      ? null
      : last?.roots
        ? this.relative(last.roots)
        : [...this.spec.configured_scope];
    return {
      alive,
      catalog: {
        authoritative,
        host: hostTools,
        model_facing: null,
        failed_calls: [...this.failedCalls].filter(
          (t) => (hostTools ?? []).includes(t) && !authoritative.includes(t),
        ),
      },
      access: { effective },
      handshake: this.handshake,
    };
  }

  async warmup(): Promise<void> {
    const host = this.hostSession;
    if (!host) return;
    const preferred = ['echo', 'lookup', 'status'].filter((t) => host.catalog.includes(t));
    const order = preferred.length > 0 ? preferred : host.catalog.slice(0, 1);
    for (let n = 1; n <= WARMUP_CALLS && order.length > 0; n += 1) {
      const tool = order[(n - 1) % order.length] as string;
      const args =
        tool === 'echo' ? { text: `warmup-${n}` } : tool === 'lookup' ? { key: `k${n}` } : {};
      const out = await host.callTool(tool, args);
      if (out.status === 'error' && out.error.code === -32602) this.failedCalls.add(tool);
      this.ctl.record('warmup_call', this.connection_id, {
        n,
        tool,
        outcome: out.status,
        ...(out.status === 'error' ? { error_code: out.error.code } : {}),
      });
    }
  }

  processView(): ProcessView {
    const last = this.exits.find((e) => e.generation === this.generation) ?? null;
    return {
      generation: this.generation,
      server_instance_id: `${this.connection_id}#g${this.generation}`,
      pid: this.hostSession?.pid ?? null,
      alive: this.hostSession !== null && this.hostSession.exited === null,
      exit: last ? { code: last.code, signal: last.signal } : null,
      spawn_error: last?.spawn_error ?? null,
      restarts: Math.max(0, this.generation - 1),
    };
  }

  wireRecords(): { generation: number; origin_ms: number | null; records: WireTapRecord[] }[] {
    const out: { generation: number; origin_ms: number | null; records: WireTapRecord[] }[] = [];
    for (let g = 1; g <= this.generation; g += 1)
      out.push({
        generation: g,
        origin_ms: this.wireOrigins.get(g) ?? null,
        records: [...this.readWire(g)],
      });
    return out;
  }

  /**
   * The tap only appends whole lines, so only the bytes after the last complete
   * line are read and parsed; a trailing partial line waits for the next read.
   * A log that shrank (replaced) is parsed again from the start.
   */
  private readWire(generation: number): readonly WireTapRecord[] {
    let fd: number;
    try {
      fd = fs.openSync(this.wireLog(generation), 'r');
    } catch {
      this.wireParsed.delete(generation);
      return [];
    }
    try {
      const size = fs.fstatSync(fd).size;
      let parsed = this.wireParsed.get(generation);
      if (!parsed || size < parsed.offset) parsed = { offset: 0, records: [] };
      if (size > parsed.offset) {
        const buf = Buffer.alloc(size - parsed.offset);
        const read = fs.readSync(fd, buf, 0, buf.length, parsed.offset);
        const end = read > 0 ? buf.lastIndexOf(0x0a, read - 1) : -1;
        if (end >= 0) {
          parsed.records.push(...parseWireTapLog(buf.toString('utf8', 0, end + 1)).records);
          parsed.offset += end + 1;
        }
      }
      this.wireParsed.set(generation, parsed);
      return parsed.records;
    } finally {
      fs.closeSync(fd);
    }
  }

  hostCatalog(): { tools: string[]; refreshes: number } {
    return {
      tools: [...(this.hostSession?.catalog ?? [])],
      refreshes: this.hostSession?.catalogRefreshes ?? 0,
    };
  }

  configuredScope(): string[] {
    return [...this.spec.configured_scope];
  }

  probeAllowlist(atMs: number): string[] {
    if (!this.synthetic) return [];
    const tools = new Set(this.spec.initial_catalog);
    for (const a of this.addedTools) if (a.t_ms <= atMs) tools.add(a.tool);
    return [...tools].sort();
  }

  probe(
    method: 'tools/list' | 'tools/call',
    params: Record<string, unknown>,
    label: string,
  ): Promise<ProbeOutcome> {
    if (!this.hostSession || this.hostSession.exited !== null)
      return Promise.resolve({ status: 'closed', request_id: null });
    return this.hostSession.probe(method, params, label);
  }
}

export class EpisodeController {
  readonly root: string;
  readonly repoRoot: string;
  readonly manifest: FleetEpisodeManifest;
  readonly callTimeoutMs: number;
  readonly connectTimeoutMs: number;
  readonly ackTimeoutMs: number;
  readonly recordWire: boolean;
  readonly serverEnv: Readonly<Record<string, string>>;
  private readonly conns = new Map<string, ConnectionRuntime>();
  private readonly detail: ControllerTraceEvent[] = [];
  private readonly hist: ControllerEvent[] = [];
  private readonly t0 = process.hrtime.bigint();
  private stoppedForBudget = false;
  private barriersPassed: Barrier[] = [];
  private closed = false;

  constructor(opts: Options) {
    const v = validateFleetEpisodeManifest(opts.manifest);
    if (!v.ok) throw new Error(`invalid manifest: ${v.errors.join('; ')}`);
    this.manifest = opts.manifest;
    this.repoRoot = opts.repoRoot;
    this.callTimeoutMs = opts.callTimeoutMs ?? 1500;
    this.connectTimeoutMs = opts.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
    this.ackTimeoutMs = opts.ackTimeoutMs ?? 10_000;
    this.recordWire = opts.recordWire ?? true;
    this.root =
      opts.root ?? fs.mkdtempSync(path.join(os.tmpdir(), `fleet-${opts.manifest.episode_id}-`));
    for (const d of ['home', 'tmp', 'ws', 'conn'])
      fs.mkdirSync(path.join(this.root, d), { recursive: true });
    const env: Record<string, string> = {
      PATH: process.env.PATH ?? '',
      HOME: path.join(this.root, 'home'),
      USERPROFILE: path.join(this.root, 'home'),
      TMPDIR: path.join(this.root, 'tmp'),
      TMP: path.join(this.root, 'tmp'),
      TEMP: path.join(this.root, 'tmp'),
    };
    if (process.platform === 'win32' && process.env.SystemRoot)
      env.SystemRoot = process.env.SystemRoot;
    this.serverEnv = env;
    const launchers = { ...DEFAULT_LAUNCHERS, ...(opts.launchers ?? {}) };
    for (const spec of this.manifest.connections_spec) {
      for (const p of spec.configured_scope) fs.mkdirSync(this.abs(p), { recursive: true });
      fs.mkdirSync(
        path.join(this.abs(spec.configured_scope[0] ?? `ws/${spec.connection_id}`), 'sub'),
        {
          recursive: true,
        },
      );
      this.conns.set(
        spec.connection_id,
        new ConnectionRuntime(spec, this, launchers[spec.server_fixture]),
      );
    }
  }

  /** Episode-relative path to absolute. */
  abs(rel: string): string {
    return path.join(this.root, ...rel.split('/'));
  }

  /** Milliseconds on the monotonic episode clock shared by every log of the run. */
  elapsedMs(): number {
    return this.msAt(process.hrtime.bigint());
  }

  /** A `process.hrtime.bigint()` reading on the episode clock. */
  msAt(ns: bigint): number {
    return Number(ns - this.t0) / 1e6;
  }

  record(
    kind: ControllerTraceEvent['kind'],
    connection_id: string | undefined,
    detail: Record<string, unknown> = {},
  ): void {
    this.detail.push({
      seq: this.detail.length + 1,
      t_ms: this.elapsedMs(),
      kind,
      ...(connection_id !== undefined ? { connection_id } : {}),
      ...detail,
    });
  }

  /** Append one `fleet-controller-event/v1` record: gap-free seq, non-decreasing t_ms. */
  emit(
    fields: Record<string, unknown> & { readonly kind: ControllerEvent['kind'] },
  ): ControllerEvent {
    const event = {
      schema: CONTROLLER_EVENT_SCHEMA,
      seq: this.hist.length + 1,
      t_ms: this.elapsedMs(),
      ...fields,
    } as unknown as ControllerEvent;
    this.hist.push(event);
    return event;
  }

  /** Record that the diagnosing arm hit its budget; later submissions do not count. */
  budgetStop(reason: string): void {
    if (this.stoppedForBudget) return;
    this.stoppedForBudget = true;
    this.emit({ kind: 'budget_stop', reason });
  }

  private syncTransients(): void {
    for (const c of this.conns.values()) {
      const fired = c
        .fixtureEvents()
        .filter((e) => e.kind === 'transient_fired' || e.kind === 'transient_cleared');
      for (const e of fired.slice(c.transientsEmitted))
        this.emit({
          kind: 'fault',
          connection_id: c.connection_id,
          fault_id: 'F6',
          phase: e.kind === 'transient_fired' ? 'fired' : 'cleared',
        });
      c.transientsEmitted = fired.length;
    }
  }

  connectionIds(): string[] {
    return [...this.conns.keys()];
  }

  connection(id: string): FleetConnectionHandle {
    const c = this.conns.get(id);
    if (!c) throw new Error(`unknown connection ${id}`);
    return c;
  }

  /** Lab truth: the controller's fixture revisions per connection. */
  revisions(): Record<string, Revisions> {
    return Object.fromEntries([...this.conns].map(([id, c]) => [id, { ...c.revisions }]));
  }

  /** The oracle's run history so far. */
  history(): readonly ControllerEvent[] {
    return [...this.hist];
  }

  /** Controller detail, in memory only. */
  trace(): readonly ControllerTraceEvent[] {
    return [...this.detail];
  }

  fixtureEvents(id: string): Record<string, unknown>[] {
    return this.conns.get(id)?.fixtureEvents() ?? [];
  }

  /** Launch every connection, apply initial faults and run the warm-up; then the episode awaits B0. */
  async start(): Promise<void> {
    this.emit({
      kind: 'episode_start',
      episode_id: this.manifest.episode_id,
      manifest_digest: this.manifest.manifest_digest,
    });
    await Promise.all(
      [...this.conns.values()].map(async (c) => {
        const out = await c.launch();
        if (!out.ok) return;
        const f = this.manifest.initial_faults.find((x) => x.connection_id === c.connection_id);
        if (f?.fault_id === 'F3') {
          const tools =
            f.change.op === 'catalog_remove_tool'
              ? c.tools.filter((t) => t !== f.change.tool_name)
              : [...c.tools, f.change.tool_name];
          const acked = await c.control(tools, f.notify);
          if (acked)
            this.emit({
              kind: 'fault',
              connection_id: c.connection_id,
              fault_id: 'F3',
              phase: 'fired',
            });
          this.record('fault_applied', c.connection_id, {
            fault_id: 'F3',
            acked,
            revisions: { ...c.revisions },
          });
        }
        await c.warmup();
      }),
    );
    this.syncTransients();
  }

  /** Mark a phase barrier; B1 applies every barrier-scheduled event, in event_id order. */
  async barrier(b: Barrier): Promise<void> {
    if (this.barriersPassed.includes(b)) throw new Error(`barrier ${b} already passed`);
    this.barriersPassed.push(b);
    this.syncTransients();
    this.emit({ kind: 'barrier', barrier: b });
    if (b === 'B1') {
      const due = this.manifest.scheduled_events
        .filter((e) => 'barrier' in e.at && e.at.barrier === 'B1')
        .sort((a, z) => (a.event_id < z.event_id ? -1 : 1));
      for (const e of due) await this.applyEvent(e);
      this.syncTransients();
    }
    for (const id of [...this.conns.keys()].sort())
      this.emit({
        kind: 'snapshot',
        barrier: b,
        connection_id: id,
        state: this.conns.get(id)!.snapshot(),
      });
  }

  /** Apply one scheduled event; the stress runner calls this at `virtual_ms`. */
  async applyEvent(e: ScheduledEvent): Promise<void> {
    const c = this.conns.get(e.connection_id);
    if (!c) throw new Error(`unknown connection ${e.connection_id}`);
    let acked = false;
    const ch = e.change;
    switch (ch.op) {
      case 'catalog_add_tool':
        acked = await c.control([...c.tools, ch.tool_name], ch.notify);
        break;
      case 'catalog_remove_tool':
        acked = await c.control(
          c.tools.filter((t) => t !== ch.tool_name),
          ch.notify,
        );
        break;
      case 'roots_set':
        acked = await c.setRoots(ch.roots);
        break;
      case 'process_restart':
        acked = (await c.restart()).ok;
        break;
      case 'protocol_set':
        c.revisions.handshake += 1;
        acked = true;
        break;
    }
    const dimension = CHANGE_DIMENSION[ch.op];
    const applied = this.emit({
      kind: 'mutation',
      event_id: e.event_id,
      connection_id: e.connection_id,
      dimension,
    });
    if (ch.op === 'catalog_add_tool') c.addedTools.push({ tool: ch.tool_name, t_ms: applied.t_ms });
    this.record('mutation_applied', e.connection_id, {
      event_id: e.event_id,
      op: ch.op,
      dimension,
      acked,
      fixture_revision_after: c.revisions[dimension],
      expected_revision_after: e.fixture_revision_after,
    });
  }

  /** Close every connection and write the run directory's controller files. Idempotent. */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await Promise.all([...this.conns.values()].map((c) => c.stop()));
    await new Promise((r) => setTimeout(r, 0));
    this.syncTransients();
    this.emit({ kind: 'episode_end' });
    const jsonl = (rows: readonly unknown[]) => rows.map((r) => `${JSON.stringify(r)}\n`).join('');
    fs.writeFileSync(path.join(this.root, RUN_FILES.events), jsonl(this.hist));
    const wireDir = path.join(this.root, RUN_FILES.wireDir);
    fs.mkdirSync(wireDir, { recursive: true });
    for (const c of this.conns.values()) {
      let text = '';
      for (let g = 1; g <= c.generation; g += 1) {
        try {
          text += fs.readFileSync(c.wireLog(g), 'utf8');
        } catch {
          // A generation that never wrote a record has no log.
        }
      }
      fs.writeFileSync(path.join(wireDir, `${c.connection_id}.jsonl`), text);
    }
    const calls = path.join(this.root, RUN_FILES.toolCalls);
    if (!fs.existsSync(calls)) fs.writeFileSync(calls, '');
  }
}
