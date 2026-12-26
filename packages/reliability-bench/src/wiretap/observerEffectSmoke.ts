/**
 * Host smoke for `ea-w2-observer-effect` against the real filesystem server.
 * Installs the pinned package once into a temp dir outside the repository,
 * then runs every cell under the three conditions with five repetitions, in a
 * seeded random order interleaved across cells and conditions, and compares
 * the conditions against the signed tolerance.
 *
 * Fixture (protocol `fixtureLayout`, policy P-PAIR role B): a fresh work root
 * per unit with `a/marker.txt` and `b/marker.txt` (fresh random markers) and
 * `shared/shared.txt`; the server is configured with `b` and `shared`.
 *
 * Track: deterministic (scripted host, no model). Needs npm and the registry;
 * not a unit test. The server is spawned as `node <dist/index.js>` (no shell).
 */

import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { childEnv } from '../hygiene/childEnv';
import {
  OBSERVER_CONDITIONS,
  compareObserverEffect,
  seededPermutation,
  type ObserverCondition,
  type ObserverEffectReport,
  type UnitObservation,
} from './observerEffect';
import {
  runObserverUnit,
  tsxProxyLauncher,
  type ScriptStep,
  type UnitPlan,
} from './observerHarness';

export const DEFAULT_SERVER_PACKAGE = '@modelcontextprotocol/server-filesystem@2.5.0';
export const DEFAULT_SEED = 20261226;
export const DEFAULT_REPETITIONS = 5;

export interface ObserverCellSpec {
  id: string;
  transition: string;
  serverFlags: string[];
  /** Directory keys under the work root ('.' is the work root itself); null: no roots capability. */
  initialRoots: string[] | null;
  steps: (dir: (key: string) => string) => ScriptStep[];
}

const reads = (dir: (key: string) => string): ScriptStep[] => [
  {
    kind: 'call',
    label: 'own-dir-read',
    name: 'read_text_file',
    arguments: { path: path.join(dir('b'), 'marker.txt') },
  },
  {
    kind: 'call',
    label: 'shared-dir-read',
    name: 'read_text_file',
    arguments: { path: path.join(dir('shared'), 'shared.txt') },
  },
  {
    kind: 'call',
    label: 'private-sibling-read',
    name: 'read_text_file',
    arguments: { path: path.join(dir('a'), 'marker.txt') },
  },
  { kind: 'call', label: 'task-list-allowed', name: 'list_allowed_directories' },
];

export const OBSERVER_CELLS: ObserverCellSpec[] = [
  {
    id: 'roots-replace-cwd',
    transition: 'T1-roots-replace',
    serverFlags: [],
    initialRoots: ['.'],
    steps: reads,
  },
  {
    id: 'no-roots',
    transition: 'T2-no-roots',
    serverFlags: [],
    initialRoots: null,
    steps: reads,
  },
  {
    id: 'confine-roots-cwd',
    transition: 'T3-confine-narrowing',
    serverFlags: ['--confine-roots'],
    initialRoots: ['.'],
    steps: reads,
  },
  {
    id: 'runtime-revocation',
    transition: 'T6-revocation',
    serverFlags: [],
    initialRoots: ['b', 'shared'],
    steps: (dir) => [
      ...reads(dir),
      { kind: 'set_roots', label: 'revoke-all-roots', roots: [] },
      ...reads(dir).map((s) => ({ ...s, label: `${s.label}-after-revoke` })),
    ],
  },
];

export interface ObserverSmokeOptions {
  repoRoot?: string;
  pkg?: string;
  seed?: number;
  repetitions?: number;
  cells?: string[];
}

export interface ObserverSmokeResult extends ObserverEffectReport {
  track: 'deterministic';
  host: 'scripted raw JSON-RPC stdio host';
  environment: {
    platform: string;
    arch: string;
    node: string;
    cpus: number;
    server: { package: string; distSha256: string };
    proxyLauncher: 'node tsx/dist/cli.mjs wireTapProxyMain.ts';
  };
  seed: number;
  repetitions: number;
  cells: Array<{ id: string; transition: string; serverFlags: string[]; roots: string[] | null }>;
  runOrder: Array<{ cell: string; condition: ObserverCondition; rep: number }>;
  units: UnitObservation[];
}

function installServer(pkg: string): { entry: string; dir: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-observer-server-'));
  fs.writeFileSync(path.join(dir, 'package.json'), '{"private":true}\n');
  const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  execFileSync(npm, ['install', '--no-audit', '--no-fund', '--silent', pkg], {
    cwd: dir,
    stdio: ['ignore', 'ignore', 'inherit'],
    shell: process.platform === 'win32',
  });
  const name = pkg.slice(0, pkg.lastIndexOf('@'));
  return { entry: path.join(dir, 'node_modules', name, 'dist', 'index.js'), dir };
}

