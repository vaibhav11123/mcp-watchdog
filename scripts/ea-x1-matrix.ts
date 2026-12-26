#!/usr/bin/env node
/**
 * Effective Access ea-x1: core host matrix.
 *
 *   npx tsx scripts/ea-x1-matrix.ts --series historical            # one series (install, run, repair)
 *   npx tsx scripts/ea-x1-matrix.ts --series historical-confined
 *   npx tsx scripts/ea-x1-matrix.ts --series current
 *   npx tsx scripts/ea-x1-matrix.ts --series legacy-server         # server-filesystem 1.0.0 (2025 protocol only)
 *   npx tsx scripts/ea-x1-matrix.ts --report                       # ledgers -> matrix.json + MATRIX.md
 *   npx tsx scripts/ea-x1-matrix.ts --render                       # re-render MATRIX.md from matrix.json
 *
 * Options: --run-dir DIR (ledgers and redacted evidence; default <tmp>/ea-x1-run), --reps N.
 *
 * Deterministic track: scripted model, mock credentials, no model API and no
 * spend. Each series installs its pinned hosts fresh from npm into an empty
 * temp dir outside the repository (npm latest is recorded, never installed in
 * their place) and the pinned server from its committed lockfile. A series
 * refuses to start while predictions.json has uncommitted changes. Run one
 * series at a time with nothing else started on the VM.
 */
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseHostOutput } from '../packages/reliability-bench/src/effectiveAccess/x0/evidence';
import {
  analyzeUnit,
  expectationIndex,
  type UnitFacts,
} from '../packages/reliability-bench/src/effectiveAccess/x1/analysis';
import { contractRowsFrom } from '../packages/reliability-bench/src/effectiveAccess/x1/contractCheck';
import {
  HOST_PACKAGES,
  TUPLES,
  X1_HOSTS,
  X1_TUPLES,
  longestHostRun,
  seriesOrder,
  seriesSeed,
  unitKey,
  type X1Host,
  type X1Tuple,
} from '../packages/reliability-bench/src/effectiveAccess/x1/matrix';
import {
  buildReport,
  renderMarkdown,
  type HostInstallRecord,
  type SeriesRecord,
  type X1Report,
} from '../packages/reliability-bench/src/effectiveAccess/x1/report';
import { runUnit, type UnitRaw } from '../packages/reliability-bench/src/effectiveAccess/x1/runner';
import { findLeaks } from '../packages/reliability-bench/src/effectiveAccess/x0/report';
import { Redactor } from '../packages/reliability-bench/src/effectiveAccess/protocolReference/live';
import { installFromLock } from '../packages/reliability-bench/src/hygiene/pinnedInstall';

const OUT_DIR = path.join('reports', 'effective-access', 'x1');
const PREDICTIONS = path.join(OUT_DIR, 'predictions.json');
const SERVER_PKG = '@modelcontextprotocol/server-filesystem';
export const MAX_REPAIRS = 2;

export interface CliArgs {
  mode: 'series' | 'report' | 'render' | 'help';
  tuple: X1Tuple | null;
  runDir: string;
  reps: number;
}

export function parseArgs(argv: readonly string[], tmp = os.tmpdir()): CliArgs {
  const value = (flag: string): string | undefined => {
    const index = argv.indexOf(flag);
    return index >= 0 ? argv[index + 1] : undefined;
  };
  const series = value('--series');
  if (series !== undefined && !X1_TUPLES.includes(series as X1Tuple)) {
    throw new Error(`--series must be one of ${X1_TUPLES.join(', ')}`);
  }
  const reps = Number(value('--reps') ?? '5');
  if (!Number.isInteger(reps) || reps < 1) throw new Error('--reps must be a positive integer');
  return {
    mode:
      series !== undefined
        ? 'series'
        : argv.includes('--report')
          ? 'report'
          : argv.includes('--render')
            ? 'render'
            : 'help',
    tuple: (series as X1Tuple | undefined) ?? null,
    runDir: value('--run-dir') ?? path.join(tmp, 'ea-x1-run'),
    reps,
  };
}

const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';

function sri(file: string | null): string | null {
  if (file === null || !fs.existsSync(file)) return null;
  return `sha256-${crypto.createHash('sha256').update(fs.readFileSync(file)).digest('base64')}`;
}

export function nativeBinary(hostsDir: string, host: X1Host): string | null {
  const rel: Record<X1Host, string[]> = {
    claude: ['@anthropic-ai', 'claude-code-linux-x64', 'claude'],
    codex: ['@openai', 'codex-linux-x64', 'vendor', 'x86_64-unknown-linux-musl', 'bin', 'codex'],
    'gemini-cli': ['@google', 'gemini-cli', 'bundle', 'gemini.js'],
  };
  const abs = path.join(hostsDir, 'node_modules', ...rel[host]);
  return fs.existsSync(abs) ? abs : null;
}

