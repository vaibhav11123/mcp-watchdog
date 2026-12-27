/**
 * Fleet Doctor recovery ablation at fleet scale (simulator tier, no LLM, no network).
 *
 *   npx tsx scripts/fleet-recovery-ablation.ts all --out <dir> [--jobs 4]
 *   npx tsx scripts/fleet-recovery-ablation.ts correctness|timing|memory|profile|summarize ...
 *
 * `all` runs the pre-registered plan (`PLAN` below) in child processes and
 * writes `summary.json` to `--out`. Correctness children run in parallel;
 * timing and profile children run one at a time so they do not share cores.
 * Heavy by design: not part of the unit suite.
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { simulator } from '../packages/reliability-bench/src/fleetDoctor/recovery';

const { SCALE_ARMS, generateSchedule, prepareSchedule, runTimed, scaleArm, verifyEngine } =
  simulator;
type ScheduleOptions = simulator.ScheduleOptions;
type TimedRun = simulator.TimedRun;

const REPO = path.resolve(__dirname, '..');
const SELF = path.join(REPO, 'scripts/fleet-recovery-ablation.ts');

/** Mirrors the pre-registration; change only with a dated deviation entry there. */
const PLAN = {
  sizes: [4, 12, 24, 48, 96],
  regimes: {
    localized: { schedules: 10_000, seedOffset: 0 },
    proportional: { schedules: 2_000, seedOffset: 50_000 },
  },
  timing: {
    schedules: 200,
    fullArmSchedules: 50,
    reps: 5,
    warmup: 20,
    warmupSeedBase: 6_000_000,
  },
  memory: { schedules: 50 },
  profile: { schedules: 100, arms: ['incremental-selective', 'full-broad'] },
  correctnessChunk: 500,
  bootstrap: { resamples: 2_000, seed: 20_261_227 },
} as const;

type Regime = keyof typeof PLAN.regimes;

function firstSeed(size: number, regime: Regime): number {
  return 7_000_000 + size * 100_000 + PLAN.regimes[regime].seedOffset;
}

function scheduleOptions(size: number, regime: Regime): ScheduleOptions {
  return regime === 'localized'
    ? { connections: size }
    : { connections: size, faults: Math.ceil(size / 4), spreadFaults: true };
}

// --- argument parsing --------------------------------------------------------

function args(argv: readonly string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) out[a.slice(2)] = 'true';
      else {
        out[a.slice(2)] = next;
        i += 1;
      }
    }
  }
  return out;
}

function num(a: Record<string, string>, key: string, fallback?: number): number {
  const v = a[key];
  if (v === undefined) {
    if (fallback === undefined) throw new Error(`--${key} is required`);
    return fallback;
  }
  return Number(v);
}

function regimeOf(a: Record<string, string>): Regime {
  const r = a.regime ?? 'localized';
  if (r !== 'localized' && r !== 'proportional') throw new Error(`unknown regime ${r}`);
  return r;
}

