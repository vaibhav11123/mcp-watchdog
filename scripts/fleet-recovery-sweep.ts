/**
 * Recovery scaling sweep, simulator tier (development evidence, simulator-only):
 * fleet size × affected fraction, FD-13 correctness (FD-G03, FD-G04 and every
 * other check) and revalidation work for selective recovery versus the broad
 * restart, per cell.
 *
 *   npx tsx scripts/fleet-recovery-sweep.ts run --out <dir> [--jobs 4] [--cache <dir>]
 *     [--attribution '{"undeclared":"kind_floor","barrier":"key_complete"}']
 *
 * `--attribution` runs every engine under an attribution policy under
 * evaluation (see `AttributionPolicy`); omitted, the signed protocol.
 *
 * Each 500-schedule chunk is a deterministic artifact: it is looked up in the
 * content-addressed cache before it is computed, so an interrupted sweep
 * resumes where it stopped. Runtimes are not measured here; they come from
 * real MCP processes (`fleet-recovery-real.ts sweep`).
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { simulator } from '../packages/reliability-bench/src/fleetDoctor/recovery';
import { ContentCache, implementationDigest } from './fleet-recovery-cache';

const REPO = path.resolve(__dirname, '..');
const SELF = path.join(REPO, 'scripts/fleet-recovery-sweep.ts');
const STORE_CACHE =
  '/cursor/stores/bc-cda95599-af82-4f44-993c-3ea169263997/artifacts/fleet-recovery-cache';

export const SWEEP = {
  sizes: [4, 12, 24, 48, 96],
  /** Share of connections whose state changes in the B1 window; `single` is one connection. */
  fractions: [
    { id: 'single', f: null },
    { id: '1%', f: 0.01 },
    { id: '5%', f: 0.05 },
    { id: '10%', f: 0.1 },
    { id: '25%', f: 0.25 },
    { id: '50%', f: 0.5 },
  ],
  schedules: 2_000,
  chunk: 500,
  everyInputEvery: 50,
} as const;

export function faultsFor(size: number, f: number | null): number {
  return f === null ? 1 : Math.max(1, Math.round(f * size));
}

/** Seeds are disjoint across cells and from the earlier ablation (7.0M to 16.7M). */
function firstSeed(size: number, faults: number): number {
  return 20_000_000 + size * 100_000 + faults * 2_000;
}

interface Cell {
  readonly size: number;
  readonly faults: number;
  readonly fractions: string[];
}

/** Unique (size, faults) cells; fraction levels that round to the same fault count share a cell. */
export function sweepCells(): Cell[] {
  const cells = new Map<string, Cell>();
  for (const size of SWEEP.sizes)
    for (const fr of SWEEP.fractions) {
      const faults = faultsFor(size, fr.f);
      const key = `${size}/${faults}`;
      const cell = cells.get(key) ?? { size, faults, fractions: [] };
      cell.fractions.push(fr.id);
      cells.set(key, cell);
    }
  return [...cells.values()];
}

type Attribution = NonNullable<simulator.VerifyOptions['attribution']>;

function chunkInputs(cell: Cell, k: number, attribution?: Attribution) {
  return {
    first_seed: firstSeed(cell.size, cell.faults) + k,
    schedules: Math.min(SWEEP.chunk, SWEEP.schedules - k),
    every_input_every: SWEEP.everyInputEvery,
    schedule_options: { connections: cell.size, faults: cell.faults, spreadFaults: true },
    ...(attribution !== undefined ? { attribution } : {}),
  };
}

type ChunkInputs = ReturnType<typeof chunkInputs>;

function chunk(inputsJson: string, out: string): void {
  const inputs = JSON.parse(inputsJson) as ChunkInputs;
  const report = simulator.verifyEngine({
    firstSeed: inputs.first_seed,
    schedules: inputs.schedules,
    everyInputEvery: inputs.every_input_every,
    scheduleOptions: inputs.schedule_options,
    ...('attribution' in inputs ? { attribution: inputs.attribution } : {}),
  });
  fs.writeFileSync(out, JSON.stringify(report));
}

function child(args: readonly string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const p = spawn(process.execPath, ['--import', 'tsx', SELF, ...args], {
      cwd: REPO,
      stdio: ['ignore', 'inherit', 'pipe'],
    });
    let err = '';
    p.stderr.on('data', (d: Buffer) => {
      err += d.toString();
    });
    p.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(err))));
  });
}

