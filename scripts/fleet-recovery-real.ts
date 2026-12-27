/**
 * Recovery scaling sweep on real MCP processes (development evidence): the
 * FD-05 episode controller with n fd-synthetic servers behind the wire tap,
 * the FD-07 diagnostic tool server over stdio with the D5 evidence layer,
 * and a scripted agent (no model).
 *
 *   npx tsx scripts/fleet-recovery-real.ts sweep --out <dir> [--reps 4] [--sizes 4,12]
 *   npx tsx scripts/fleet-recovery-real.ts episode --size N --affected K --rep R --out f
 *       [--arms a,b] [--profile-dir d]
 *
 * One episode = one live fleet. The agent investigates every connection
 * (`inspect_catalog`, `probe_process`) and submits one current-state finding
 * per connection, once per arm, each arm through its own tool server and
 * evidence layer. At B1, K connections drop a tool and announce it, which
 * makes exactly K of the 2n cited observations stale. After B2 each arm
 * recovers in turn (order rotated by repetition) by following
 * `revalidation_plan` through `revalidate`. Arms are paired: same processes,
 * same mutations.
 *
 * Per arm: re-runs, wall-clock recovery duration and its critical-path
 * breakdown, an independent ground-truth check (exactly the changed
 * connections lose Current) and FD-G04 (incremental views equal full
 * recomputation). Results go to `<out>/<implementation digest>/`, one file
 * per episode, so an interrupted sweep resumes and never mixes code versions.
 */

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import fs from 'node:fs';
import inspector from 'node:inspector';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { EpisodeController } from '../packages/reliability-bench/src/fleetDoctor/controller';
import {
  sealManifest,
  type ConnectionSpec,
  type FleetEpisodeManifest,
  type ScheduledEvent,
} from '../packages/reliability-bench/src/fleetDoctor';
import { mulberry32 } from '../packages/reliability-bench/src/effectiveAccess/x1/matrix';
import {
  DIAGNOSTIC_CONFIG_ENV,
  DiagnosticEngine,
  backendFromController,
  evidenceLayerFromHook,
  startDiagnosticService,
  type DiagnosticBackend,
  type EvidenceLayer,
} from '../packages/reliability-bench/src/fleetDoctor/diagnosticTools';
import { createEvidenceHook } from '../packages/reliability-bench/src/fleetDoctor/recovery';
import type { Maintenance } from '../packages/reliability-bench/src/fleetDoctor/evidenceGraph';
import { SYNTHETIC_CATALOG } from '../packages/reliability-bench/src/fleetDoctor/scenario/generate';
import { environment, implementationDigest } from './fleet-recovery-cache';

const REPO = path.resolve(__dirname, '..');
const SELF = path.join(REPO, 'scripts/fleet-recovery-real.ts');
const SERVER_MAIN = path.join(
  REPO,
  'packages/reliability-bench/src/fleetDoctor/diagnosticTools/serverMain.ts',
);

const ARMS: readonly { id: string; mode: 'selective' | 'broad'; maintenance: Maintenance }[] = [
  { id: 'incremental-selective', mode: 'selective', maintenance: 'incremental' },
  { id: 'incremental-broad', mode: 'broad', maintenance: 'incremental' },
  { id: 'full-selective', mode: 'selective', maintenance: 'full' },
  { id: 'full-broad', mode: 'broad', maintenance: 'full' },
];
type Arm = (typeof ARMS)[number];

const SWEEP = {
  sizes: [4, 12, 24, 48, 96],
  /** Share of the 2n cited observations made stale; `single` is one observation. */
  fractions: [
    { id: 'single', f: null },
    { id: '1%', f: 0.01 },
    { id: '5%', f: 0.05 },
    { id: '10%', f: 0.1 },
    { id: '25%', f: 0.25 },
    { id: '50%', f: 0.5 },
  ],
  reps: 4,
  seedBase: 30_000_000,
  maxRounds: 4,
  episodeTimeoutMs: 20 * 60_000,
};