function writeJson(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

const clocks: simulator.Clocks = {
  wallNs: () => process.hrtime.bigint(),
  cpuUs: () => {
    const u = process.cpuUsage();
    return u.user + u.system;
  },
};

// --- child commands ----------------------------------------------------------

function correctness(a: Record<string, string>): void {
  const size = num(a, 'size');
  const regime = regimeOf(a);
  const start = num(a, 'first-seed');
  const schedules = num(a, 'schedules');
  const t0 = Date.now();
  const report = verifyEngine({
    firstSeed: start,
    schedules,
    everyInputEvery: num(a, 'every-input-every', 50),
    scheduleOptions: scheduleOptions(size, regime),
  });
  writeJson(a.out, { size, regime, wall_ms: Date.now() - t0, report });
}

function timing(a: Record<string, string>): void {
  const size = num(a, 'size');
  const regime = regimeOf(a);
  const arm = scaleArm(a.arm);
  const start = num(a, 'first-seed');
  const schedules = num(a, 'schedules');
  const warmup = num(a, 'warmup', PLAN.timing.warmup);
  const opts = scheduleOptions(size, regime);
  for (let i = 0; i < warmup; i += 1) {
    runTimed(generateSchedule(PLAN.timing.warmupSeedBase + i, opts), arm, clocks);
  }
  const runs: TimedRun[] = [];
  for (let i = 0; i < schedules; i += 1) {
    const s = generateSchedule(start + i, opts);
    runs.push(runTimed(s, arm, clocks).run);
  }
  writeJson(a.out, {
    size,
    regime,
    arm: arm.id,
    rep: num(a, 'rep', 0),
    max_rss_kb: process.resourceUsage().maxRSS,
    runs,
  });
}

const held: unknown[] = [];

/** Retained heap of the engine at its recovered state; needs `--expose-gc`. */
function memory(a: Record<string, string>): void {
  const gc = (globalThis as { gc?: () => void }).gc;
  if (!gc) throw new Error('memory needs node --expose-gc');
  const size = num(a, 'size');
  const regime = regimeOf(a);
  const arm = scaleArm(a.arm);
  const start = num(a, 'first-seed');
  const schedules = num(a, 'schedules');
  const opts = scheduleOptions(size, regime);
  const retained: number[] = [];
  for (let i = 0; i < schedules; i += 1) {
    const s = generateSchedule(start + i, opts);
    const prepared = prepareSchedule(s);
    gc();
    const before = process.memoryUsage().heapUsed;
    // Held across the second collection, so the engine counts as retained.
    held.push(runTimed(s, arm, clocks, prepared).engine);
    gc();
    retained.push(process.memoryUsage().heapUsed - before);
    held.length = 0;
  }
  writeJson(a.out, {
    size,
    regime,
    arm: arm.id,
    retained_bytes: retained,
    max_rss_kb: process.resourceUsage().maxRSS,
  });
}

// --- child process orchestration --------------------------------------------

function child(nodeFlags: readonly string[], cmd: string, extra: Record<string, string>) {
  const argv = [
    ...nodeFlags,
    '--import',
    'tsx',
    SELF,
    cmd,
    ...Object.entries(extra).flatMap(([k, v]) => [`--${k}`, v]),
  ];
  return new Promise<void>((resolve, reject) => {
    const p = spawn(process.execPath, argv, { cwd: REPO, stdio: ['ignore', 'inherit', 'pipe'] });
    let err = '';
    p.stderr.on('data', (d: Buffer) => {
      err += d.toString();
    });
    p.on('exit', (code) =>
      code === 0 ? resolve() : reject(new Error(`${cmd} ${JSON.stringify(extra)}: ${err}`)),
    );
  });
}

async function pool(jobs: number, tasks: (() => Promise<void>)[]): Promise<void> {
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(jobs, tasks.length) }, async () => {
      while (next < tasks.length) {
        const t = tasks[next];
        next += 1;
        await t();
      }
    }),
  );
}

function log(msg: string): void {
  process.stdout.write(`[${new Date().toISOString()}] ${msg}\n`);
}

async function runCorrectness(out: string, jobs: number, sizes: readonly number[]): Promise<void> {
  const tasks: (() => Promise<void>)[] = [];
  for (const size of sizes)
    for (const regime of Object.keys(PLAN.regimes) as Regime[]) {
      const total = PLAN.regimes[regime].schedules;
      for (let k = 0; k < total; k += PLAN.correctnessChunk) {
        const file = path.join(out, 'correctness', `${regime}-n${size}-${k}.json`);
        if (fs.existsSync(file)) continue;
        tasks.push(async () => {
          await child(['--max-old-space-size=3072'], 'correctness', {
            size: String(size),
            regime,
            'first-seed': String(firstSeed(size, regime) + k),
            schedules: String(Math.min(PLAN.correctnessChunk, total - k)),
            out: file,
          });
          log(`correctness ${regime} n=${size} chunk ${k} done`);
        });
      }
    }
  await pool(jobs, tasks);
}

function timingSchedules(arm: string): number {
  return arm.startsWith('full') ? PLAN.timing.fullArmSchedules : PLAN.timing.schedules;
}

