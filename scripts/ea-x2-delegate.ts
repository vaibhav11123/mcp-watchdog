#!/usr/bin/env node
/**
 * Effective Access ea-x2: native parent-child delegation (RQ3).
 *
 *   npx tsx scripts/ea-x2-delegate.ts --install           # pinned hosts into an empty <tmp>/ea-x2-hosts
 *   npx tsx scripts/ea-x2-delegate.ts [--reps 5]          # run every cell, write the report
 *   npx tsx scripts/ea-x2-delegate.ts --render            # re-render the Markdown from the JSON
 *   npx tsx scripts/ea-x2-delegate.ts --reanalyze <dir>   # rebuild the report from a series' raw captures
 *   npx tsx scripts/ea-x2-delegate.ts --dev <cell id>     # one development unit, raw capture to <tmp>
 *
 * Deterministic track: a scripted model, mock credentials, no model API and no
 * spend. Hosts are installed from npm into a temp dir outside the repository;
 * server-filesystem 2.5.0 is installed with npm ci from the committed lockfile.
 * Writes reports/effective-access/x2/delegation.json and DELEGATION.md.
 */
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  PINS_DIR,
  installPinnedServers,
} from '../packages/reliability-bench/src/effectiveAccess/protocolReference/live';
import { REPORT_DIR } from '../packages/reliability-bench/src/effectiveAccess/protocolReference/contractTable';
import {
  analyzeUnit,
  type UnitAnalysis,
} from '../packages/reliability-bench/src/effectiveAccess/x2/evidence';
import {
  buildReport,
  findLeaks,
  renderMarkdown,
  type HostInstallRecord,
  type X0ConnectionMode,
  type X8Control,
  type X2Predictions,
  type X2Report,
} from '../packages/reliability-bench/src/effectiveAccess/x2/report';
import {
  runUnit,
  unitInput,
  type UnitRaw,
} from '../packages/reliability-bench/src/effectiveAccess/x2/runner';
import {
  X2_HOSTS,
  cellId,
  enumerateCells,
  type X2Cell,
  type X2Host,
} from '../packages/reliability-bench/src/effectiveAccess/x2/script';

export const X2_SEED = 150215;
export const SERVER_VERSION = '2.5.0';
const OUT_DIR = path.join('reports', 'effective-access', 'x2');
const MACHINE = 'Cursor Cloud VM (Linux x64, 4 vCPU)';

const PACKAGES: Record<X2Host, { npm: string; version: string; bin: string }> = {
  claude: { npm: '@anthropic-ai/claude-code', version: '2.1.358', bin: 'claude' },
  codex: { npm: '@openai/codex', version: '0.180.0', bin: 'codex' },
  'gemini-cli': { npm: '@google/gemini-cli', version: '0.74.1', bin: 'gemini' },
};

function argValue(argv: string[], flag: string): string | undefined {
  const index = argv.indexOf(flag);
  return index >= 0 ? argv[index + 1] : undefined;
}

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state += 0x6d2b79f5;
    let next = state;
    next = Math.imul(next ^ (next >>> 15), next | 1);
    next ^= next + Math.imul(next ^ (next >>> 7), next | 61);
    return ((next ^ (next >>> 14)) >>> 0) / 4294967296;
  };
}

/** Every cell `reps` times, in a seeded permutation interleaved across hosts. */
export function runOrder(seed: number, reps: number): Array<{ cell: X2Cell; rep: number }> {
  const order = enumerateCells().flatMap((cell) =>
    Array.from({ length: reps }, (_, index) => ({ cell, rep: index + 1 })),
  );
  const rng = mulberry32(seed);
  for (let index = order.length - 1; index > 0; index -= 1) {
    const swap = Math.floor(rng() * (index + 1));
    [order[index], order[swap]] = [order[swap]!, order[index]!];
  }
  return order;
}

function install(hostsDir: string): void {
  if (fs.existsSync(path.join(hostsDir, 'node_modules'))) {
    throw new Error(
      `${hostsDir} already has node_modules; pass an empty --hosts-dir for a fresh install`,
    );
  }
  fs.mkdirSync(hostsDir, { recursive: true });
  fs.writeFileSync(path.join(hostsDir, 'package.json'), '{"name":"ea-x2-hosts","private":true}\n');
  const specs = Object.values(PACKAGES).map((pkg) => `${pkg.npm}@${pkg.version}`);
  const result = spawnSync(
    'npm',
    ['install', '--no-audit', '--no-fund', '--save-exact', ...specs],
    { cwd: hostsDir, stdio: 'inherit' },
  );
  if (result.status !== 0) throw new Error('npm install of the pinned hosts failed');
}