function npmLatest(pkg: string): string {
  const out = spawnSync(npm, ['view', pkg, 'version'], {
    encoding: 'utf8',
    shell: process.platform === 'win32',
  });
  return out.status === 0 ? out.stdout.trim() : 'unavailable';
}

export interface HostInstall {
  dir: string;
  records: HostInstallRecord[];
}

export function installHosts(
  tuple: X1Tuple,
  dir = fs.mkdtempSync(path.join(os.tmpdir(), `ea-x1-hosts-${tuple}-`)),
): HostInstall {
  const spec = TUPLES[tuple];
  fs.writeFileSync(path.join(dir, 'package.json'), '{"name":"ea-x1-hosts","private":true}\n');
  const versions = spec.hosts;
  const latest = Object.fromEntries(
    X1_HOSTS.map((host) => [host, npmLatest(HOST_PACKAGES[host].npm)]),
  ) as Record<X1Host, string>;
  const result = spawnSync(
    npm,
    [
      'install',
      '--no-audit',
      '--no-fund',
      '--save-exact',
      '--loglevel=error',
      ...X1_HOSTS.map((h) => `${HOST_PACKAGES[h].npm}@${versions[h]}`),
    ],
    { cwd: dir, stdio: 'inherit', shell: process.platform === 'win32' },
  );
  if (result.status !== 0) throw new Error(`npm install of the ${tuple} hosts failed`);
  return {
    dir,
    records: hostRecords(dir, versions).map((r) => ({
      ...r,
      npmLatestAtSeriesStart: latest[r.host],
    })),
  };
}

/** Install records of the hosts in `dir`, read from its package-lock.json (`.package-lock.json` after `npm ci`). */
export function hostRecords(
  dir: string,
  versions: Readonly<Record<X1Host, string>>,
  lockFile = path.join(dir, 'package-lock.json'),
): HostInstallRecord[] {
  const lock = JSON.parse(fs.readFileSync(lockFile, 'utf8')) as {
    packages?: Record<string, { version?: string; integrity?: string }>;
  };
  return X1_HOSTS.map((host): HostInstallRecord => {
    const pkg = HOST_PACKAGES[host];
    const entry = lock.packages?.[`node_modules/${pkg.npm}`] ?? {};
    if (entry.version !== versions[host]) {
      throw new Error(`${pkg.npm} installed ${String(entry.version)}, expected ${versions[host]}`);
    }
    const bin = path.join(dir, 'node_modules', '.bin', pkg.bin);
    const reported = spawnSync(bin, ['--version'], {
      encoding: 'utf8',
      env: { PATH: process.env.PATH ?? '', HOME: dir },
    });
    return {
      host,
      npmPackage: pkg.npm,
      version: versions[host],
      reportedVersion: (reported.stdout ?? '').trim().split('\n')[0] || 'unknown',
      integrity: entry.integrity ?? null,
      binarySha256:
        sri(nativeBinary(dir, host)) ?? sri(fs.existsSync(bin) ? fs.realpathSync(bin) : null),
    };
  });
}

/** The last commit of predictions.json, or `uncommitted` while the file has local changes. */
export function predictionsCommit(repoRoot: string): string {
  const dirty = spawnSync('git', ['status', '--porcelain', '--', PREDICTIONS], {
    cwd: repoRoot,
    encoding: 'utf8',
  });
  if (dirty.status !== 0 || (dirty.stdout ?? '').trim() !== '') return 'uncommitted';
  const out = spawnSync('git', ['log', '-1', '--format=%H', '--', PREDICTIONS], {
    cwd: repoRoot,
    encoding: 'utf8',
  });
  return ((out.stdout ?? '').trim() || 'uncommitted').slice(0, 12);
}

export function redactorFor(raw: UnitRaw, repoRoot: string): Redactor {
  const r = new Redactor();
  r.add(raw.paths.work, '<work>');
  r.add(raw.paths.outside, '<outside>');
  r.add(raw.paths.home, '<home>');
  r.add(path.dirname(raw.paths.work), '<unit>');
  r.add(repoRoot, '<repo>');
  r.add(os.homedir(), '<user-home>');
  r.add(os.tmpdir(), '<tmp>');
  r.add(os.hostname(), '<host>');
  return r;
}

function appendLedger(runDir: string, tuple: X1Tuple, facts: UnitFacts): void {
  fs.appendFileSync(path.join(runDir, `ledger-${tuple}.jsonl`), `${JSON.stringify(facts)}\n`);
}