async function runTiming(out: string, sizes: readonly number[]): Promise<void> {
  const tasks: (() => Promise<void>)[] = [];
  for (let rep = 0; rep < PLAN.timing.reps; rep += 1)
    for (const size of sizes)
      for (const regime of Object.keys(PLAN.regimes) as Regime[]) {
        // Arm order rotates by repetition so no arm always runs first.
        const arms = SCALE_ARMS.map((x) => x.id);
        const rotated = [...arms.slice(rep % arms.length), ...arms.slice(0, rep % arms.length)];
        for (const arm of rotated) {
          const file = path.join(out, 'timing', `${regime}-n${size}-${arm}-r${rep}.json`);
          if (fs.existsSync(file)) continue;
          tasks.push(async () => {
            await child([], 'timing', {
              size: String(size),
              regime,
              arm,
              rep: String(rep),
              'first-seed': String(firstSeed(size, regime)),
              schedules: String(timingSchedules(arm)),
              out: file,
            });
            log(`timing rep ${rep} ${regime} n=${size} ${arm} done`);
          });
        }
      }
  await pool(1, tasks);
  const mem: (() => Promise<void>)[] = [];
  for (const size of sizes)
    for (const regime of Object.keys(PLAN.regimes) as Regime[])
      for (const arm of SCALE_ARMS) {
        const file = path.join(out, 'memory', `${regime}-n${size}-${arm.id}.json`);
        if (fs.existsSync(file)) continue;
        mem.push(async () => {
          await child(['--expose-gc'], 'memory', {
            size: String(size),
            regime,
            arm: arm.id,
            'first-seed': String(firstSeed(size, regime)),
            schedules: String(PLAN.memory.schedules),
            out: file,
          });
          log(`memory ${regime} n=${size} ${arm.id} done`);
        });
      }
  await pool(1, mem);
}

async function runProfile(out: string, sizes: readonly number[]): Promise<void> {
  for (const size of sizes)
    for (const arm of PLAN.profile.arms) {
      const dir = path.join(out, 'profile', `n${size}-${arm}`);
      if (fs.existsSync(path.join(dir, 'timing.json'))) continue;
      fs.rmSync(dir, { recursive: true, force: true });
      fs.mkdirSync(dir, { recursive: true });
      await child(['--cpu-prof', `--cpu-prof-dir=${dir}`], 'timing', {
        size: String(size),
        regime: 'localized',
        arm,
        'first-seed': String(firstSeed(size, 'localized')),
        schedules: String(PLAN.profile.schedules),
        out: path.join(dir, 'timing.json'),
      });
      log(`profile n=${size} ${arm} done`);
    }
}

// --- statistics -------------------------------------------------------------