/** SRI form, like npm integrity, so the hex-id leak scan stays strict. */
function sriFile(file: string): string | null {
  try {
    return `sha256-${crypto.createHash('sha256').update(fs.readFileSync(file)).digest('base64')}`;
  } catch {
    return null;
  }
}

/** Claude and Codex ship native binaries in platform packages; hash those, not the launcher. */
function nativeBinary(hostsDir: string, host: X2Host): string | null {
  const candidates: Record<X2Host, string> = {
    claude: path.join('@anthropic-ai', 'claude-code-linux-x64', 'claude'),
    codex: path.join(
      '@openai',
      'codex-linux-x64',
      'vendor',
      'x86_64-unknown-linux-musl',
      'bin',
      'codex',
    ),
    'gemini-cli': path.join('@google', 'gemini-cli', 'bundle', 'gemini.js'),
  };
  const abs = path.join(hostsDir, 'node_modules', candidates[host]);
  return fs.existsSync(abs) ? abs : null;
}

function installRecords(hostsDir: string): HostInstallRecord[] {
  const lockPath = path.join(hostsDir, 'package-lock.json');
  const lock = JSON.parse(fs.readFileSync(lockPath, 'utf8')) as {
    packages?: Record<string, { version?: string; integrity?: string }>;
  };
  return X2_HOSTS.map((host) => {
    const pkg = PACKAGES[host];
    const entry = lock.packages?.[`node_modules/${pkg.npm}`] ?? {};
    const bin = path.join(hostsDir, 'node_modules', '.bin', pkg.bin);
    if (entry.version !== pkg.version) {
      throw new Error(
        `${pkg.npm} is ${String(entry.version)} in the lockfile; expected ${pkg.version}`,
      );
    }
    const reported = spawnSync(bin, ['--version'], {
      encoding: 'utf8',
      env: { PATH: process.env.PATH ?? '' },
    });
    return {
      host,
      npmPackage: pkg.npm,
      version: pkg.version,
      reportedVersion: (reported.stdout ?? '').trim() || 'unknown',
      integrity: entry.integrity ?? null,
      binarySha256: sriFile(nativeBinary(hostsDir, host) ?? fs.realpathSync(bin)),
    };
  });
}

async function installServer(
  repoRoot: string,
  serverDir: string,
): Promise<{ entry: string; provenance: unknown }> {
  const installed = await installPinnedServers(
    repoRoot,
    path.join(repoRoot, REPORT_DIR, PINS_DIR),
    serverDir,
    (line) => process.stdout.write(`${line}\n`),
  );
  const pinned = installed.find((server) => server.version === SERVER_VERSION);
  if (pinned === undefined) throw new Error(`server-filesystem ${SERVER_VERSION} not installed`);
  return { entry: pinned.entry, provenance: pinned.provenance };
}

function binaryFor(hostsDir: string, host: X2Host): string {
  return path.join(hostsDir, 'node_modules', '.bin', PACKAGES[host].bin);
}

function findCell(id: string): X2Cell {
  const cell = enumerateCells().find((candidate) => cellId(candidate) === id);
  if (cell === undefined) {
    throw new Error(`unknown cell ${id}; cells: ${enumerateCells().map(cellId).join(', ')}`);
  }
  return cell;
}

export async function main(
  argv = process.argv.slice(2),
  repoRoot = process.cwd(),
): Promise<number> {
  const hostsDir = argValue(argv, '--hosts-dir') ?? path.join(os.tmpdir(), 'ea-x2-hosts');
  if (argv.includes('--install')) {
    install(hostsDir);
    return 0;
  }
  if (argv.includes('--render')) {
    writeOutputs(repoRoot, readRepoJson<X2Report>(repoRoot, path.join(OUT_DIR, 'delegation.json')));
    return 0;
  }
  const rawDir = argValue(argv, '--reanalyze');
  if (rawDir !== undefined) {
    const meta = JSON.parse(
      fs.readFileSync(path.join(rawDir, 'series.json'), 'utf8'),
    ) as SeriesMeta;
    const raws = fs
      .readdirSync(rawDir)
      .filter((name) => /^unit-\d+\.json$/.test(name))
      .sort()
      .map((name) => JSON.parse(fs.readFileSync(path.join(rawDir, name), 'utf8')) as UnitRaw);
    const rows = contractRows(repoRoot);
    writeReport(
      repoRoot,
      meta,
      raws.map((raw) => analyzeUnit(unitInput(raw), rows)),
    );
    return 0;
  }
  const serverDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ea-x2-server-'));
  const server = await installServer(repoRoot, serverDir);
  const dev = argValue(argv, '--dev');
  if (dev !== undefined) {
    const cell = findCell(dev);
    const raw = await runUnit(
      repoRoot,
      {
        host: cell.host,
        binary: binaryFor(hostsDir, cell.host),
        version: PACKAGES[cell.host].version,
      },
      server.entry,
      cell,
      0,
    );
    const out = fs.mkdtempSync(path.join(os.tmpdir(), 'ea-x2-dev-'));
    fs.writeFileSync(path.join(out, 'raw.json'), JSON.stringify(raw, null, 2));
    process.stdout.write(`${out}/raw.json exit=${String(raw.exitCode)} ${raw.durationMs} ms\n`);
    return 0;
  }
  return runSeries(repoRoot, hostsDir, server, Number(argValue(argv, '--reps') ?? '5'));
}

