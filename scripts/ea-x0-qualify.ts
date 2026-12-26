#!/usr/bin/env node
/**
 * Effective Access ea-x0: native delegation capability qualification.
 *
 *   npx tsx scripts/ea-x0-qualify.ts --install          # pinned hosts into an empty <tmp>/ea-x0-hosts
 *   npx tsx scripts/ea-x0-qualify.ts [--reps 5]         # run every cell, write the table
 *   npx tsx scripts/ea-x0-qualify.ts --series connection  # recorder series for server connection
 *   npx tsx scripts/ea-x0-qualify.ts --render           # re-render the Markdown from the JSON
 *
 * Deterministic track: a scripted model, mock credentials, no model API and no
 * spend. Hosts are installed from npm into a temp dir outside the repository.
 * Writes reports/effective-access/x0/qualification.json and QUALIFICATION.md.
 */
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  aggregateConnection,
  analyzeConnection,
  type ConnectionFacts,
} from '../packages/reliability-bench/src/effectiveAccess/x0/connection';
import {
  analyzeUnit,
  type UnitFacts,
} from '../packages/reliability-bench/src/effectiveAccess/x0/evidence';
import {
  X0_HOSTS,
  buildConnectionReport,
  buildReport,
  findLeaks,
  renderMarkdown,
  type HostInstallRecord,
  type X0ConnectionReport,
  type X0Predictions,
  type X0Report,
} from '../packages/reliability-bench/src/effectiveAccess/x0/report';
import { runUnit } from '../packages/reliability-bench/src/effectiveAccess/x0/runner';
import type { X0Host, X0Unit } from '../packages/reliability-bench/src/effectiveAccess/x0/script';

export const X0_SEED = 120012;
export const X0_CONNECTION_SEED = 120013;
const MACHINE = 'Cursor Cloud VM (Linux x64, 4 vCPU)';
const OUT_DIR = path.join('reports', 'effective-access', 'x0');

const PACKAGES: Record<X0Host, { npm: string; version: string; bin: string }> = {
  claude: { npm: '@anthropic-ai/claude-code', version: '2.1.358', bin: 'claude' },
  codex: { npm: '@openai/codex', version: '0.180.0', bin: 'codex' },
  'gemini-cli': { npm: '@google/gemini-cli', version: '0.74.1', bin: 'gemini' },
};