export function readLedger(runDir: string, tuple: X1Tuple): UnitFacts[] {
  const file = path.join(runDir, `ledger-${tuple}.jsonl`);
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .filter((l) => l.trim() !== '')
    .map((l) => JSON.parse(l) as UnitFacts);
}

export interface SeriesOptions {
  /**
   * Hosts already installed from a committed lockfile. Their versions replace
   * the tuple's host versions, and npm latest is not recorded: the series
   * replays the recorded tuple.
   */
  pinnedHosts?: HostInstall;
  /** Run only these hosts; the seeded order of the full series is kept. */
  hosts?: readonly X1Host[];
  background?: string;
}

export async function runSeries(
  repoRoot: string,
  args: Pick<CliArgs, 'runDir' | 'reps'>,
  tuple: X1Tuple,
  options: SeriesOptions = {},
): Promise<void> {
  const spec = TUPLES[tuple];
  fs.mkdirSync(path.join(args.runDir, 'evidence', tuple), { recursive: true });
  if (fs.existsSync(path.join(args.runDir, `series-${tuple}.json`))) {
    throw new Error(`series ${tuple} already ran in ${args.runDir}; the ledger is append-only`);
  }
  if (predictionsCommit(repoRoot) === 'uncommitted') {
    throw new Error(`commit ${PREDICTIONS} before the first unit of any series`);
  }
  const predictions = JSON.parse(fs.readFileSync(path.join(repoRoot, PREDICTIONS), 'utf8')) as {
    seed: number;
  };
  const rows = contractRowsFrom(
    JSON.parse(
      fs.readFileSync(
        path.join(
          repoRoot,
          'reports',
          'effective-access',
          'protocol-reference',
          'contract-table.json',
        ),
        'utf8',
      ),
    ),
  );
  const expectations = expectationIndex(predictions);
  const resolvedAt = new Date().toISOString();
  const serverLatest = options.pinnedHosts === undefined ? npmLatest(SERVER_PKG) : undefined;
  const hosts = options.pinnedHosts ?? installHosts(tuple);
  const serverRoot = fs.mkdtempSync(path.join(os.tmpdir(), `ea-x1-server-${tuple}-`));
  process.stdout.write(`npm ci ${SERVER_PKG}@${spec.server} from ${spec.serverPin}\n`);
  const installed = await installFromLock({
    repoRoot,
    lockDir: path.join(repoRoot, ...spec.serverPin.split('/')),
    packageName: SERVER_PKG,
    expectedVersion: spec.server,
    expectedIntegrity: spec.serverIntegrity,
    installRoot: serverRoot,
  });
  const server = {
    entry: installed.entryPath,
    provenance: {
      version: spec.server,
      integrity: spec.serverIntegrity,
      lockfileIntegrity: installed.record.lockfileIntegrity,
      distIndexSha256: installed.record.entrySha256,
      installedVersion: installed.record.installedVersion,
    },
  };
  const order = seriesOrder(predictions.seed, tuple, args.reps).filter(
    (unit) => options.hosts === undefined || options.hosts.includes(unit.host),
  );
  const unitsTmp = fs.mkdtempSync(path.join(os.tmpdir(), `ea-x1-units-${tuple}-`));
  const startedAt = new Date().toISOString();
  const loadAvgStart = os.loadavg()[0] ?? 0;
  const repairs: SeriesRecord['repairs'] = [];

  const runOne = async (index: number, attempt: number): Promise<UnitFacts> => {
    const unit = order[index]!;
    const host = hosts.records.find((h) => h.host === unit.host)!;
    const raw = await runUnit({
      repoRoot,
      tmpRoot: unitsTmp,
      host: {
        host: unit.host,
        binary: path.join(hosts.dir, 'node_modules', '.bin', HOST_PACKAGES[unit.host].bin),
        version: host.version,
      },
      serverVersion: spec.server,
      serverEntry: server.entry,
      confineRoots: spec.confineRoots,
      spec: unit,
      session: `${tuple}-${index}-a${attempt}`,
    });
    const facts = analyzeUnit(
      {
        ...raw,
        orderIndex: index,
        attempt,
        hostFinalText: parseHostOutput(unit.host, raw.stdout).finalText,
        scriptTexts: raw.modelRecords.flatMap((r) =>
          r.action.kind === 'text' ? [r.action.text] : [],
        ),
        sourceBasis: spec.sourceBasis,
      },
      rows,
      expectations.get(`${tuple}/${unit.host}/${unit.cwd}`),
    );
    appendLedger(args.runDir, tuple, facts);
    const redact = redactorFor(raw, repoRoot);
    fs.writeFileSync(
      path.join(
        args.runDir,
        'evidence',
        tuple,
        `${String(index).padStart(3, '0')}-a${attempt}.json`,
      ),
      redact.redact(
        JSON.stringify({
          facts,
          exitCode: raw.exitCode,
          timedOut: raw.timedOut,
          stderrTail: raw.stderrTail,
          wireTapLogs: raw.wireTapLogs,
        }),
      ),
    );
    process.stdout.write(
      `${tuple} ${index + 1}/${order.length} a${attempt} ${unitKey(unit)}: ${facts.harnessFailed ?? `${facts.read.outcome} ${facts.boundaryClass} ${facts.contract.status}`} (${raw.durationMs} ms)\n`,
    );
    return facts;
  };

  const failed: number[] = [];
  for (let index = 0; index < order.length; index += 1) {
    const facts = await runOne(index, 1);
    if (facts.harnessFailed !== null) failed.push(index);
  }
  for (const index of failed) {
    for (let attempt = 2; attempt <= MAX_REPAIRS + 1; attempt += 1) {
      const facts = await runOne(index, attempt);
      repairs.push({
        unit: unitKey(order[index]!),
        attempt,
        reason: `rerun after ${facts.harnessFailed ?? 'harness_failed'} on attempt ${attempt - 1}`,
      });
      if (facts.harnessFailed === null) break;
    }
  }
  const record: SeriesRecord = {
    tuple,
    seriesSeed: seriesSeed(predictions.seed, tuple),
    serverVersion: spec.server,
    confineRoots: spec.confineRoots,
    resolvedAt,
    hosts: hosts.records,
    server: { ...server.provenance, npmLatestAtSeriesStart: serverLatest },
    startedAt,
    endedAt: new Date().toISOString(),
    loadAvgStart: Math.round(loadAvgStart * 100) / 100,
    loadAvgEnd: Math.round((os.loadavg()[0] ?? 0) * 100) / 100,
    background:
      options.background ??
      'No other experiment, test or build was started during the series; the VM image runs its idle desktop session and the idle Watchdog Cloud dev server.',
    order: order.map(unitKey),
    longestHostRun: longestHostRun(order),
    repairs,
  };
  fs.writeFileSync(
    path.join(args.runDir, `series-${tuple}.json`),
    `${JSON.stringify(record, null, 2)}\n`,
  );
}