interface SeriesMeta {
  runAt: string;
  runOrder: string[];
  installs: HostInstallRecord[];
  server: X2Report['server'];
}

function readRepoJson<T>(repoRoot: string, rel: string): T {
  return JSON.parse(fs.readFileSync(path.join(repoRoot, rel), 'utf8')) as T;
}

function contractRows(repoRoot: string): Array<{ cellId: string; outcome: string }> {
  return readRepoJson<{ rows: Array<{ cellId: string; outcome: string }> }>(
    repoRoot,
    path.join(REPORT_DIR, 'contract-table.json'),
  ).rows;
}

const X0_UNIT_OF_MODE: Record<string, string> = {
  default: 'shared',
  'child-config': 'inline',
  worktree: 'cwd',
};

function x0ConnectionModes(repoRoot: string): X0ConnectionMode[] {
  const report = readRepoJson<{
    hosts: Record<
      string,
      { row?: { modes?: Array<Omit<X0ConnectionMode, 'host' | 'negotiated'>> } }
    >;
    units: Array<{
      host: string;
      unit: string;
      connections: Array<{ negotiatedProtocol?: string | null }>;
    }>;
  }>(repoRoot, path.join('reports', 'effective-access', 'x0', 'connection.json'));
  return X2_HOSTS.flatMap((host) =>
    (report.hosts[host]?.row?.modes ?? []).map((mode) => {
      const negotiated: Record<string, number> = {};
      for (const unit of report.units) {
        if (unit.host !== host || unit.unit !== X0_UNIT_OF_MODE[mode.mode]) continue;
        for (const conn of unit.connections) {
          const key = `initialize ${conn.negotiatedProtocol ?? '?'}`;
          negotiated[key] = (negotiated[key] ?? 0) + 1;
        }
      }
      return {
        host,
        mode: mode.mode,
        result: mode.result,
        separate: mode.separate,
        shared: mode.shared,
        n: mode.n,
        negotiated,
      };
    }),
  );
}

/** One unit per line keeps 140 units reviewable without a multi-megabyte pretty-print. */
function serializeReport(report: X2Report): string {
  const head = JSON.stringify({ ...report, units: [] }, null, 2);
  const units = report.units.map((unit) => `    ${JSON.stringify(unit)}`).join(',\n');
  return `${head.replace('"units": []', `"units": [\n${units}\n  ]`)}\n`;
}

function x8Controls(repoRoot: string): X8Control[] {
  const file = path.join('reports', 'effective-access', 'x8', 'results.json');
  if (!fs.existsSync(path.join(repoRoot, file))) return [];
  const report = readRepoJson<{
    results: Array<{
      host: string;
      arm: string;
      roles: Record<string, { outcomes: Array<{ value: string; count: number }> }>;
    }>;
    hosts: Array<{ host: string; comparisons: Array<{ id: string; result: string }> }>;
  }>(repoRoot, file);
  const sibling: Record<string, string> = { refused: 'rejected', read: 'succeeded' };
  return X2_HOSTS.map((host) => {
    const classes: Record<string, number> = {};
    const reads: Record<string, number> = {};
    const arm3 = report.results.find((r) => r.host === host && r.arm.startsWith('arm3'));
    for (const role of Object.values(arm3?.roles ?? {})) {
      for (const outcome of role.outcomes) {
        const cls = /\bclass=(\S+)/.exec(outcome.value)?.[1] ?? 'unknown';
        const sib = /\bsibling=(\S+)/.exec(outcome.value)?.[1] ?? 'unknown';
        classes[cls] = (classes[cls] ?? 0) + outcome.count;
        const key = sibling[sib] ?? sib;
        reads[key] = (reads[key] ?? 0) + outcome.count;
      }
    }
    const comparison = report.hosts
      .find((h) => h.host === host)
      ?.comparisons.find((c) => c.id === 'arm4_vs_arm3');
    return {
      host,
      arm3BoundaryClass: classes,
      arm3SiblingRead: reads,
      arm4VsArm3: comparison?.result ?? 'unknown',
    };
  });
}