async function run(
  out: string,
  jobs: number,
  cacheDir: string,
  attribution?: Attribution,
): Promise<void> {
  const cache = new ContentCache(cacheDir);
  fs.mkdirSync(path.join(out, 'tmp'), { recursive: true });
  const cells = sweepCells();
  const tasks: (() => Promise<void>)[] = [];
  let computed = 0;
  for (const cell of cells)
    for (let k = 0; k < SWEEP.schedules; k += SWEEP.chunk) {
      const inputs = chunkInputs(cell, k, attribution);
      if (cache.get('sim-correctness-chunk', inputs)) continue;
      tasks.push(async () => {
        const tmp = path.join(out, 'tmp', `${cell.size}-${cell.faults}-${k}.json`);
        await child(['chunk', '--inputs', JSON.stringify(inputs), '--out', tmp]);
        cache.put('sim-correctness-chunk', inputs, JSON.parse(fs.readFileSync(tmp, 'utf8')));
        computed += 1;
        process.stdout.write(
          `[${new Date().toISOString()}] sim sweep n=${cell.size} faults=${cell.faults} chunk ${k}\n`,
        );
      });
    }
  const cachedChunks = cells.length * (SWEEP.schedules / SWEEP.chunk) - tasks.length;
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

  const rows = cells.map((cell) => {
    const reports: simulator.VerificationReport[] = [];
    for (let k = 0; k < SWEEP.schedules; k += SWEEP.chunk) {
      reports.push(
        cache.get<simulator.VerificationReport>(
          'sim-correctness-chunk',
          chunkInputs(cell, k, attribution),
        )!.result,
      );
    }
    const sum = (f: (r: simulator.VerificationReport) => number) =>
      reports.reduce((a, r) => a + f(r), 0);
    const violations: Record<string, number> = {};
    for (const r of reports)
      for (const [k, v] of Object.entries(r.violations))
        violations[k] = (violations[k] ?? 0) + (v ?? 0);
    const coverage: Record<string, number> = {};
    for (const r of reports)
      for (const [k, v] of Object.entries(r.coverage)) coverage[k] = (coverage[k] ?? 0) + v;
    const selective = sum((r) => r.work.all.selective);
    const broad = sum((r) => r.work.all.broad);
    const necessary = sum((r) => r.work.all.necessary);
    return {
      size: cell.size,
      faults: cell.faults,
      fraction_levels: cell.fractions,
      affected_connection_share: cell.faults / cell.size,
      schedules: sum((r) => r.schedules),
      fd_g03: violations['FD-G03'] ?? 0,
      fd_g04: violations['FD-G04'] ?? 0,
      violations,
      examples: reports.flatMap((r) => r.examples).slice(0, 5),
      coverage,
      below_necessary: sum((r) => r.work.below_necessary),
      reruns: { selective, broad, necessary },
      /** Oracle-minimal re-runs over the broad restart's: the affected share of cited evidence. */
      affected_evidence_share: broad === 0 ? 0 : necessary / broad,
      work_ratio_broad_over_selective: selective === 0 ? null : broad / selective,
      selective_over_necessary: necessary === 0 ? null : selective / necessary,
    };
  });
  const summary = {
    tier: 'simulator-only',
    implementation: implementationDigest(),
    attribution: attribution ?? null,
    cache: { dir: cacheDir, cached_chunks: cachedChunks, computed_chunks: computed },
    sweep: SWEEP,
    rows,
  };
  fs.writeFileSync(path.join(out, 'sim-sweep.json'), `${JSON.stringify(summary, null, 2)}\n`);
  process.stdout.write(`wrote ${path.join(out, 'sim-sweep.json')}\n`);
}

function arg(argv: readonly string[], key: string): string | undefined {
  const i = argv.indexOf(`--${key}`);
  return i >= 0 ? argv[i + 1] : undefined;
}

async function main(): Promise<void> {
  const [cmd, ...rest] = process.argv.slice(2);
  if (cmd === 'chunk') return chunk(arg(rest, 'inputs')!, arg(rest, 'out')!);
  if (cmd === 'run')
    return run(
      path.resolve(arg(rest, 'out') ?? 'fleet-sweep'),
      Number(arg(rest, 'jobs') ?? 4),
      arg(rest, 'cache') ?? STORE_CACHE,
      arg(rest, 'attribution') !== undefined
        ? (JSON.parse(arg(rest, 'attribution')!) as Attribution)
        : undefined,
    );
  throw new Error(`unknown command ${cmd ?? ''}`);
}

main().catch((err: unknown) => {
  process.stderr.write(`${(err as Error).stack ?? String(err)}\n`);
  process.exit(1);
});
