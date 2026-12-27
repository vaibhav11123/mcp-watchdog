/**
 * Fleet Doctor recovery ablation on the real path: the FD-05 episode
 * controller with fd-synthetic servers behind the wire tap, the FD-07
 * diagnostic tool server over stdio with the D5 evidence layer, and a
 * scripted agent (no model). Selective and broad recovery run the same
 * sealed manifest in separate episodes.
 *
 *   npx tsx scripts/fleet-recovery-real.ts all --out <dir> [--sizes 4,12,24,48,96]
 *   npx tsx scripts/fleet-recovery-real.ts episode --size N --mode selective|broad --seed S --out f
 *
 * Each episode runs in its own process, so its peak RSS is its own. Heavy by
 * design: not part of the unit suite.
 */

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import fs from 'node:fs';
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
import {
  createEvidenceHook,
  type RecoveryMode,
} from '../packages/reliability-bench/src/fleetDoctor/recovery';
import { SYNTHETIC_CATALOG } from '../packages/reliability-bench/src/fleetDoctor/scenario/generate';

const REPO = path.resolve(__dirname, '..');
const SELF = path.join(REPO, 'scripts/fleet-recovery-real.ts');
const SERVER_MAIN = path.join(
  REPO,
  'packages/reliability-bench/src/fleetDoctor/diagnosticTools/serverMain.ts',
);

/** Mirrors the pre-registration; change only with a dated deviation entry there. */
const PLAN = {
  sizes: [4, 12, 24, 48, 96],
  modes: ['selective', 'broad'] as RecoveryMode[],
  reps: 5,
  seedBase: 9_000_000,
  maxRounds: 4,
  /** An episode that has not recovered by then is recorded as infeasible at its size. */
  episodeTimeoutMs: 15 * 60_000,
};

/**
 * N fd-synthetic connections, all healthy at B0. At B1 two of them change:
 * one drops `lookup` and announces it, one restarts.
 */