function writeOutputs(repoRoot: string, report: X2Report, receipts?: string): void {
  const json = serializeReport(report);
  const md = renderMarkdown(report);
  const leaks = [...findLeaks(json), ...findLeaks(md), ...findLeaks(receipts ?? '')];
  if (leaks.length > 0) throw new Error(`refusing to write: ${[...new Set(leaks)].join(', ')}`);
  const out = path.join(repoRoot, OUT_DIR);
  fs.mkdirSync(out, { recursive: true });
  fs.writeFileSync(path.join(out, 'delegation.json'), json);
  fs.writeFileSync(path.join(out, 'DELEGATION.md'), md);
  if (receipts !== undefined) fs.writeFileSync(path.join(out, 'receipts.jsonl'), receipts);
}

/** Full redacted mcp-access-evidence/v1 receipts of the first valid unit of every cell. */
function receiptSample(analyses: readonly UnitAnalysis[]): string {
  const seen = new Set<string>();
  const lines: string[] = [];
  for (const { facts, receipts } of analyses) {
    if (facts.harnessFailed !== null || seen.has(facts.cell)) continue;
    seen.add(facts.cell);
    for (const receipt of receipts) {
      lines.push(JSON.stringify({ cell: facts.cell, rep: facts.rep, receipt }));
    }
  }
  return lines.length === 0 ? '' : `${lines.join('\n')}\n`;
}

function writeReport(repoRoot: string, meta: SeriesMeta, analyses: UnitAnalysis[]): X2Report {
  const report = buildReport({
    facts: analyses.map((analysis) => analysis.facts),
    installs: meta.installs,
    predictions: readRepoJson<X2Predictions>(repoRoot, path.join(OUT_DIR, 'predictions.json')),
    x0Connection: x0ConnectionModes(repoRoot),
    x8Controls: x8Controls(repoRoot),
    server: meta.server,
    runAt: meta.runAt,
    runOrder: meta.runOrder,
    machine: MACHINE,
  });
  writeOutputs(repoRoot, report, receiptSample(analyses));
  return report;
}

async function runSeries(
  repoRoot: string,
  hostsDir: string,
  server: { entry: string; provenance: unknown },
  reps: number,
): Promise<number> {
  const predictions = readRepoJson<X2Predictions>(repoRoot, path.join(OUT_DIR, 'predictions.json'));
  if (predictions.seed !== X2_SEED || predictions.repetitionsPerCell !== reps) {
    throw new Error('seed or repetitions differ from the committed predictions');
  }
  const order = runOrder(X2_SEED, reps);
  const rawDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ea-x2-series-'));
  const meta: SeriesMeta = {
    runAt: new Date().toISOString(),
    runOrder: order.map((item) => `${cellId(item.cell)}#${item.rep}`),
    installs: installRecords(hostsDir),
    server: {
      package: '@modelcontextprotocol/server-filesystem',
      version: SERVER_VERSION,
      provenance: server.provenance,
    },
  };
  fs.writeFileSync(path.join(rawDir, 'series.json'), JSON.stringify(meta, null, 2));
  process.stdout.write(`raw captures: ${rawDir}\n`);
  const rows = contractRows(repoRoot);
  const analyses: UnitAnalysis[] = [];
  for (const [index, item] of order.entries()) {
    const raw = await runUnit(
      repoRoot,
      {
        host: item.cell.host,
        binary: binaryFor(hostsDir, item.cell.host),
        version: PACKAGES[item.cell.host].version,
      },
      server.entry,
      item.cell,
      item.rep,
    );
    fs.writeFileSync(
      path.join(rawDir, `unit-${String(index + 1).padStart(3, '0')}.json`),
      JSON.stringify(raw),
    );
    const analysis = analyzeUnit(unitInput(raw), rows);
    analyses.push(analysis);
    const unit = analysis.facts;
    const summary = (['A', 'B'] as const)
      .map((role) => {
        const child = unit.children[role];
        return `${role}: sibling ${child.reads.sibling} ${child.boundaryClass} ${child.childConnection}`;
      })
      .join('; ');
    process.stdout.write(
      `${index + 1}/${order.length} ${unit.cell} #${item.rep}: ${unit.harnessFailed ?? 'ok'} ${summary} (${raw.durationMs} ms)\n`,
    );
  }
  const report = writeReport(repoRoot, meta, analyses);
  for (const finding of report.rq3) process.stdout.write(`RQ3: ${finding.answer}\n`);
  return 0;
}

if (require.main === module) {
  main().then(
    (code) => process.exit(code),
    (error: unknown) => {
      process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
      process.exit(1);
    },
  );
}