function affectedFor(size: number, f: number | null): number {
  return f === null ? 1 : Math.min(size, Math.max(1, Math.round(f * 2 * size)));
}

/** Unique (size, affected) cells; fraction levels that round to the same count share a cell. */
function sweepCells(sizes: readonly number[]) {
  const cells = new Map<string, { size: number; affected: number; fractions: string[] }>();
  for (const size of sizes)
    for (const fr of SWEEP.fractions) {
      const affected = affectedFor(size, fr.f);
      const key = `${size}/${affected}`;
      const cell = cells.get(key) ?? { size, affected, fractions: [] };
      cell.fractions.push(fr.id);
      cells.set(key, cell);
    }
  return [...cells.values()];
}

function buildManifest(size: number, affected: number, seed: number): FleetEpisodeManifest {
  const rng = mulberry32(seed);
  const ids = Array.from({ length: size }, (_, i) => `c${String(i + 1).padStart(2, '0')}`);
  const specs: ConnectionSpec[] = ids.map((id, i) => ({
    connection_id: id,
    host: (['claude-code', 'codex', 'gemini-cli'] as const)[i % 3],
    host_version: 'pinned',
    server_fixture: 'fd-synthetic',
    server_version: 'fd-synthetic@1',
    declared_policy: { label: id, allow: [`ws/${id}`], deny: [] },
    configured_scope: [`ws/${id}`],
    initial_catalog: [...SYNTHETIC_CATALOG],
  }));
  const pool = [...ids];
  const targets = Array.from(
    { length: affected },
    () => pool.splice(Math.floor(rng() * pool.length), 1)[0],
  ).sort();
  const events: ScheduledEvent[] = targets.map((connection_id, i) => ({
    event_id: `e${String(i + 1).padStart(3, '0')}`,
    at: { barrier: 'B1' },
    connection_id,
    dimension: 'catalog',
    change: { op: 'catalog_remove_tool', tool_name: 'lookup', notify: true },
    fixture_revision_after: 2,
    affects_incidents: [],
  }));
  return sealManifest({
    schema: 'fleet-episode/v1',
    episode_id: `fleet-recovery-sweep-n${size}-k${affected}-s${seed}`,
    seed,
    split: 'development',
    scenario_family: 'dynamic-relevant',
    stratum: { topology_template: 'recovery-sweep', fault_combination: `catalog-x${affected}` },
    resource_profile: 'fixed-budget-v1',
    investigated_host_model: 'scripted',
    connections: specs.length,
    connections_spec: specs,
    initial_faults: [],
    scheduled_events: events,
    barriers: ['B0', 'B1', 'B2'],
    incident_set: [],
    expected_final_state: Object.fromEntries(
      ids.map((id) => [id, { healthy: true, incident_ids: [] as string[] }]),
    ),
    withheld_evidence: [],
    permitted_interventions: ['no_action'],
    canary: `fd-canary-recovery-sweep-${seed}`,
    oracle_version: 'fleet-oracle-v1',
  });
}

/** Newline-delimited JSON-RPC client for the stdio tool server: the scripted agent's host. */
class StdioClient {
  private next = 1;
  private readonly pending = new Map<number, (msg: Record<string, unknown>) => void>();

  constructor(readonly child: ChildProcessWithoutNullStreams) {
    readline.createInterface({ input: child.stdout }).on('line', (line) => {
      const msg = JSON.parse(line) as Record<string, unknown>;
      const resolve = this.pending.get(msg.id as number);
      if (resolve) {
        this.pending.delete(msg.id as number);
        resolve(msg);
      }
    });
  }

