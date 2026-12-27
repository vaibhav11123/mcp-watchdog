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
 * `FleetConnectionHandle`s. The controller's event log is lab ground truth
 * for the oracle, never shown to a diagnosing agent.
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
import type { Barrier, Dimension, FleetHost } from '../vocabulary';
import { WARMUP_CALLS } from '../scenario/generate';
import {
  REFERENCE_HOST_ID,
  ReferenceHost,
  type CallOutcome,
  type ConnectOutcome,
  type ServerLaunch,
} from './referenceHost';
import { SUPPORTED_PROTOCOL_VERSIONS, type SyntheticServerConfig } from './syntheticCore';

export const CONTROLLER_EVENTS_SCHEMA = 'fleet-controller-events/v1' as const;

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
  /** Live tier: `FLEET_FILESYSTEM_SERVER_<VERSION>` may point at an installed entry, else npx. */
  'server-filesystem': (ctx) => {
    const key = `FLEET_FILESYSTEM_SERVER_${ctx.spec.server_version.replace(/\./g, '_')}`;
    const entry = process.env[key];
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

export interface ControllerEvent {
  readonly seq: number;
  readonly t_ms: number;
  readonly kind:
    | 'episode_start'
    | 'connection_launch'
    | 'connect_result'
    | 'fault_applied'
    | 'warmup_call'
    | 'barrier'
    | 'mutation_applied'
    | 'connection_exit'
    | 'episode_end';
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
  /** Parsed wire records of every generation, oldest first. */
  wireRecords(): { readonly generation: number; readonly records: readonly WireTapRecord[] }[];
  hostCatalog(): { readonly tools: readonly string[]; readonly refreshes: number };
  probe(
    method: 'tools/list' | 'tools/call',
    params: Record<string, unknown>,
    label: string,
  ): Promise<CallOutcome>;
}

interface Options {
  readonly manifest: FleetEpisodeManifest;
  readonly repoRoot: string;
  readonly root?: string;
  readonly launchers?: Partial<Record<ServerFixture, ServerLauncher>>;
  readonly callTimeoutMs?: number;
  readonly ackTimeoutMs?: number;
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
    let n = 0;
    for (let g = 1; g <= this.generation; g += 1)
      for (const r of readJsonl(this.wireLog(g)))
        if (
          r.kind === 'stderr' &&
          String(r.line ?? r.text ?? '').includes('Updated allowed directories')
        )
          n += 1;
    return n;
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
    const host = new ReferenceHost({
      launch,
      wireLogPath: this.wireLog(this.generation),
      session: `${this.ctl.manifest.episode_id}/${this.connection_id}/g${this.generation}`,
      roots: this.roots,
      refreshOnListChanged: true,
      callTimeoutMs: this.ctl.callTimeoutMs,
    });
    this.hostSession = host;
    const generation = this.generation;
    host.start();
    void host.done.then((exit) => {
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
        this.ctl.ackTimeoutMs,
      );
    }
    this.revisions.boundary = this.adoptedRoots();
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
    await this.hostSession?.close();
    return this.launch();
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

  wireRecords(): { generation: number; records: WireTapRecord[] }[] {
    const out: { generation: number; records: WireTapRecord[] }[] = [];
    for (let g = 1; g <= this.generation; g += 1) {
      let text = '';
      try {
        text = fs.readFileSync(this.wireLog(g), 'utf8');
      } catch {
        text = '';
      }
      out.push({ generation: g, records: parseWireTapLog(text).records });
    }
    return out;
  }

  hostCatalog(): { tools: string[]; refreshes: number } {
    return {
      tools: [...(this.hostSession?.catalog ?? [])],
      refreshes: this.hostSession?.catalogRefreshes ?? 0,
    };
  }

  probe(
    method: 'tools/list' | 'tools/call',
    params: Record<string, unknown>,
    label: string,
  ): Promise<CallOutcome> {
    if (!this.hostSession || this.hostSession.exited !== null)
      return Promise.resolve({ status: 'closed' });
    return this.hostSession.probe(method, params, label);
  }
}

export class EpisodeController {
  readonly root: string;
  readonly repoRoot: string;
  readonly manifest: FleetEpisodeManifest;
  readonly callTimeoutMs: number;
  readonly ackTimeoutMs: number;
  readonly serverEnv: Readonly<Record<string, string>>;
  private readonly conns = new Map<string, ConnectionRuntime>();
  private readonly log: ControllerEvent[] = [];
  private readonly t0 = Date.now();
  private barriersPassed: Barrier[] = [];
  private closed = false;

  constructor(opts: Options) {
    const v = validateFleetEpisodeManifest(opts.manifest);
    if (!v.ok) throw new Error(`invalid manifest: ${v.errors.join('; ')}`);
    this.manifest = opts.manifest;
    this.repoRoot = opts.repoRoot;
    this.callTimeoutMs = opts.callTimeoutMs ?? 1500;
    this.ackTimeoutMs = opts.ackTimeoutMs ?? 10_000;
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

  record(
    kind: ControllerEvent['kind'],
    connection_id: string | undefined,
    detail: Record<string, unknown> = {},
  ): void {
    this.log.push({
      seq: this.log.length + 1,
      t_ms: Date.now() - this.t0,
      kind,
      ...(connection_id !== undefined ? { connection_id } : {}),
      ...detail,
    });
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

  events(): readonly ControllerEvent[] {
    return [...this.log];
  }

  fixtureEvents(id: string): Record<string, unknown>[] {
    return this.conns.get(id)?.fixtureEvents() ?? [];
  }

  /** Launch every connection, apply initial faults and run the warm-up; then the episode awaits B0. */
  async start(): Promise<void> {
    this.record('episode_start', undefined, {
      schema: CONTROLLER_EVENTS_SCHEMA,
      episode_id: this.manifest.episode_id,
      manifest_digest: this.manifest.manifest_digest,
      seed: this.manifest.seed,
      host_driver: REFERENCE_HOST_ID,
      connections: this.conns.size,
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
          this.record('fault_applied', c.connection_id, {
            fault_id: 'F3',
            acked,
            revisions: { ...c.revisions },
          });
        }
        await c.warmup();
      }),
    );
  }

  /** Mark a phase barrier; B1 applies every barrier-scheduled event, in event_id order. */
  async barrier(b: Barrier): Promise<void> {
    if (this.barriersPassed.includes(b)) throw new Error(`barrier ${b} already passed`);
    this.barriersPassed.push(b);
    this.record('barrier', undefined, { barrier: b });
    if (b !== 'B1') return;
    const due = this.manifest.scheduled_events
      .filter((e) => 'barrier' in e.at && e.at.barrier === 'B1')
      .sort((a, z) => (a.event_id < z.event_id ? -1 : 1));
    for (const e of due) await this.applyEvent(e);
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
    this.record('mutation_applied', e.connection_id, {
      event_id: e.event_id,
      op: ch.op,
      dimension,
      acked,
      fixture_revision_after: c.revisions[dimension],
      expected_revision_after: e.fixture_revision_after,
    });
  }

  /** Close every connection and write `events.jsonl`. Idempotent. */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await Promise.all(
      [...this.conns.values()].map((c) => c.hostSession?.close() ?? Promise.resolve()),
    );
    await new Promise((r) => setTimeout(r, 0));
    this.record('episode_end', undefined, { revisions: this.revisions() });
    fs.writeFileSync(
      path.join(this.root, 'events.jsonl'),
      this.log.map((e) => JSON.stringify(e)).join('\n') + '\n',
    );
  }
}
