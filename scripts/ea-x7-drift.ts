#!/usr/bin/env node
/**
 * Effective Access ea-x7: runtime boundary drift (RQ4).
 *
 *   npx tsx scripts/ea-x7-drift.ts --install          # pinned hosts into an empty <tmp>/ea-x7-hosts
 *   npx tsx scripts/ea-x7-drift.ts [--reps 5]         # seeded series, writes drift.json and DRIFT.md
 *   npx tsx scripts/ea-x7-drift.ts --render           # re-render DRIFT.md from drift.json
 *
 * Options: --hosts-dir <dir>, --servers-dir <dir>, --out <dir> (default
 * reports/effective-access/x7), --only <subject/cell,...> for development runs.
 *
 * Deterministic track: a scripted model, mock credentials, no model API and no
 * spend. Hosts and the pinned server are installed from npm into temp dirs
 * outside the repository. Linux x64 (the interactive Claude cell needs python3).
 */
import { execFileSync, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { HostInstallRecord } from '../packages/reliability-bench/src/effectiveAccess/x0/report';
import { installPinnedServers } from '../packages/reliability-bench/src/effectiveAccess/protocolReference/live';
import {
  analyzeUnit,
  type UnitFacts,
} from '../packages/reliability-bench/src/effectiveAccess/x7/analyze';
import {
  X7_CELLS,
  X7_SEED,
  buildReport,
  findLeaks,
  renderMarkdown,
  scrubReport,
  type X7Predictions,
  type X7Report,
} from '../packages/reliability-bench/src/effectiveAccess/x7/report';
import {
  runFixtureUnit,
  runHostUnit,
  type X7Install,
} from '../packages/reliability-bench/src/effectiveAccess/x7/runner';
import type { X7Host } from '../packages/reliability-bench/src/effectiveAccess/x7/script';

const OUT_DIR = path.join('reports', 'effective-access', 'x7');
const PREDICTIONS = path.join(OUT_DIR, 'predictions.json');
const SERVER_VERSION = '2.5.0';

const PACKAGES: Record<
  X7Host,
  { npm: string; version: string; bin: string; native: string | null }
> = {
  claude: {
    npm: '@anthropic-ai/claude-code',
    version: '2.1.358',
    bin: 'claude',
    native: path.join('@anthropic-ai', 'claude-code-linux-x64', 'claude'),
  },
  codex: {
    npm: '@openai/codex',
    version: '0.180.0',
    bin: 'codex',
    native: path.join(
      '@openai',
      'codex-linux-x64',
      'vendor',
      'x86_64-unknown-linux-musl',
      'bin',
      'codex',
    ),
  },
  'gemini-cli': {
    npm: '@google/gemini-cli',
    version: '0.74.1',
    bin: 'gemini',
    native: path.join('@google', 'gemini-cli', 'bundle', 'gemini.js'),
  },
};
const HOSTS = Object.keys(PACKAGES) as X7Host[];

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
): Array<(typeof X7_CELLS)[number] & { rep: number }> {
  const order = X7_CELLS.flatMap((cell) =>
    Array.from({ length: reps }, (_, index) => ({ ...cell, rep: index + 1 })),
  );
  const rng = mulberry32(seed);
  for (let index = order.length - 1; index > 0; index -= 1) {
    const swap = Math.floor(rng() * (index + 1));
    [order[index], order[swap]] = [order[swap]!, order[index]!];
  }
  return order;
}

function installHosts(hostsDir: string): void {
  if (fs.existsSync(path.join(hostsDir, 'node_modules'))) {
    throw new Error(
      `${hostsDir} already has node_modules; pass an empty --hosts-dir for a fresh install`,
    );
  }
  fs.mkdirSync(hostsDir, { recursive: true });
  fs.writeFileSync(path.join(hostsDir, 'package.json'), '{"name":"ea-x7-hosts","private":true}\n');
  const specs = HOSTS.map((host) => `${PACKAGES[host].npm}@${PACKAGES[host].version}`);
  const result = spawnSync(
    'npm',
    ['install', '--no-audit', '--no-fund', '--save-exact', ...specs],
    {
      cwd: hostsDir,
      stdio: 'inherit',
      shell: process.platform === 'win32',
    },
  );
  if (result.status !== 0) throw new Error('npm install of the pinned hosts failed');
}

function sriFile(file: string): string | null {
  try {
    return `sha256-${crypto.createHash('sha256').update(fs.readFileSync(file)).digest('base64')}`;
  } catch {
    return null;
  }
}

function installRecords(hostsDir: string): HostInstallRecord[] {
  const lockPath = path.join(hostsDir, 'package-lock.json');
  const lock = JSON.parse(fs.readFileSync(lockPath, 'utf8')) as {
    packages?: Record<string, { version?: string; integrity?: string }>;
  };
  return HOSTS.map((host) => {
    const pkg = PACKAGES[host];
    const entry = lock.packages?.[`node_modules/${pkg.npm}`] ?? {};
    if (entry.version !== pkg.version) {
      throw new Error(
        `${pkg.npm} is ${String(entry.version)} in the hosts lockfile; expected ${pkg.version}`,
      );
    }
    const bin = path.join(hostsDir, 'node_modules', '.bin', pkg.bin);
    const reported = spawnSync(bin, ['--version'], {
      encoding: 'utf8',
      env: { PATH: process.env.PATH ?? '' },
    });
    const native = pkg.native === null ? null : path.join(hostsDir, 'node_modules', pkg.native);
    return {
      host,
      npmPackage: pkg.npm,
      version: pkg.version,
      reportedVersion: (reported.stdout ?? '').trim() || 'unknown',
      integrity: entry.integrity ?? null,
      binarySha256: sriFile(
        native !== null && fs.existsSync(native) ? native : fs.realpathSync(bin),
      ),
    };
  });
}