  request(method: string, params: Record<string, unknown> = {}) {
    const id = this.next++;
    return new Promise<Record<string, unknown>>((resolve) => {
      this.pending.set(id, resolve);
      this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  }

  async call(name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
    const msg = await this.request('tools/call', { name, arguments: args });
    const result = msg.result as { content: { text: string }[]; isError?: boolean };
    const text = result.content[0]?.text ?? '';
    if (result.isError) throw new Error(`${name} failed: ${text}`);
    return JSON.parse(text) as Record<string, unknown>;
  }
}

interface Acc {
  wall_ns: number;
  cpu_us: number;
  calls: number;
}

const acc = (): Acc => ({ wall_ns: 0, cpu_us: 0, calls: 0 });

function cpuUs(): number {
  const u = process.cpuUsage();
  return u.user + u.system;
}

function add(into: Acc, wall0: bigint, cpu0: number): void {
  into.wall_ns += Number(process.hrtime.bigint() - wall0);
  into.cpu_us += cpuUs() - cpu0;
  into.calls += 1;
}

/** Times the named methods; a promise-returning method is timed until it settles. */
function timed<T extends object>(target: T, methods: readonly string[], into: Acc): T {
  return new Proxy(target, {
    get(t, key, receiver) {
      const v = Reflect.get(t, key, receiver) as unknown;
      if (typeof v !== 'function' || !methods.includes(String(key))) return v;
      return (...a: unknown[]) => {
        const w = process.hrtime.bigint();
        const c = cpuUs();
        let out: unknown;
        try {
          out = (v as (...x: unknown[]) => unknown).apply(t, a);
        } catch (err) {
          add(into, w, c);
          throw err;
        }
        if (out instanceof Promise) return out.finally(() => add(into, w, c));
        add(into, w, c);
        return out;
      };
    },
  });
}

function delta(a: Acc, b: Acc): Acc {
  return { wall_ns: a.wall_ns - b.wall_ns, cpu_us: a.cpu_us - b.cpu_us, calls: a.calls - b.calls };
}

type Timers = Record<'layer' | 'wire' | 'process' | 'probe' | 'server', Acc>;

interface ArmRuntime {
  readonly arm: Arm;
  readonly hook: ReturnType<typeof createEvidenceHook>;
  readonly engine: DiagnosticEngine;
  readonly service: Awaited<ReturnType<typeof startDiagnosticService>>;
  readonly shim: StdioClient;
  readonly t: Timers;
}

async function startArm(ctl: EpisodeController, arm: Arm, agentDir: string): Promise<ArmRuntime> {
  const t: Timers = { layer: acc(), wire: acc(), process: acc(), probe: acc(), server: acc() };
  const hook = createEvidenceHook(arm.mode, { maintenance: arm.maintenance });
  const layer: EvidenceLayer = timed(
    evidenceLayerFromHook(hook),
    ['recordEvent', 'recordObservation', 'recordFinding', 'setEvaluationContext', 'history'],
    t.layer,
  );
  const base = backendFromController(ctl);
  const records = timed({ read: () => base.processRecords() }, ['read'], t.process);
  const backend: DiagnosticBackend = {
    ...base,
    connection: (id) => {
      const h = base.connection(id);
      return h ? timed(timed(h, ['wireRecords'], t.wire), ['probe'], t.probe) : h;
    },
    processRecords: () => records.read(),
  };
  const engine = timed(
    new DiagnosticEngine({ backend, arm: 'D5', callBudget: null, evidenceLayer: layer }),
    ['call'],
    t.server,
  );
  const service = await startDiagnosticService(engine);
  const { configPath } = service.serverConfig(agentDir, `scripted-${arm.id}`);
  const shim = new StdioClient(
    spawn(process.execPath, [path.join(REPO, 'node_modules/tsx/dist/cli.mjs'), SERVER_MAIN], {
      cwd: REPO,
      env: { ...process.env, [DIAGNOSTIC_CONFIG_ENV]: configPath },
    }),
  );
  await shim.request('initialize', { protocolVersion: '2025-06-18' });
  return { arm, hook, engine, service, shim, t };
}

async function investigate(r: ArmRuntime, ids: readonly string[]): Promise<void> {
  const findings = [];
  for (const id of ids) {
    const evidence: string[] = [];
    for (const tool of ['inspect_catalog', 'probe_process']) {
      const out = await r.shim.call(tool, { connection_id: id });
      evidence.push((out.observation as { observation_id: string }).observation_id);
    }
    findings.push({
      finding_id: `f-${id}`,
      connection_ids: [id],
      claim_kind: 'healthy',
      claim: `${id} healthy`,
      root_cause_group: `healthy-${id}`,
      evaluation_scope: 'current',
      evidence,
      state: 'Current',
      recommended_intervention: null,
    });
  }
  await r.shim.call('submit_finding', { final: false, findings });
}

/** Samples the controller process (tool server, evidence layer, wire tap) while `f` runs. */
async function withProfile<T>(dir: string | null, name: string, f: () => Promise<T>): Promise<T> {
  if (!dir) return f();
  const session = new inspector.Session();
  session.connect();
  const post = (method: string, params?: object) =>
    new Promise<unknown>((resolve, reject) =>
      session.post(method, params ?? {}, (err, res) => (err ? reject(err) : resolve(res))),
    );
  await post('Profiler.enable');
  await post('Profiler.setSamplingInterval', { interval: 100 });
  await post('Profiler.start');
  try {
    return await f();
  } finally {
    const { profile } = (await post('Profiler.stop')) as { profile: unknown };
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${name}.cpuprofile`), JSON.stringify(profile));
    session.disconnect();
  }
}

async function recover(r: ArmRuntime, changed: ReadonlySet<string>, profileDir: string | null) {
  const before = Object.fromEntries(
    Object.entries(r.t).map(([k, v]) => [k, { ...v }]),
  ) as unknown as Timers;
  const client = { history: acc(), revalidate: acc() };
  const wall0 = process.hrtime.bigint();
  const cpu0 = cpuUs();
  let rounds = 0;
  let history: Record<string, unknown> = {};
  await withProfile(profileDir, r.arm.id, async () => {
    for (;;) {
      let w = process.hrtime.bigint();
      let c = cpuUs();
      history = await r.shim.call('inspect_history', {});
      add(client.history, w, c);
      const plan = history.revalidation_plan as { observation_id: string }[];
      if (plan.length === 0 || rounds >= SWEEP.maxRounds) break;
      rounds += 1;
      for (const req of plan) {
        w = process.hrtime.bigint();
        c = cpuUs();
        await r.shim.call('revalidate', { observation_id: req.observation_id });
        add(client.revalidate, w, c);
      }
    }
  });
  const latencyNs = Number(process.hrtime.bigint() - wall0);
  const cpu = cpuUs() - cpu0;
  const d = Object.fromEntries(
    Object.entries(r.t).map(([k, v]) => [k, delta(v, before[k as keyof Timers])]),
  ) as unknown as Timers;
  const findings = history.findings as { finding_id: string; state: string; reasons: string[] }[];
  const notCurrent = new Set(
    findings.filter((f) => f.state !== 'Current').map((f) => f.finding_id.slice(2)),
  );
  const truthMismatch = [
    ...[...changed].filter((c) => !notCurrent.has(c)).map((c) => `${c} changed but Current`),
    ...[...notCurrent].filter((c) => !changed.has(c)).map((c) => `${c} unchanged but not Current`),
  ];
  const ms = (ns: number) => ns / 1e6;
  const clientMs = ms(client.history.wall_ns + client.revalidate.wall_ns);
  const serverMs = ms(d.server.wall_ns);
  return {
    arm: r.arm.id,
    recovered: (history.revalidation_plan as unknown[]).length === 0,
    rounds,
    revalidations: client.revalidate.calls,
    history_calls: client.history.calls,
    recovery_ms: ms(latencyNs),
    recovery_controller_cpu_ms: cpu / 1000,
    critical_path_ms: {
      ipc_and_shim: clientMs - serverMs,
      mcp_probe: ms(d.probe.wall_ns),
      wire_log_reads: ms(d.wire.wall_ns),
      process_records: ms(d.process.wall_ns),
      evidence_engine: ms(d.layer.wall_ns),
      tool_server_other:
        serverMs - ms(d.probe.wall_ns + d.wire.wall_ns + d.process.wall_ns + d.layer.wall_ns),
      agent_loop: ms(latencyNs) - clientMs,
    },
    counts: {
      wire_log_reads: d.wire.calls,
      process_record_reads: d.process.calls,
      engine_calls: d.layer.calls,
      probes: d.probe.calls,
    },
    per_call_ms: {
      inspect_history: ms(client.history.wall_ns) / Math.max(1, client.history.calls),
      revalidate: ms(client.revalidate.wall_ns) / Math.max(1, client.revalidate.calls),
    },
    correctness: {
      ground_truth_mismatches: truthMismatch,
      fd_g04_differences: r.hook.engine.graph.differencesFromFullRecomputation().length,
      not_current_reasons: [
        ...new Set(findings.filter((f) => f.state !== 'Current').flatMap((f) => f.reasons)),
      ],
    },
    final_states: findings.map((f) => `${f.finding_id}:${f.state}`).sort(),
    graph_stats: { ...r.hook.engine.graph.stats },
  };
}

async function episode(
  size: number,
  affected: number,
  rep: number,
  armIds: readonly string[] | null,
  profileDir: string | null,
) {
  const seed = SWEEP.seedBase + size * 1_000 + affected * 10 + rep;
  const manifest = buildManifest(size, affected, seed);
  const changed = new Set(manifest.scheduled_events.map((e) => e.connection_id));
  const ids = manifest.connections_spec.map((c) => c.connection_id);
  const chosen = ARMS.filter((a) => !armIds || armIds.includes(a.id));
  const order = chosen.map((_, i) => chosen[(i + rep) % chosen.length]);
  const t: Record<string, number> = { start: Date.now() };
  const ctl = new EpisodeController({
    manifest,
    repoRoot: REPO,
    callTimeoutMs: 30_000,
    ackTimeoutMs: 30_000,
  });
  const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-recovery-agent-'));
  const arms: ArmRuntime[] = [];
  try {
    await ctl.start();
    t.started = Date.now();
    await ctl.barrier('B0');
    for (const arm of chosen) arms.push(await startArm(ctl, arm, agentDir));
    for (const r of arms) await investigate(r, ids);
    t.investigated = Date.now();
    await ctl.barrier('B1');
    for (const r of arms) r.engine.setEvaluationContext({ stale_before_ms: ctl.elapsedMs() });
    await ctl.barrier('B2');
    for (const r of arms) r.engine.drain();
    t.b2 = Date.now();
    const results = [];
    for (const arm of order) {
      const r = arms.find((x) => x.arm.id === arm.id)!;
      results.push({ ...(await recover(r, changed, profileDir)), position: results.length });
    }
    const states = new Set(results.map((x) => x.final_states.join(',')));
    return {
      tier: 'real-process',
      implementation: implementationDigest(),
      environment: { ...environment(), cpus: os.cpus().length },
      size,
      affected,
      evidence_total: 2 * size,
      affected_share: affected / (2 * size),
      rep,
      seed,
      arm_order: order.map((a) => a.id),
      arms_agree: states.size === 1,
      arms: results.map((x) => ({ ...x, final_states: undefined })),
      startup_ms: t.started - t.start,
      investigation_ms: t.investigated - t.started,
      b1_b2_ms: t.b2 - t.investigated,
      max_rss_mb: process.resourceUsage().maxRSS / 1024,
    };
  } finally {
    for (const r of arms) {
      r.shim.child.kill();
      await r.service.close();
    }
    await ctl.close();
    fs.rmSync(agentDir, { recursive: true, force: true });
    fs.rmSync(ctl.root, { recursive: true, force: true });
  }
}

function args(argv: readonly string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 0; i < argv.length; i += 2) out[argv[i].replace(/^--/, '')] = argv[i + 1];
  return out;
}

function runChild(extra: Record<string, string>, timeoutMs: number): Promise<string | null> {
  return new Promise((resolve) => {
    const p = spawn(
      process.execPath,
      [
        '--import',
        'tsx',
        SELF,
        'episode',
        ...Object.entries(extra).flatMap(([k, v]) => [`--${k}`, v]),
      ],
      { cwd: REPO, stdio: ['ignore', 'inherit', 'pipe'] },
    );
    let err = '';
    p.stderr.on('data', (d: Buffer) => {
      err += d.toString();
    });
    const timer = setTimeout(() => p.kill('SIGKILL'), timeoutMs);
    p.on('exit', (code, signal) => {
      clearTimeout(timer);
      resolve(code === 0 ? null : `exit ${code ?? signal}: ${err.slice(-2000)}`);
    });
  });
}

async function sweep(out: string, sizes: readonly number[], reps: number): Promise<void> {
  const dir = path.join(out, implementationDigest().slice(0, 12));
  fs.mkdirSync(dir, { recursive: true });
  const failuresFile = path.join(dir, 'failures.json');
  const failures: string[] = fs.existsSync(failuresFile)
    ? (JSON.parse(fs.readFileSync(failuresFile, 'utf8')) as { failures: string[] }).failures
    : [];
  for (let rep = 0; rep < reps; rep += 1)
    for (const cell of sweepCells(sizes)) {
      const file = path.join(dir, `n${cell.size}-k${cell.affected}-r${rep}.json`);
      if (fs.existsSync(file)) continue;
      const started = Date.now();
      const err = await runChild(
        {
          size: String(cell.size),
          affected: String(cell.affected),
          rep: String(rep),
          fractions: cell.fractions.join(','),
          out: file,
        },
        SWEEP.episodeTimeoutMs,
      );
      const secs = Math.round((Date.now() - started) / 1000);
      process.stdout.write(
        `[${new Date().toISOString()}] real n=${cell.size} k=${cell.affected} rep ${rep}: ${err ?? 'ok'} (${secs} s)\n`,
      );
      if (err) {
        failures.push(`n=${cell.size} k=${cell.affected} rep ${rep}: ${err}`);
        fs.writeFileSync(failuresFile, `${JSON.stringify({ failures }, null, 2)}\n`);
      }
    }
}

async function main(): Promise<void> {
  const [cmd, ...rest] = process.argv.slice(2);
  const a = args(rest);
  if (cmd === 'episode') {
    const result = await episode(
      Number(a.size),
      Number(a.affected),
      Number(a.rep ?? 0),
      a.arms ? a.arms.split(',') : null,
      a['profile-dir'] ?? null,
    );
    const outFile = path.resolve(a.out);
    fs.mkdirSync(path.dirname(outFile), { recursive: true });
    const record = { ...result, fraction_levels: a.fractions ? a.fractions.split(',') : [] };
    fs.writeFileSync(`${outFile}.tmp`, `${JSON.stringify(record, null, 2)}\n`);
    fs.renameSync(`${outFile}.tmp`, outFile);
    return;
  }
  if (cmd === 'sweep') {
    const sizes = a.sizes ? a.sizes.split(',').map(Number) : SWEEP.sizes;
    return sweep(path.resolve(a.out), sizes, Number(a.reps ?? SWEEP.reps));
  }
  if (cmd === 'all') {
    process.stdout.write('superseded by `sweep` (see the ablation doc, Deviations)\n');
    return;
  }
  throw new Error(`unknown command ${cmd ?? ''}`);
}

main().then(
  () => process.exit(0),
  (err: unknown) => {
    process.stderr.write(`${(err as Error).stack ?? String(err)}\n`);
    process.exit(1);
  },
);