function buildManifest(size: number, seed: number): FleetEpisodeManifest {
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
  const take = () => pool.splice(Math.floor(rng() * pool.length), 1)[0];
  const catalogTarget = take();
  const restartTarget = take();
  const events: ScheduledEvent[] = [
    {
      event_id: 'e1',
      at: { barrier: 'B1' },
      connection_id: catalogTarget,
      dimension: 'catalog',
      change: { op: 'catalog_remove_tool', tool_name: 'lookup', notify: true },
      fixture_revision_after: 2,
      affects_incidents: [],
    },
    {
      event_id: 'e2',
      at: { barrier: 'B1' },
      connection_id: restartTarget,
      dimension: 'process',
      change: { op: 'process_restart' },
      fixture_revision_after: 2,
      affects_incidents: [],
    },
  ];
  return sealManifest({
    schema: 'fleet-episode/v1',
    episode_id: `fleet-recovery-real-n${size}-s${seed}`,
    seed,
    split: 'development',
    scenario_family: 'dynamic-relevant',
    stratum: { topology_template: 'recovery-ablation', fault_combination: 'localized-2' },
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
    canary: `fd-canary-recovery-ablation-${seed}`,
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

/** Wraps the named synchronous methods so their time adds up in `into`. */
function timed<T extends object>(target: T, methods: readonly string[], into: Acc): T {
  return new Proxy(target, {
    get(t, key, receiver) {
      const v = Reflect.get(t, key, receiver) as unknown;
      if (typeof v !== 'function' || !methods.includes(String(key))) return v;
      return (...a: unknown[]) => {
        const w = process.hrtime.bigint();
        const c = cpuUs();
        try {
          return (v as (...x: unknown[]) => unknown).apply(t, a);
        } finally {
          into.wall_ns += Number(process.hrtime.bigint() - w);
          into.cpu_us += cpuUs() - c;
          into.calls += 1;
        }
      };
    },
  });
}

function snapshot(a: Acc): Acc {
  return { ...a };
}

function delta(a: Acc, b: Acc): Acc {
  return { wall_ns: a.wall_ns - b.wall_ns, cpu_us: a.cpu_us - b.cpu_us, calls: a.calls - b.calls };
}

async function episode(size: number, mode: RecoveryMode, seed: number): Promise<unknown> {
  const manifest = buildManifest(size, seed);
  const t = { start: Date.now() } as Record<string, number>;
  const ctl = new EpisodeController({
    manifest,
    repoRoot: REPO,
    callTimeoutMs: 20_000,
    ackTimeoutMs: 20_000,
  });
  const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-recovery-agent-'));
  let shim: StdioClient | null = null;
  let service: Awaited<ReturnType<typeof startDiagnosticService>> | null = null;
  try {
    await ctl.start();
    t.started = Date.now();
    await ctl.barrier('B0');
    const engineTime = acc();
    const wireTime = acc();
    const hook = createEvidenceHook(mode);
    const layer: EvidenceLayer = timed(
      evidenceLayerFromHook(hook),
      ['recordEvent', 'recordObservation', 'recordFinding', 'setEvaluationContext', 'history'],
      engineTime,
    );
    const base = backendFromController(ctl);
    const backend: DiagnosticBackend = {
      ...base,
      connection: (id) => {
        const h = base.connection(id);
        return h ? timed(h, ['wireRecords'], wireTime) : h;
      },
      processRecords: () => base.processRecords(),
    };
    const engine = new DiagnosticEngine({
      backend,
      arm: 'D5',
      callBudget: null,
      evidenceLayer: layer,
    });
    service = await startDiagnosticService(engine);
    const { configPath } = service.serverConfig(agentDir, 'scripted');
    shim = new StdioClient(
      spawn(process.execPath, [path.join(REPO, 'node_modules/tsx/dist/cli.mjs'), SERVER_MAIN], {
        cwd: REPO,
        env: { ...process.env, [DIAGNOSTIC_CONFIG_ENV]: configPath },
      }),
    );
    await shim.request('initialize', { protocolVersion: '2025-06-18' });

    // Investigation: catalog and process for every connection, one healthy finding each.
    const ids = manifest.connections_spec.map((c) => c.connection_id);
    const findings = [];
    for (const id of ids) {
      const evidence: string[] = [];
      for (const tool of ['inspect_catalog', 'probe_process']) {
        const out = await shim.call(tool, { connection_id: id });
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
    await shim.call('submit_finding', { final: false, findings });
    t.investigated = Date.now();

    await ctl.barrier('B1');
    engine.setEvaluationContext({ stale_before_ms: ctl.elapsedMs() });
    await ctl.barrier('B2');
    engine.drain();

    // Recovery: follow the layer's revalidation plan through `revalidate` until it is empty.
    const e0 = snapshot(engineTime);
    const w0 = snapshot(wireTime);
    const cpu0 = cpuUs();
    const wall0 = process.hrtime.bigint();
    let rounds = 0;
    let revalidations = 0;
    let historyCalls = 0;
    let history: Record<string, unknown> = {};
    for (;;) {
      history = await shim.call('inspect_history', {});
      historyCalls += 1;
      const plan = history.revalidation_plan as { observation_id: string }[];
      if (plan.length === 0 || rounds >= PLAN.maxRounds) break;
      rounds += 1;
      for (const r of plan) {
        await shim.call('revalidate', { observation_id: r.observation_id });
        revalidations += 1;
      }
    }
    const latencyNs = Number(process.hrtime.bigint() - wall0);
    const recoveryCpu = cpuUs() - cpu0;
    const finalFindings = history.findings as {
      finding_id: string;
      state: string;
      reasons: string[];
    }[];
    const states = finalFindings.map((f) => `${f.finding_id}:${f.state}`).sort();
    const recovered = (history.revalidation_plan as unknown[]).length === 0;
    return {
      size,
      mode,
      seed,
      recovered,
      rounds,
      revalidations,
      history_calls: historyCalls,
      recovery_latency_ms: latencyNs / 1e6,
      recovery_controller_cpu_ms: recoveryCpu / 1000,
      recovery_engine: delta(engineTime, e0),
      recovery_wire_reads: delta(wireTime, w0),
      engine_total: engineTime,
      wire_reads_total: wireTime,
      hook_stats: { ...hook.engine.stats },
      graph_stats: { ...hook.engine.graph.stats },
      observations: hook.engine.graph.observations().length,
      final_states: states,
      not_current: finalFindings
        .filter((f) => f.state !== 'Current')
        .map((f) => `${f.finding_id}:${f.state}:${f.reasons.join(',')}`)
        .sort(),
      startup_ms: t.started - t.start,
      investigation_ms: t.investigated - t.started,
      max_rss_mb: process.resourceUsage().maxRSS / 1024,
      changed: manifest.scheduled_events.map((e) => `${e.connection_id}:${e.change.op}`),
    };
  } finally {
    shim?.child.kill();
    await service?.close();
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
      ['--import', 'tsx', SELF, 'episode', ...Object.entries(extra).flat().map(String)],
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

async function all(out: string, sizes: readonly number[]): Promise<void> {
  fs.mkdirSync(out, { recursive: true });
  const failures: string[] = [];
  const infeasible = new Set<number>();
  for (let rep = 0; rep < PLAN.reps; rep += 1)
    for (const size of sizes) {
      if (infeasible.has(size)) continue;
      const modes = rep % 2 === 0 ? PLAN.modes : [...PLAN.modes].reverse();
      for (const mode of modes) {
        const file = path.join(out, `n${size}-${mode}-r${rep}.json`);
        if (fs.existsSync(file)) continue;
        const seed = PLAN.seedBase + size * 100 + rep;
        const err = await runChild(
          { '--size': String(size), '--mode': mode, '--seed': String(seed), '--out': file },
          PLAN.episodeTimeoutMs,
        );
        process.stdout.write(
          `[${new Date().toISOString()}] real n=${size} ${mode} rep ${rep}: ${err ?? 'ok'}\n`,
        );
        if (err) {
          failures.push(`n=${size} ${mode} rep ${rep}: ${err}`);
          infeasible.add(size);
          break;
        }
      }
    }
  fs.writeFileSync(
    path.join(out, 'failures.json'),
    `${JSON.stringify({ failures, infeasible: [...infeasible] }, null, 2)}\n`,
  );
}

async function main(): Promise<void> {
  const [cmd, ...rest] = process.argv.slice(2);
  const a = args(rest);
  if (cmd === 'episode') {
    const result = await episode(Number(a.size), a.mode as RecoveryMode, Number(a.seed));
    fs.mkdirSync(path.dirname(a.out), { recursive: true });
    fs.writeFileSync(a.out, `${JSON.stringify(result, null, 2)}\n`);
    return;
  }
  if (cmd === 'all') {
    const sizes = a.sizes ? a.sizes.split(',').map(Number) : PLAN.sizes;
    return all(path.resolve(a.out), sizes);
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