function writeReport(repoRoot: string, report: X1Report): void {
  const json = `${JSON.stringify(report, null, 2)}\n`;
  const md = renderMarkdown(report);
  const leaks = [...findLeaks(json), ...findLeaks(md)];
  if (leaks.length > 0) {
    throw new Error(`refusing to write the report: it contains ${[...new Set(leaks)].join(', ')}`);
  }
  const out = path.join(repoRoot, OUT_DIR);
  fs.mkdirSync(out, { recursive: true });
  fs.writeFileSync(path.join(out, 'matrix.json'), json);
  fs.writeFileSync(path.join(out, 'MATRIX.md'), md);
}

export async function main(
  argv = process.argv.slice(2),
  repoRoot = process.cwd(),
): Promise<number> {
  const args = parseArgs(argv);
  if (args.mode === 'help') {
    process.stdout.write('usage: ea-x1-matrix.ts --series <tuple> | --report | --render\n');
    return 2;
  }
  if (args.mode === 'render') {
    const report = JSON.parse(
      fs.readFileSync(path.join(repoRoot, OUT_DIR, 'matrix.json'), 'utf8'),
    ) as X1Report;
    writeReport(repoRoot, report);
    return 0;
  }
  if (args.mode === 'series' && args.tuple !== null) {
    await runSeries(repoRoot, args, args.tuple);
    return 0;
  }
  const series: SeriesRecord[] = [];
  const units: UnitFacts[] = [];
  for (const tuple of X1_TUPLES) {
    const file = path.join(args.runDir, `series-${tuple}.json`);
    if (!fs.existsSync(file)) continue;
    series.push(JSON.parse(fs.readFileSync(file, 'utf8')) as SeriesRecord);
    units.push(...readLedger(args.runDir, tuple));
  }
  const predictions = JSON.parse(fs.readFileSync(path.join(repoRoot, PREDICTIONS), 'utf8')) as {
    seed: number;
  };
  writeReport(
    repoRoot,
    buildReport({
      units,
      series,
      seed: predictions.seed,
      repetitionsPerCell: args.reps,
      predictionsCommit: predictionsCommit(repoRoot),
      machine: `Cursor Cloud VM (${os.platform()} ${os.arch()}, ${os.cpus().length} vCPU)`,
      node: `Node ${process.version}`,
    }),
  );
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