/** Cells run per host. A cwd cell runs only where the host offers a child cwd mechanism. */
export const CELLS: Record<X0Host, X0Unit[]> = {
  claude: ['shared', 'inline', 'cwd'],
  codex: ['shared', 'inline'],
  'gemini-cli': ['shared', 'inline'],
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

export function runOrder(
  seed: number,
  reps: number,
): Array<{ host: X0Host; unit: X0Unit; rep: number }> {
  const order = X0_HOSTS.flatMap((host) =>
    CELLS[host].flatMap((unit) =>
      Array.from({ length: reps }, (_, index) => ({ host, unit, rep: index + 1 })),
    ),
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
  if (!fs.existsSync(path.join(hostsDir, 'package.json'))) {
    fs.writeFileSync(
      path.join(hostsDir, 'package.json'),
      '{"name":"ea-x0-hosts","private":true}\n',
    );
  }
  const specs = Object.values(PACKAGES).map((pkg) => `${pkg.npm}@${pkg.version}`);
  const result = spawnSync(
    'npm',
    ['install', '--no-audit', '--no-fund', '--save-exact', ...specs],
    {
      cwd: hostsDir,
      stdio: 'inherit',
    },
  );
  if (result.status !== 0) {
    throw new Error('npm install of the pinned hosts failed');
  }
}

function installRecords(hostsDir: string): HostInstallRecord[] {
  const lockPath = path.join(hostsDir, 'package-lock.json');
  const lock = JSON.parse(fs.readFileSync(lockPath, 'utf8')) as {
    packages?: Record<string, { version?: string; integrity?: string }>;
  };
  return X0_HOSTS.map((host) => {
    const pkg = PACKAGES[host];
    const entry = lock.packages?.[`node_modules/${pkg.npm}`] ?? {};
    const bin = path.join(hostsDir, 'node_modules', '.bin', pkg.bin);
    const real = fs.existsSync(bin) ? fs.realpathSync(bin) : bin;
    const reported = spawnSync(bin, ['--version'], {
      encoding: 'utf8',
      env: { PATH: process.env.PATH ?? '' },
    });
    if (entry.version !== pkg.version) {
      throw new Error(
        `${pkg.npm} is ${String(entry.version)} in ${lockPath}; expected ${pkg.version}`,
      );
    }
    return {
      host,
      npmPackage: pkg.npm,
      version: pkg.version,
      reportedVersion: (reported.stdout ?? '').trim() || 'unknown',
      integrity: entry.integrity ?? null,
      binarySha256: sriFile(real),
    };
  });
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
function nativeBinary(hostsDir: string, host: X0Host): string | null {
  const candidates: Record<X0Host, string[]> = {
    claude: [path.join('@anthropic-ai', 'claude-code-linux-x64', 'claude')],
    codex: [
      path.join(
        '@openai',
        'codex-linux-x64',
        'vendor',
        'x86_64-unknown-linux-musl',
        'bin',
        'codex',
      ),
    ],
    'gemini-cli': [path.join('@google', 'gemini-cli', 'bundle', 'gemini.js')],
  };
  for (const rel of candidates[host]) {
    const abs = path.join(hostsDir, 'node_modules', rel);
    if (fs.existsSync(abs)) return abs;
  }
  return null;
}

function writeOutputs(
  repoRoot: string,
  report: X0Report,
  connection: X0ConnectionReport | undefined,
  write: { qualification: boolean; connection: boolean },
): void {
  const json = `${JSON.stringify(report, null, 2)}\n`;
  const connectionJson = connection === undefined ? '' : `${JSON.stringify(connection, null, 2)}\n`;
  const md = renderMarkdown(report, connection);
  const leaks = [...findLeaks(json), ...findLeaks(connectionJson), ...findLeaks(md)];
  if (leaks.length > 0) {
    throw new Error(`refusing to write the report: it contains ${[...new Set(leaks)].join(', ')}`);
  }
  const out = path.join(repoRoot, OUT_DIR);
  fs.mkdirSync(out, { recursive: true });
  if (write.qualification) fs.writeFileSync(path.join(out, 'qualification.json'), json);
  if (write.connection && connection !== undefined) {
    fs.writeFileSync(path.join(out, 'connection.json'), connectionJson);
  }
  fs.writeFileSync(path.join(out, 'QUALIFICATION.md'), md);
}

function readJson<T>(repoRoot: string, name: string): T | undefined {
  const file = path.join(repoRoot, OUT_DIR, name);
  return fs.existsSync(file) ? (JSON.parse(fs.readFileSync(file, 'utf8')) as T) : undefined;
}

function hostInstalls(hostsDir: string): HostInstallRecord[] {
  return installRecords(hostsDir).map((record) => ({
    ...record,
    binarySha256: sriFile(nativeBinary(hostsDir, record.host) ?? '') ?? record.binarySha256,
  }));
}

async function runConnectionSeries(
  repoRoot: string,
  hostsDir: string,
  reps: number,
): Promise<number> {
  const series1 = readJson<X0Report>(repoRoot, 'qualification.json');
  if (series1 === undefined) throw new Error('series 1 qualification.json is missing');
  const predictions = readJson<{
    seed: number;
    repetitionsPerCell: number;
    predictions: Record<string, { independent_server_connection?: string | null }>;
  }>(repoRoot, 'connection-predictions.json');
  if (predictions === undefined) throw new Error('connection-predictions.json is missing');
  if (predictions.seed !== X0_CONNECTION_SEED || predictions.repetitionsPerCell !== reps) {
    throw new Error('seed or repetitions differ from the committed connection predictions');
  }
  const installs = hostInstalls(hostsDir);
  const order = runOrder(X0_CONNECTION_SEED, reps);
  const unitFacts: UnitFacts[] = [];
  const connectionFacts: ConnectionFacts[] = [];
  const runAt = new Date().toISOString();
  for (const [index, item] of order.entries()) {
    const pkg = PACKAGES[item.host];
    const raw = await runUnit(
      repoRoot,
      {
        host: item.host,
        binary: path.join(hostsDir, 'node_modules', '.bin', pkg.bin),
        version: pkg.version,
      },
      item.unit,
      item.rep,
      { recorder: true },
    );
    const input = { ...raw, hostPid: raw.hostProcess?.pid ?? null };
    const facts = analyzeUnit(input);
    const conn = analyzeConnection(input);
    unitFacts.push(facts);
    connectionFacts.push(conn);
    process.stdout.write(
      `${index + 1}/${order.length} ${item.host} ${item.unit} rep ${item.rep}: ${facts.harnessFailed ?? 'ok'} connection=${conn.verdict ?? `undecided (${conn.verdictNote})`} (${raw.durationMs} ms)\n`,
    );
  }
  const validKeys = new Set(
    unitFacts.filter((f) => f.harnessFailed === null).map((f) => `${f.host}/${f.unit}/${f.rep}`),
  );
  const rows = X0_HOSTS.map((host) =>
    aggregateConnection(
      host,
      connectionFacts.filter((c) => validKeys.has(`${c.host}/${c.unit}/${c.rep}`)),
      unitFacts.filter((f) => f.host === host && f.harnessFailed !== null).length,
      CELLS[host],
      predictions.predictions[host]?.independent_server_connection ?? null,
    ),
  );
  const connection = buildConnectionReport({
    unitFacts,
    connectionFacts,
    rows,
    series1,
    installs,
    runAt,
    seed: X0_CONNECTION_SEED,
    repetitionsPerCell: reps,
    runOrder: order.map((item) => `${item.host}/${item.unit}/${item.rep}`),
    machine: MACHINE,
  });
  writeOutputs(repoRoot, series1, connection, { qualification: false, connection: true });
  for (const row of rows) {
    process.stdout.write(
      `${row.host}: independent_server_connection=${row.result}${row.mode === null ? '' : ` via ${row.mode}`} (${row.verdict}); ${row.modes.map((m) => `${m.mode} ${m.separate}/${m.n} separate, ${m.shared}/${m.n} shared`).join('; ')}\n`,
    );
  }
  return 0;
}

export async function main(
  argv = process.argv.slice(2),
  repoRoot = process.cwd(),
): Promise<number> {
  const hostsDir = argValue(argv, '--hosts-dir') ?? path.join(os.tmpdir(), 'ea-x0-hosts');
  if (argv.includes('--render')) {
    const report = readJson<X0Report>(repoRoot, 'qualification.json');
    if (report === undefined) throw new Error('qualification.json is missing');
    writeOutputs(repoRoot, report, readJson<X0ConnectionReport>(repoRoot, 'connection.json'), {
      qualification: false,
      connection: false,
    });
    return 0;
  }
  if (argv.includes('--install')) {
    install(hostsDir);
    return 0;
  }
  const reps = Number(argValue(argv, '--reps') ?? '5');
  if (argValue(argv, '--series') === 'connection') {
    return runConnectionSeries(repoRoot, hostsDir, reps);
  }
  const installs = hostInstalls(hostsDir);
  const predictions = JSON.parse(
    fs.readFileSync(path.join(repoRoot, OUT_DIR, 'predictions.json'), 'utf8'),
  ) as X0Predictions;
  const order = runOrder(X0_SEED, reps);
  const facts: UnitFacts[] = [];
  const runAt = new Date().toISOString();
  for (const [index, item] of order.entries()) {
    const pkg = PACKAGES[item.host];
    const raw = await runUnit(
      repoRoot,
      {
        host: item.host,
        binary: path.join(hostsDir, 'node_modules', '.bin', pkg.bin),
        version: pkg.version,
      },
      item.unit,
      item.rep,
    );
    const unitFacts = analyzeUnit({
      ...raw,
      hostPid: raw.hostProcess?.pid ?? null,
    });
    facts.push(unitFacts);
    process.stdout.write(
      `${index + 1}/${order.length} ${item.host} ${item.unit} rep ${item.rep}: ${unitFacts.harnessFailed ?? 'ok'} (${raw.durationMs} ms)\n`,
    );
  }
  const report = buildReport({
    facts,
    installs,
    predictions,
    runAt,
    seed: X0_SEED,
    repetitionsPerCell: reps,
    runOrder: order.map((item) => `${item.host}/${item.unit}/${item.rep}`),
    machine: MACHINE,
  });
  writeOutputs(repoRoot, report, readJson<X0ConnectionReport>(repoRoot, 'connection.json'), {
    qualification: true,
    connection: false,
  });
  for (const host of X0_HOSTS) {
    const rows = report.hosts[host]?.properties ?? [];
    process.stdout.write(
      `${host}: ${rows.map((row) => `${row.property}=${row.result}`).join(' ')}\n`,
    );
  }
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