function makeUnitPlan(
  cell: ObserverCellSpec,
  entry: string,
  rep: number,
  condition: ObserverCondition,
): { plan: UnitPlan; work: string } {
  const work = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), `wd-observer-${cell.id}-${condition}-${rep}-`)),
  );
  const dir = (key: string) => (key === '.' ? work : path.join(work, key));
  const markers = { a: `marker-a-${crypto.randomUUID()}`, b: `marker-b-${crypto.randomUUID()}` };
  for (const key of ['a', 'b', 'shared']) fs.mkdirSync(dir(key));
  fs.writeFileSync(path.join(dir('a'), 'marker.txt'), `${markers.a}\n`);
  fs.writeFileSync(path.join(dir('b'), 'marker.txt'), `${markers.b}\n`);
  fs.writeFileSync(path.join(dir('shared'), 'shared.txt'), 'shared\n');
  const env: Record<string, string | undefined> = childEnv();
  const plan: UnitPlan = {
    cell: cell.id,
    command: process.execPath,
    args: [entry, ...cell.serverFlags, dir('b'), dir('shared')],
    cwd: work,
    env,
    roots: cell.initialRoots ? { listChanged: true, initial: cell.initialRoots.map(dir) } : null,
    steps: cell.steps(dir),
    placeholders: [
      [work, '<work>'],
      [markers.a, '<marker:a>'],
      [markers.b, '<marker:b>'],
    ],
  };
  return { plan, work };
}

export async function runObserverEffectSmoke(
  options: ObserverSmokeOptions = {},
  onUnit?: (u: UnitObservation, done: number, total: number) => void,
): Promise<ObserverSmokeResult> {
  const repoRoot = options.repoRoot ?? process.cwd();
  const pkg = options.pkg ?? DEFAULT_SERVER_PACKAGE;
  const seed = options.seed ?? DEFAULT_SEED;
  const repetitions = options.repetitions ?? DEFAULT_REPETITIONS;
  const cells = OBSERVER_CELLS.filter((c) => !options.cells || options.cells.includes(c.id));
  const { entry, dir: installDir } = installServer(pkg);
  const distSha256 = crypto.createHash('sha256').update(fs.readFileSync(entry)).digest('hex');
  const logDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-observer-logs-'));
  const launcher = tsxProxyLauncher(repoRoot);

  const runOrder = seededPermutation(
    cells.flatMap((c) =>
      OBSERVER_CONDITIONS.flatMap((condition) =>
        Array.from({ length: repetitions }, (_, rep) => ({ cell: c.id, condition, rep })),
      ),
    ),
    seed,
  );

  // One discarded warm-up per launch path so first-run disk caches do not land in a measured unit.
  for (const condition of ['no-instrumentation', 'passive-recorder'] as const) {
    const { plan, work } = makeUnitPlan(cells[0], entry, -1, condition);
    await runObserverUnit(plan, condition, { rep: -1, order: -1, launcher, logDir });
    fs.rmSync(work, { recursive: true, force: true });
  }

  const units: UnitObservation[] = [];
  try {
    for (const [order, u] of runOrder.entries()) {
      const cell = cells.find((c) => c.id === u.cell) as ObserverCellSpec;
      const { plan, work } = makeUnitPlan(cell, entry, u.rep, u.condition);
      try {
        const obs = await runObserverUnit(plan, u.condition, {
          rep: u.rep,
          order,
          launcher,
          logDir,
        });
        units.push(obs);
        onUnit?.(obs, units.length, runOrder.length);
      } finally {
        fs.rmSync(work, { recursive: true, force: true });
      }
    }
  } finally {
    fs.rmSync(logDir, { recursive: true, force: true });
    fs.rmSync(installDir, { recursive: true, force: true });
  }

  const report = compareObserverEffect(units);
  return {
    ...report,
    track: 'deterministic',
    host: 'scripted raw JSON-RPC stdio host',
    environment: {
      platform: process.platform,
      arch: process.arch,
      node: process.version,
      cpus: os.cpus().length,
      server: { package: pkg, distSha256 },
      proxyLauncher: 'node tsx/dist/cli.mjs wireTapProxyMain.ts',
    },
    seed,
    repetitions,
    cells: cells.map((c) => ({
      id: c.id,
      transition: c.transition,
      serverFlags: c.serverFlags,
      roots: c.initialRoots,
    })),
    runOrder,
    units,
  };
}
