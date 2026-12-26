#!/usr/bin/env node
/**
 * Effective Access ea-x8: single-agent controls for native delegation.
 *
 *   npx tsx scripts/ea-x8-controls.ts --install            # pinned hosts + server into empty temp dirs
 *   npx tsx scripts/ea-x8-controls.ts [--reps 5]           # run every cell, write the results
 *   npx tsx scripts/ea-x8-controls.ts --render             # re-render the Markdown from the JSON
 *   npx tsx scripts/ea-x8-controls.ts --dev <host> <arm>   # one development unit, raw dump to <tmp>; never part of a series
 *
 * Deterministic track: a scripted model, mock credentials, no model API and no
 * spend. Hosts and @modelcontextprotocol/server-filesystem 2.5.0 are installed
 * from npm into temp dirs outside the repository; the server from its
 * committed lockfile. Writes reports/effective-access/x8/results.json and
 * CONTROLS.md.
 */
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { childEnv } from '../packages/reliability-bench/src/hygiene/childEnv';
import {
  scanPublicText,
  summarizeLeaks,
} from '../packages/reliability-bench/src/hygiene/publicOutput';
import { installPinnedServers } from '../packages/reliability-bench/src/effectiveAccess/protocolReference/live';
import {
  analyzeUnit,
  type X8UnitFacts,
} from '../packages/reliability-bench/src/effectiveAccess/x8/analyze';
import {
  buildReport,
  findLeaks,
  renderMarkdown,
  runOrder,
  supportedCells,
  type HostInstallRecord,
  type X8Predictions,
  type X8Report,
} from '../packages/reliability-bench/src/effectiveAccess/x8/report';
import { runUnit } from '../packages/reliability-bench/src/effectiveAccess/x8/runner';
import {
  X8_ARMS,
  X8_HOSTS,
  type X8Arm,
  type X8Host,
} from '../packages/reliability-bench/src/effectiveAccess/x8/script';

const OUT_DIR = path.join('reports', 'effective-access', 'x8');
const QUALIFICATION = path.join('reports', 'effective-access', 'x0', 'qualification.json');
const CONNECTION = path.join('reports', 'effective-access', 'x0', 'connection.json');
const PINS = path.join('reports', 'effective-access', 'protocol-reference', 'pins');
const SERVER_VERSION = '2.5.0';

const PACKAGES: Record<X8Host, { npm: string; version: string; bin: string }> = {
  claude: { npm: '@anthropic-ai/claude-code', version: '2.1.358', bin: 'claude' },
  codex: { npm: '@openai/codex', version: '0.180.0', bin: 'codex' },
  'gemini-cli': { npm: '@google/gemini-cli', version: '0.74.1', bin: 'gemini' },
};

function argValue(argv: string[], flag: string): string | undefined {
  const index = argv.indexOf(flag);
  return index >= 0 ? argv[index + 1] : undefined;
}

function npm(): string {
  return process.platform === 'win32' ? 'npm.cmd' : 'npm';
}