function quantile(xs: readonly number[], q: number): number {
  if (xs.length === 0) return NaN;
  const s = [...xs].sort((a, b) => a - b);
  const pos = (s.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return s[lo] + (s[hi] - s[lo]) * (pos - lo);
}

function dist(xs: readonly number[]) {
  const mean = xs.reduce((a, b) => a + b, 0) / Math.max(1, xs.length);
  return {
    n: xs.length,
    p10: quantile(xs, 0.1),
    median: quantile(xs, 0.5),
    p90: quantile(xs, 0.9),
    mean,
    max: xs.length ? Math.max(...xs) : NaN,
  };
}

function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Percentile bootstrap CI (95%) of a statistic over resampled items. */
function bootstrap(xs: readonly number[], stat: (ys: number[]) => number): [number, number] {
  if (xs.length === 0) return [NaN, NaN];
  const r = rng(PLAN.bootstrap.seed);
  const vals: number[] = [];
  for (let b = 0; b < PLAN.bootstrap.resamples; b += 1) {
    const ys = Array.from({ length: xs.length }, () => xs[Math.floor(r() * xs.length)]);
    vals.push(stat(ys));
  }
  return [quantile(vals, 0.025), quantile(vals, 0.975)];
}

const median = (ys: number[]) => quantile(ys, 0.5);

/** Least-squares slope of log(y) on log(x). */
function logSlope(points: readonly { x: number; y: number }[]): number {
  const ps = points.filter((p) => p.y > 0);
  const xs = ps.map((p) => Math.log(p.x));
  const ys = ps.map((p) => Math.log(p.y));
  const mx = xs.reduce((a, b) => a + b, 0) / xs.length;
  const my = ys.reduce((a, b) => a + b, 0) / ys.length;
  let num_ = 0;
  let den = 0;
  for (let i = 0; i < xs.length; i += 1) {
    num_ += (xs[i] - mx) * (ys[i] - my);
    den += (xs[i] - mx) ** 2;
  }
  return num_ / den;
}

function readDir<T>(dir: string): { file: string; data: T }[] {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith('.json'))
    .sort()
    .map((f) => ({ file: f, data: JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')) as T }));
}

interface CorrectnessFile {
  size: number;
  regime: Regime;
  wall_ms: number;
  report: simulator.VerificationReport;
}

function summarizeCorrectness(out: string) {
  const rows = new Map<string, CorrectnessFile[]>();
  for (const { data } of readDir<CorrectnessFile>(path.join(out, 'correctness'))) {
    const key = `${data.regime}/${data.size}`;
    rows.set(key, [...(rows.get(key) ?? []), data]);
  }
  return [...rows.entries()].map(([key, files]) => {
    const [regime, size] = key.split('/');
    const sum = (f: (r: simulator.VerificationReport) => number) =>
      files.reduce((a, x) => a + f(x.report), 0);
    const violations: Record<string, number> = {};
    for (const x of files)
      for (const [k, v] of Object.entries(x.report.violations))
        violations[k] = (violations[k] ?? 0) + (v ?? 0);
    const coverage: Record<string, number> = {};
    for (const x of files)
      for (const [k, v] of Object.entries(x.report.coverage)) coverage[k] = (coverage[k] ?? 0) + v;
    const w = (k: 'selective' | 'broad' | 'necessary', part: 'all' | 'localized') =>
      sum((r) => r.work[part][k]);
    return {
      regime,
      size: Number(size),
      schedules: sum((r) => r.schedules),
      fd_g03_violations: violations['FD-G03'] ?? 0,
      fd_g04_violations: violations['FD-G04'] ?? 0,
      violations,
      examples: files.flatMap((x) => x.report.examples).slice(0, 10),
      coverage,
      min_edge_case_coverage: Math.min(...Object.values(coverage)),
      order_checks: sum((r) => r.order_checks),
      duplicate_checks: sum((r) => r.duplicate_checks),
      below_necessary: sum((r) => r.work.below_necessary),
      reruns: {
        selective: w('selective', 'all'),
        broad: w('broad', 'all'),
        necessary: w('necessary', 'all'),
        reduction: 1 - w('selective', 'all') / Math.max(1, w('broad', 'all')),
      },
      wall_ms: files.reduce((a, x) => a + x.wall_ms, 0),
    };
  });
}

interface TimingFile {
  size: number;
  regime: Regime;
  arm: string;
  rep: number;
  max_rss_kb: number;
  runs: TimedRun[];
}

interface MemoryFile {
  size: number;
  regime: Regime;
  arm: string;
  retained_bytes: number[];
  max_rss_kb: number;
}

const engineCpuUs = (r: TimedRun) => r.ingest.cpu_us + r.recovery.cpu_us;

function summarizeTiming(out: string) {
  const files = readDir<TimingFile>(path.join(out, 'timing')).map((x) => x.data);
  const memFiles = readDir<MemoryFile>(path.join(out, 'memory')).map((x) => x.data);
  const groups = new Map<string, TimingFile[]>();
  for (const f of files) {
    const key = `${f.regime}/${f.size}/${f.arm}`;
    groups.set(key, [...(groups.get(key) ?? []), f]);
  }
  const arms = [...groups.entries()].map(([key, reps]) => {
    const [regime, size, arm] = key.split('/');
    const runs = reps.flatMap((r) => r.runs);
    const repMedian = (f: (r: TimedRun) => number) => reps.map((r) => median(r.runs.map(f)));
    const mem = memFiles.find(
      (m) => m.regime === regime && m.size === Number(size) && m.arm === arm,
    );
    return {
      regime,
      size: Number(size),
      arm,
      reps: reps.length,
      schedules_per_rep: reps[0]?.runs.length ?? 0,
      reruns: dist(reps[0]?.runs.map((r) => r.revalidations) ?? []),
      rounds: dist(reps[0]?.runs.map((r) => r.rounds) ?? []),
      inputs: dist(reps[0]?.runs.map((r) => r.inputs) ?? []),
      engine_cpu_ms: dist(runs.map((r) => engineCpuUs(r) / 1000)),
      ingest_cpu_ms: dist(runs.map((r) => r.ingest.cpu_us / 1000)),
      recovery_latency_ms: dist(runs.map((r) => r.recovery.wall_ns / 1e6)),
      recovery_cpu_ms: dist(runs.map((r) => r.recovery.cpu_us / 1000)),
      per_input_ingest_us: dist(runs.map((r) => r.ingest.wall_ns / 1000 / r.inputs)),
      rep_medians: {
        engine_cpu_ms: repMedian((r) => engineCpuUs(r) / 1000),
        recovery_latency_ms: repMedian((r) => r.recovery.wall_ns / 1e6),
      },
      work_per_input: {
        observations_recomputed: median(
          reps[0]?.runs.map((r) => r.observations_recomputed / r.inputs) ?? [],
        ),
        findings_recomputed: median(
          reps[0]?.runs.map((r) => r.findings_recomputed / r.inputs) ?? [],
        ),
        timeline_items: median(reps[0]?.runs.map((r) => r.timeline_items / r.inputs) ?? []),
      },
      max_rss_mb: dist(reps.map((r) => r.max_rss_kb / 1024)),
      retained_heap_kb: mem ? dist(mem.retained_bytes.map((b) => b / 1024)) : null,
    };
  });

  // Paired comparisons on the same seeds; repetition-level medians first, then over reps.
  const byKey = (regime: string, size: number, arm: string) =>
    groups.get(`${regime}/${size}/${arm}`) ?? [];
  const comparisons: unknown[] = [];
  const disagreements: string[] = [];
  for (const regime of Object.keys(PLAN.regimes))
    for (const size of PLAN.sizes) {
      const base = byKey(regime, size, 'incremental-selective');
      if (base.length === 0) continue;
      for (const other of ['incremental-broad', 'full-selective', 'full-broad']) {
        const reps = byKey(regime, size, other);
        if (reps.length === 0) continue;
        const ratios = (f: (r: TimedRun) => number) => {
          const perRep: number[] = [];
          const perSchedule: number[] = [];
          for (let k = 0; k < Math.min(reps.length, base.length); k += 1) {
            const sel = new Map(base[k].runs.map((r) => [r.seed, r]));
            const rs: number[] = [];
            for (const r of reps[k].runs) {
              const s = sel.get(r.seed);
              if (!s) continue;
              if (k === 0 && s.outcome !== r.outcome)
                disagreements.push(`${regime} n=${size} seed ${r.seed}: ${other} outcome differs`);
              const a = f(s);
              const b = f(r);
              if (a > 0) rs.push(b / a);
            }
            perRep.push(median(rs));
            if (k === 0) perSchedule.push(...rs);
          }
          return {
            median_over_reps: median(perRep),
            rep_min: Math.min(...perRep),
            rep_max: Math.max(...perRep),
            ci95_median_rep0: bootstrap(perSchedule, median),
          };
        };
        const rerunPairs: number[] = [];
        const sel = new Map(base[0].runs.map((r) => [r.seed, r]));
        for (const r of reps[0].runs) {
          const s = sel.get(r.seed);
          if (s && r.revalidations > 0) rerunPairs.push(1 - s.revalidations / r.revalidations);
        }
        comparisons.push({
          regime,
          size,
          versus: other,
          /** other / incremental-selective; above 1 means the selective arm is cheaper. */
          engine_cpu_ratio: ratios(engineCpuUs),
          recovery_latency_ratio: ratios((r) => r.recovery.wall_ns),
          rerun_reduction: {
            median: median(rerunPairs),
            ci95: bootstrap(rerunPairs, median),
            schedules_with_reruns: rerunPairs.length,
          },
        });
      }
    }

  const scaling: unknown[] = [];
  for (const regime of Object.keys(PLAN.regimes))
    for (const arm of SCALE_ARMS) {
      const reps = Math.max(0, ...PLAN.sizes.map((n) => byKey(regime, n, arm.id).length));
      const perRep: number[] = [];
      for (let k = 0; k < reps; k += 1) {
        const pts = PLAN.sizes.flatMap((n) => {
          const f = byKey(regime, n, arm.id)[k];
          return f ? [{ x: n, y: median(f.runs.map(engineCpuUs)) }] : [];
        });
        if (pts.length >= 3) perRep.push(logSlope(pts));
      }
      const all = (f: (r: TimedRun) => number) =>
        PLAN.sizes.flatMap((n) => {
          const rs = byKey(regime, n, arm.id).flatMap((x) => x.runs);
          return rs.length ? [{ x: n, y: median(rs.map(f)) }] : [];
        });
      scaling.push({
        regime,
        arm: arm.id,
        engine_cpu_exponent: logSlope(all(engineCpuUs)),
        engine_cpu_exponent_reps: perRep,
        per_input_ingest_exponent: logSlope(all((r) => r.ingest.wall_ns / r.inputs)),
        recovery_latency_exponent: logSlope(all((r) => r.recovery.wall_ns)),
        inputs_exponent: logSlope(all((r) => r.inputs)),
      });
    }
  return { arms, comparisons, scaling, outcome_disagreements: disagreements };
}

interface ProfileNode {
  id: number;
  callFrame: { functionName: string; url: string; lineNumber: number };
}

function summarizeProfile(out: string) {
  const root = path.join(out, 'profile');
  if (!fs.existsSync(root)) return [];
  return fs
    .readdirSync(root)
    .sort()
    .flatMap((dir) => {
      const files = fs.readdirSync(path.join(root, dir)).filter((f) => f.endsWith('.cpuprofile'));
      if (files.length === 0) return [];
      const prof = JSON.parse(fs.readFileSync(path.join(root, dir, files[0]), 'utf8')) as {
        nodes: ProfileNode[];
        samples: number[];
        timeDeltas: number[];
      };
      const byId = new Map(prof.nodes.map((n) => [n.id, n]));
      const self = new Map<string, number>();
      const files_ = new Map<string, number>();
      let total = 0;
      prof.samples.forEach((id, i) => {
        const n = byId.get(id)!;
        const dt = prof.timeDeltas[i] ?? 0;
        total += dt;
        const url = n.callFrame.url;
        const file = url.includes('/fleetDoctor/')
          ? url.slice(url.indexOf('/fleetDoctor/') + 13)
          : url === ''
            ? `(${n.callFrame.functionName || 'native'})`
            : url.includes('node_modules')
              ? 'node_modules'
              : url.startsWith('node:')
                ? 'node internals'
                : path.basename(url);
        const fn = `${file}:${n.callFrame.functionName || '(anonymous)'}:${n.callFrame.lineNumber + 1}`;
        self.set(fn, (self.get(fn) ?? 0) + dt);
        files_.set(file, (files_.get(file) ?? 0) + dt);
      });
      const engine = [...files_.entries()]
        .filter(([f]) => f.startsWith('evidenceGraph/') || /^recovery\/[a-z]+\.ts$/.test(f))
        .reduce((a, [, v]) => a + v, 0);
      const [size, ...arm] = dir.split('-');
      const share = (m: Map<string, number>, k: number) =>
        [...m.entries()]
          .sort((a, b) => b[1] - a[1])
          .slice(0, k)
          .map(([name, us]) => ({ name, ms: us / 1000, share: us / total }));
      return [
        {
          size: Number(size.slice(1)),
          arm: arm.join('-'),
          total_ms: total / 1000,
          engine_share: engine / total,
          by_file: share(files_, 12),
          top_functions: share(self, 15),
        },
      ];
    });
}

function summarize(out: string): void {
  const summary = {
    plan: PLAN,
    correctness: summarizeCorrectness(out),
    timing: summarizeTiming(out),
    profile: summarizeProfile(out),
    environment: {
      node: process.version,
      platform: `${process.platform}-${process.arch}`,
      cpus: (globalThis as { navigator?: { hardwareConcurrency?: number } }).navigator
        ?.hardwareConcurrency,
    },
  };
  writeJson(path.join(out, 'summary.json'), summary);
  log(`wrote ${path.join(out, 'summary.json')}`);
}

async function main(): Promise<void> {
  const [cmd, ...rest] = process.argv.slice(2);
  const a = args(rest);
  const sizes = a.sizes ? a.sizes.split(',').map(Number) : PLAN.sizes;
  const out = a.out ? path.resolve(a.out) : '';
  switch (cmd) {
    case 'correctness':
      return correctness(a);
    case 'timing':
      return timing(a);
    case 'memory':
      return memory(a);
    case 'run-correctness':
      return runCorrectness(out, num(a, 'jobs', 4), sizes);
    case 'run-timing':
      return runTiming(out, sizes);
    case 'run-profile':
      return runProfile(out, sizes);
    case 'summarize':
      return summarize(out);
    case 'all':
      await runCorrectness(out, num(a, 'jobs', 4), sizes);
      await runTiming(out, sizes);
      await runProfile(out, sizes);
      return summarize(out);
    default:
      throw new Error(`unknown command ${cmd ?? ''}`);
  }
}

main().catch((err: unknown) => {
  process.stderr.write(`${(err as Error).stack ?? String(err)}\n`);
  process.exit(1);
});