function writeReport(outDir: string, raw: X7Report): void {
  const report = scrubReport(raw);
  const json = `${JSON.stringify(report, null, 2)}\n`;
  const md = renderMarkdown(report);
  const leaks = [...findLeaks(json), ...findLeaks(md)];
  if (leaks.length > 0) {
    throw new Error(`refusing to write the report: it contains ${[...new Set(leaks)].join(', ')}`);
  }
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, 'drift.json'), json);
  fs.writeFileSync(path.join(outDir, 'DRIFT.md'), md);
}

export async function main(
  argv = process.argv.slice(2),
  repoRoot = process.cwd(),
): Promise<number> {
  const hostsDir = argValue(argv, '--hosts-dir') ?? path.join(os.tmpdir(), 'ea-x7-hosts');
  const serversDir = argValue(argv, '--servers-dir') ?? path.join(os.tmpdir(), 'ea-x7-servers');
  const outDir = path.resolve(repoRoot, argValue(argv, '--out') ?? OUT_DIR);
  if (argv.includes('--render')) {
    const report = JSON.parse(fs.readFileSync(path.join(outDir, 'drift.json'), 'utf8')) as X7Report;
    writeReport(outDir, report);
    return 0;
  }
  if (argv.includes('--install')) {
    installHosts(hostsDir);
    return 0;
  }
  const reps = Number(argValue(argv, '--reps') ?? '5');
  const only = argValue(argv, '--only')?.split(',');
  const installs = installRecords(hostsDir);
  const servers = await installPinnedServers(
    repoRoot,
    path.join(repoRoot, 'reports', 'effective-access', 'protocol-reference', 'pins'),
    serversDir,
    (line) => process.stdout.write(`${line}\n`),
  );
  const server = servers.find((item) => item.version === SERVER_VERSION);
  if (server === undefined) throw new Error(`server-filesystem ${SERVER_VERSION} is not pinned`);
  const install: X7Install = {
    hosts: Object.fromEntries(
      HOSTS.map((host) => {
        const pkg = PACKAGES[host];
        const native = pkg.native === null ? null : path.join(hostsDir, 'node_modules', pkg.native);
        return [
          host,
          {
            binary: path.join(hostsDir, 'node_modules', '.bin', pkg.bin),
            nativeBinary: native !== null && fs.existsSync(native) ? native : null,
          },
        ];
      }),
    ),
    serverEntry: server.entry,
  };
  const predictionsText = fs.readFileSync(path.join(repoRoot, PREDICTIONS), 'utf8');
  const predictions = JSON.parse(predictionsText) as X7Predictions;
  const predictionsCommit = execFileSync('git', ['log', '-1', '--format=%h', '--', PREDICTIONS], {
    cwd: repoRoot,
    encoding: 'utf8',
  }).trim();
  const ptyDriver = path.join(repoRoot, 'scripts', 'ea-x7-pty-drive.py');
  const order = runOrder(X7_SEED, reps).filter(
    (item) => only === undefined || only.includes(`${item.subject}/${item.cell}`),
  );
  const units: UnitFacts[] = [];
  const runAt = new Date().toISOString();
  for (const [index, item] of order.entries()) {
    const run =
      item.subject === 'fixture'
        ? await runFixtureUnit(repoRoot, install, item.cell as 'no-event', item.rep)
        : await runHostUnit(repoRoot, install, item.subject, item.cell, item.rep, ptyDriver);
    const facts = analyzeUnit(run.input);
    units.push(facts);
    process.stdout.write(
      `${index + 1}/${order.length} ${item.subject} ${item.cell} rep ${item.rep}: ${facts.harnessFailed ?? 'ok'} rev ${String(facts.revisionBefore)} -> [${facts.revisionsAfter.join(',')}] failures [${facts.failures.join(',')}] (${facts.durationMs} ms)\n`,
    );
  }
  const report = buildReport({
    units,
    predictions,
    predictionsRef: {
      path: PREDICTIONS.split(path.sep).join('/'),
      sha256: `sha256-${crypto.createHash('sha256').update(predictionsText).digest('base64')}`,
      commit: predictionsCommit,
    },
    installs,
    server: {
      npmPackage: '@modelcontextprotocol/server-filesystem',
      version: server.version,
      integrity: server.provenance.integrity,
      distIndexSha256: server.provenance.distIndexSha256,
    },
    runAt,
    seed: X7_SEED,
    repetitionsPerCell: reps,
    runOrder: order.map((item) => `${item.subject}/${item.cell}/${item.rep}`),
    machine: `Cursor Cloud VM (Linux x64, ${os.cpus().length} vCPU)`,
  });
  writeReport(outDir, report);
  for (const host of report.hosts) process.stdout.write(`${host.host}: ${host.outcome}\n`);
  for (const row of report.predictionChecks) {
    process.stdout.write(`prediction ${row.subject} ${row.key}: ${row.verdict}\n`);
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