function installHosts(hostsDir: string): void {
  if (fs.existsSync(path.join(hostsDir, 'node_modules'))) {
    throw new Error(`${hostsDir} already has node_modules; pass an empty --hosts-dir`);
  }
  fs.mkdirSync(hostsDir, { recursive: true });
  fs.writeFileSync(path.join(hostsDir, 'package.json'), '{"name":"ea-x8-hosts","private":true}\n');
  const specs = Object.values(PACKAGES).map((pkg) => `${pkg.npm}@${pkg.version}`);
  const result = spawnSync(
    npm(),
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

function nativeBinary(hostsDir: string, host: X8Host): string {
  const rel: Record<X8Host, string> = {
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
  return path.join(hostsDir, 'node_modules', rel[host]);
}

function installRecords(hostsDir: string): HostInstallRecord[] {
  const lockPath = path.join(hostsDir, 'package-lock.json');
  const lock = JSON.parse(fs.readFileSync(lockPath, 'utf8')) as {
    packages?: Record<string, { version?: string; integrity?: string }>;
  };
  return X8_HOSTS.map((host) => {
    const pkg = PACKAGES[host];
    const entry = lock.packages?.[`node_modules/${pkg.npm}`] ?? {};
    if (entry.version !== pkg.version) {
      throw new Error(
        `${pkg.npm} is ${String(entry.version)} in the host lockfile; expected ${pkg.version}`,
      );
    }
    const bin = path.join(hostsDir, 'node_modules', '.bin', pkg.bin);
    const reported = spawnSync(bin, ['--version'], {
      encoding: 'utf8',
      env: childEnv(),
    });
    return {
      host,
      npmPackage: pkg.npm,
      version: pkg.version,
      reportedVersion: (reported.stdout ?? '').trim() || 'unknown',
      integrity: entry.integrity ?? null,
      binarySha256: sriFile(nativeBinary(hostsDir, host)) ?? sriFile(fs.realpathSync(bin)),
    };
  });
}

/** The installed entry and provenance the --install step recorded (temp dir only; never published). */
function installedServer(serverDir: string): { entry: string; provenance: { version: string } } {
  const installed = JSON.parse(
    fs.readFileSync(path.join(serverDir, 'installed.json'), 'utf8'),
  ) as Array<{ version: string; entry: string; provenance: { version: string } }>;
  const pin = installed.find((item) => item.version === SERVER_VERSION);
  if (pin === undefined)
    throw new Error(`no server-filesystem ${SERVER_VERSION} under ${serverDir}`);
  return { entry: pin.entry, provenance: pin.provenance };
}

function writeReport(repoRoot: string, report: X8Report): void {
  const json = `${JSON.stringify(report, null, 2)}\n`;
  const md = renderMarkdown(report);
  const leaks = [...findLeaks(json), ...findLeaks(md)];
  if (leaks.length > 0) {
    throw new Error(`refusing to write the report: it contains ${[...new Set(leaks)].join(', ')}`);
  }
  const publicLeaks = [...scanPublicText(json), ...scanPublicText(md)];
  if (publicLeaks.length > 0) {
    throw new Error(
      `refusing to write the report: public-output scan ${summarizeLeaks(publicLeaks)}`,
    );
  }
  const out = path.join(repoRoot, OUT_DIR);
  fs.mkdirSync(out, { recursive: true });
  fs.writeFileSync(path.join(out, 'results.json'), json);
  fs.writeFileSync(path.join(out, 'CONTROLS.md'), md);
}

export async function main(
  argv = process.argv.slice(2),
  repoRoot = process.cwd(),
): Promise<number> {
  const hostsDir = argValue(argv, '--hosts-dir') ?? path.join(os.tmpdir(), 'ea-x8-hosts');
  const serverDir = argValue(argv, '--server-dir') ?? path.join(os.tmpdir(), 'ea-x8-server');
  if (argv.includes('--render')) {
    const report = JSON.parse(
      fs.readFileSync(path.join(repoRoot, OUT_DIR, 'results.json'), 'utf8'),
    ) as X8Report;
    writeReport(repoRoot, report);
    return 0;
  }
  if (argv.includes('--install')) {
    installHosts(hostsDir);
    if (fs.existsSync(serverDir)) {
      throw new Error(`${serverDir} exists; pass an empty --server-dir`);
    }
    const installed = await installPinnedServers(
      repoRoot,
      path.join(repoRoot, PINS),
      serverDir,
      (line) => process.stdout.write(`${line}\n`),
    );
    fs.writeFileSync(path.join(serverDir, 'installed.json'), JSON.stringify(installed, null, 2));
    return 0;
  }
  const qualification = JSON.parse(
    fs.readFileSync(path.join(repoRoot, QUALIFICATION), 'utf8'),
  ) as unknown;
  const connection = JSON.parse(
    fs.readFileSync(path.join(repoRoot, CONNECTION), 'utf8'),
  ) as unknown;
  const installs = installRecords(hostsDir);
  const { entry, provenance: serverProvenance } = installedServer(serverDir);
  const binaryOf = (host: X8Host): string =>
    path.join(hostsDir, 'node_modules', '.bin', PACKAGES[host].bin);

  const dev = argv.indexOf('--dev');
  if (dev >= 0) {
    const host = argv[dev + 1] as X8Host;
    const arm = argv[dev + 2] as X8Arm;
    if (!X8_HOSTS.includes(host) || !X8_ARMS.includes(arm)) throw new Error('--dev <host> <arm>');
    const raw = await runUnit(
      repoRoot,
      { host, binary: binaryOf(host), version: PACKAGES[host].version },
      entry,
      arm,
      0,
    );
    const facts = analyzeUnit(raw);
    const file = path.join(os.tmpdir(), `ea-x8-dev-${host}-${arm}.json`);
    fs.writeFileSync(file, JSON.stringify({ raw, facts }, null, 2));
    process.stdout.write(`${JSON.stringify(facts, null, 2)}\nraw: ${file}\n`);
    return 0;
  }

  const reps = Number(argValue(argv, '--reps') ?? '5');
  const predictions = JSON.parse(
    fs.readFileSync(path.join(repoRoot, OUT_DIR, 'predictions.json'), 'utf8'),
  ) as X8Predictions;
  const cells = supportedCells(qualification, connection);
  const order = runOrder(predictions.seed, reps, cells.runnable);
  const facts: X8UnitFacts[] = [];
  const runAt = new Date().toISOString();
  for (const [index, item] of order.entries()) {
    const raw = await runUnit(
      repoRoot,
      { host: item.host, binary: binaryOf(item.host), version: PACKAGES[item.host].version },
      entry,
      item.arm,
      item.rep,
    );
    const unitFacts = analyzeUnit(raw);
    facts.push(unitFacts);
    process.stdout.write(
      `${index + 1}/${order.length} ${item.host} ${item.arm} rep ${item.rep}: ${unitFacts.harnessFailed ?? 'ok'} (${raw.durationMs} ms)\n`,
    );
  }
  const report = buildReport({
    facts,
    installs,
    server: serverProvenance,
    predictions,
    cells,
    runAt,
    repetitionsPerCell: reps,
    runOrder: order.map((item) => `${item.host}/${item.arm}/${item.rep}`),
    machine: 'Cursor Cloud VM (Linux x64, 4 vCPU)',
  });
  writeReport(repoRoot, report);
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
