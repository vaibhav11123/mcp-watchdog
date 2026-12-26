#!/usr/bin/env node
/**
 * Effective Access ea-x3: fresh-machine rerun of ea-x1r and the signed ea-x1
 * subset, from a clean checkout. Run by `.github/workflows/ea-x3-fresh-machine.yml`.
 *
 *   npx tsx scripts/ea-x3-fresh-machine.ts --out DIR [--reps N] [--x1r-repeats N] [--allow-dirty]
 *
 * Deterministic track: scripted model on localhost, mock credentials, no model
 * API, no secret and no spend. Hosts install from the committed lockfile in
 * reports/effective-access/x3/pins/hosts and must match the integrity and
 * binary hashes ea-x1 recorded. Raw run files go to DIR/run. Only when every
 * packet file passes the public-output scan is DIR/packets written; it is the
 * only dir the workflow uploads. Exit 0 means the packets were written,
 * whatever the comparison found; agreement is not required.
 */
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  REPORT_DIR as X1R_DIR,
  checkContractTable,
  type ObservationsFile,
} from '../packages/reliability-bench/src/effectiveAccess/protocolReference/contractTable';
import { runLive } from '../packages/reliability-bench/src/effectiveAccess/protocolReference/live';
import {
  X3_COMPARISON_SCHEMA,
  compareX1Cells,
  compareX1r,
  renderComparisonMarkdown,
  signedSubset,
  subsetCellKeys,
  summarize,
} from '../packages/reliability-bench/src/effectiveAccess/x3/compare';
import { findLeaks } from '../packages/reliability-bench/src/effectiveAccess/x0/report';
import {
  HOST_PACKAGES,
  X1_HOSTS,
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
import { childEnv, secretNamesIn } from '../packages/reliability-bench/src/hygiene/childEnv';
import {
  appendFailureRecord,
  verifyFailureLog,
} from '../packages/reliability-bench/src/hygiene/failureLog';
import {
  installFromLock,
  readLockedPackage,
  sriSha256,
} from '../packages/reliability-bench/src/hygiene/pinnedInstall';
import {
  PublicRedactor,
  liveRedactionContext,
  scanPublicText,
  summarizeLeaks,
} from '../packages/reliability-bench/src/hygiene/publicOutput';
import { describeFailure, execBounded } from '../packages/reliability-bench/src/swarm/exec';
import {
  hostRecords,
  predictionsCommit,
  readLedger,
  runSeries,
  type HostInstall,
} from './ea-x1-matrix';

const X3_DIR = path.join('reports', 'effective-access', 'x3');
const X1_DIR = path.join('reports', 'effective-access', 'x1');
export const HOST_PINS = path.join(X3_DIR, 'pins', 'hosts');
const WORK_ORDER = 'ea-x3-fresh-machine';

interface X3Plan {
  track: string;
  x1r: { live: { seed: number; repeats: number } };
  x1: { tuples: X1Tuple[]; hosts: X1Host[]; repetitionsPerCell: number };
}

export interface CliArgs {
  out: string;
  reps: number | null;
  x1rRepeats: number | null;
  allowDirty: boolean;
}

export function parseArgs(argv: readonly string[]): CliArgs {
  const value = (flag: string): string | undefined => {
    const index = argv.indexOf(flag);
    return index >= 0 ? argv[index + 1] : undefined;
  };
  const out = value('--out');
  if (out === undefined) throw new Error('--out DIR is required');
  const positive = (flag: string): number | null => {
    const raw = value(flag);
    if (raw === undefined) return null;
    const n = Number(raw);
    if (!Number.isInteger(n) || n < 1) throw new Error(`${flag} must be a positive integer`);
    return n;
  };
  return {
    out,
    reps: positive('--reps'),
    x1rRepeats: positive('--x1r-repeats'),
    allowDirty: argv.includes('--allow-dirty'),
  };
}

function readJson<T>(file: string): T {
  return JSON.parse(fs.readFileSync(file, 'utf8')) as T;
}

function git(repoRoot: string, args: string[]): string {
  const out = spawnSync('git', args, { cwd: repoRoot, encoding: 'utf8' });
  if (out.status !== 0) throw new Error(`git ${args.join(' ')} failed`);
  return out.stdout;
}

export function machineLabel(env: NodeJS.ProcessEnv = process.env): string {
  const hw = `${os.platform()} ${os.arch()}, ${os.cpus().length} vCPU`;
  if (env.GITHUB_ACTIONS !== 'true') return `local machine (${hw})`;
  const image = [env.ImageOS, env.ImageVersion].filter(Boolean).join(' ');
  return `GitHub Actions ubuntu-latest${image ? ` (${image})` : ''} (${hw})`;
}

/**
 * Install the three hosts from the committed lockfile and check them against what ea-x1 recorded.
 * Without `installRoot` the install goes to a fresh temp dir.
 */
export async function installPinnedHosts(
  repoRoot: string,
  recorded: readonly HostInstallRecord[],
  installRoot?: string,
): Promise<HostInstall> {
  const lockDir = path.join(repoRoot, HOST_PINS);
  const claude = HOST_PACKAGES.claude.npm;
  const expected = recorded.find((r) => r.host === 'claude');
  const { installDir } = await installFromLock({
    repoRoot,
    lockDir,
    packageName: claude,
    expectedVersion: expected?.version,
    expectedIntegrity: expected?.integrity ?? undefined,
    entry: 'install.cjs',
    installRoot,
  });
  const claudeDir = path.join(installDir, 'node_modules', ...claude.split('/'));
  const linked = await execBounded([process.execPath, 'install.cjs'], {
    cwd: claudeDir,
    env: childEnv(),
    timeoutMs: 120_000,
  });
  if (linked.status !== 0 || linked.timedOut) {
    throw new Error(`Claude Code install.cjs failed: ${describeFailure(linked, 120_000)}`);
  }
  const versions = Object.fromEntries(
    X1_HOSTS.map((host) => [host, readLockedPackage(lockDir, HOST_PACKAGES[host].npm).version]),
  ) as Record<X1Host, string>;
  const records = hostRecords(
    installDir,
    versions,
    path.join(installDir, 'node_modules', '.package-lock.json'),
  );
  const problems: string[] = [];
  for (const record of records) {
    const ref = recorded.find((r) => r.host === record.host);
    for (const field of ['version', 'integrity', 'binarySha256'] as const) {
      if (ref?.[field] !== record[field]) {
        problems.push(`${record.host} ${field} differs from the ea-x1 record`);
      }
    }
  }
  if (problems.length > 0) throw new Error(problems.join('; '));
  return { dir: installDir, records };
}

/**
 * One unit's evidence file with host session, thread and turn UUIDs, PIDs and
 * machine paths replaced by labels. A fresh redactor per unit keeps ordinals
 * stable inside the unit only.
 */
export function sanitizeEvidence(text: string, repoRoot: string): string {
  const redactor = new PublicRedactor(liveRedactionContext([repoRoot]));
  return `${JSON.stringify(redactor.value(JSON.parse(text) as unknown))}\n`;
}

function listFiles(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .flatMap((e) =>
      e.isDirectory() ? listFiles(path.join(dir, e.name)) : [path.join(dir, e.name)],
    )
    .sort();
}

/** Copy `files` (absolute source → packet-relative name) only if every one passes both scans. */
function writePackets(packetsDir: string, files: ReadonlyMap<string, string>): string[] {
  const problems: string[] = [];
  for (const [rel, src] of files) {
    const text = fs.readFileSync(src, 'utf8');
    const leaks = scanPublicText(text);
    const named = findLeaks(text);
    if (leaks.length > 0 || named.length > 0) {
      problems.push(
        `${rel}: ${summarizeLeaks(leaks)}${named.length > 0 ? `; ${named.join(', ')}` : ''}`,
      );
    }
  }
  if (problems.length > 0) return problems;
  fs.rmSync(packetsDir, { recursive: true, force: true });
  for (const [rel, src] of files) {
    const dest = path.join(packetsDir, ...rel.split('/'));
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(src, dest);
  }
  return [];
}

export async function main(
  argv = process.argv.slice(2),
  repoRoot = process.cwd(),
): Promise<number> {
  const args = parseArgs(argv);
  const startedAt = new Date().toISOString();
  const out = path.resolve(args.out);
  const runDir = path.join(out, 'run');
  const packetsDir = path.join(out, 'packets');
  if (fs.existsSync(runDir)) throw new Error(`${runDir} exists; ea-x3 runs into a fresh dir`);
  fs.mkdirSync(runDir, { recursive: true });

  const dirty = git(repoRoot, ['status', '--porcelain']).split('\n').filter(Boolean);
  if (dirty.length > 0 && !args.allowDirty) {
    throw new Error(`the checkout is not clean (${dirty.length} changed paths)`);
  }
  const commit = git(repoRoot, ['rev-parse', 'HEAD']).trim().slice(0, 12);
  const plan = readJson<X3Plan>(path.join(repoRoot, X3_DIR, 'plan.json'));
  const predictions = readJson<{ seed: number }>(path.join(repoRoot, X1_DIR, 'predictions.json'));
  const committedMatrix = readJson<X1Report>(path.join(repoRoot, X1_DIR, 'matrix.json'));
  const committedObs = readJson<ObservationsFile>(
    path.join(repoRoot, X1R_DIR, 'observations.json'),
  );
  const reps = args.reps ?? plan.x1.repetitionsPerCell;
  const x1rRepeats = args.x1rRepeats ?? plan.x1r.live.repeats;
  const log = (line: string) => process.stdout.write(`${line}\n`);

  log(`ea-x3 at ${commit} on ${machineLabel()}, Node ${process.version}`);
  const x1rCheck = checkContractTable(path.join(repoRoot, X1R_DIR));
  const x1rLog = verifyFailureLog(path.join(repoRoot, X1R_DIR, 'failures.jsonl'));
  log(`ea-x1r check mode: ${x1rCheck.ok && x1rLog.ok ? 'ok' : x1rCheck.problems.join('; ')}`);

  const x1rOut = path.join(runDir, 'x1r');
  const x1rStarted = Date.now();
  const live = await runLive({
    repoRoot,
    outDir: x1rOut,
    repeats: x1rRepeats,
    seed: plan.x1r.live.seed,
    log,
  });
  for (const failure of live.harnessErrors) {
    appendFailureRecord(path.join(x1rOut, 'failures.jsonl'), {
      workOrder: WORK_ORDER,
      outcome: 'harness_failed',
      reason: failure.error,
      detail: { step: 'ea-x1r', cellId: failure.cellId, repeat: failure.repeat },
    });
  }
  const x1rMs = Date.now() - x1rStarted;

  const hosts = await installPinnedHosts(repoRoot, committedMatrix.series[0]?.hosts ?? []);
  log(
    `hosts from lockfile: ${hosts.records.map((r) => `${r.host} ${r.reportedVersion}`).join(', ')}`,
  );
  const x1Run = path.join(runDir, 'x1');
  const x1Started = Date.now();
  for (const tuple of plan.x1.tuples) {
    await runSeries(repoRoot, { runDir: x1Run, reps }, tuple, {
      pinnedHosts: hosts,
      hosts: plan.x1.hosts,
      background: `ea-x3 fresh-machine rerun (${WORK_ORDER}): one dedicated runner job; the ea-x1r live run finished before the first series.`,
    });
  }
  const x1Ms = Date.now() - x1Started;
  const series = plan.x1.tuples.map((tuple) =>
    readJson<SeriesRecord>(path.join(x1Run, `series-${tuple}.json`)),
  );
  const units = plan.x1.tuples.flatMap((tuple) => readLedger(x1Run, tuple));
  const report = buildReport({
    units,
    series,
    seed: predictions.seed,
    repetitionsPerCell: reps,
    predictionsCommit: predictionsCommit(repoRoot),
    machine: machineLabel(),
    node: `Node ${process.version}`,
  });
  fs.writeFileSync(path.join(x1Run, 'matrix.json'), `${JSON.stringify(report, null, 2)}\n`);
  fs.writeFileSync(path.join(x1Run, 'MATRIX.md'), renderMarkdown(report));

  const freshObs = readJson<ObservationsFile>(path.join(x1rOut, 'observations.json'));
  const x1rRows = compareX1r(committedObs.observations, freshObs.observations);
  const keys = subsetCellKeys(
    signedSubset(predictions).filter(
      (c) => plan.x1.tuples.includes(c.tuple) && plan.x1.hosts.includes(c.host),
    ),
  );
  const x1Rows = compareX1Cells(committedMatrix.cells, report.cells, keys);
  const comparison = {
    schema: X3_COMPARISON_SCHEMA,
    workOrder: WORK_ORDER,
    commit,
    machine: machineLabel(),
    references: {
      x1r: path.posix.join(
        'reports',
        'effective-access',
        'protocol-reference',
        'observations.json',
      ),
      x1: path.posix.join('reports', 'effective-access', 'x1', 'matrix.json'),
    },
    summary: { x1r: summarize(x1rRows), x1: summarize(x1Rows) },
    x1r: x1rRows,
    x1: x1Rows,
  };
  fs.writeFileSync(
    path.join(runDir, 'comparison.json'),
    `${JSON.stringify(comparison, null, 2)}\n`,
  );
  fs.writeFileSync(
    path.join(runDir, 'COMPARISON.md'),
    renderComparisonMarkdown({ commit, machine: machineLabel(), x1r: x1rRows, x1: x1Rows }),
  );

  const npmVersion = spawnSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['--version'], {
    encoding: 'utf8',
    shell: process.platform === 'win32',
  });
  const manifest = {
    schema: 'mcp-watchdog/effective-access/x3-manifest/v1',
    workOrder: WORK_ORDER,
    track: plan.track,
    commit,
    checkoutClean: dirty.length === 0,
    plan: {
      file: path.posix.join('reports', 'effective-access', 'x3', 'plan.json'),
      sha256: sriSha256(path.join(repoRoot, X3_DIR, 'plan.json')),
    },
    machine: machineLabel(),
    node: process.version,
    npm: (npmVersion.stdout ?? '').trim() || 'unknown',
    startedAt,
    endedAt: new Date().toISOString(),
    secretNamedVariablesInRunnerEnv: secretNamesIn(process.env),
    hostLockfileSha256: sriSha256(path.join(repoRoot, HOST_PINS, 'package-lock.json')),
    hosts: hosts.records,
    x1r: {
      checkMode: {
        ok: x1rCheck.ok && x1rLog.ok,
        problems: [...x1rCheck.problems, ...x1rLog.problems],
      },
      live: {
        seed: plan.x1r.live.seed,
        repeats: x1rRepeats,
        runs: freshObs.observations.length,
        harnessErrors: live.harnessErrors.length,
        durationMs: x1rMs,
      },
      servers: freshObs.servers,
    },
    x1: {
      subset: 'signed',
      hosts: plan.x1.hosts,
      tuples: plan.x1.tuples,
      repetitionsPerCell: reps,
      summary: report.summary,
      durationMs: x1Ms,
    },
    comparison: comparison.summary,
  };
  fs.writeFileSync(path.join(runDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);

  const files = new Map<string, string>();
  for (const name of ['manifest.json', 'comparison.json', 'COMPARISON.md']) {
    files.set(name, path.join(runDir, name));
  }
  for (const file of listFiles(x1rOut))
    files.set(`x1r/${path.relative(x1rOut, file).split(path.sep).join('/')}`, file);
  const sanitized = path.join(runDir, 'sanitized');
  for (const file of listFiles(x1Run)) {
    const rel = `x1/${path.relative(x1Run, file).split(path.sep).join('/')}`;
    if (!rel.startsWith('x1/evidence/')) {
      files.set(rel, file);
      continue;
    }
    const dest = path.join(sanitized, ...rel.split('/'));
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, sanitizeEvidence(fs.readFileSync(file, 'utf8'), repoRoot));
    files.set(rel, dest);
  }
  const problems = writePackets(packetsDir, files);
  if (problems.length > 0) {
    process.stderr.write(
      `refusing to write packets; public-output scan failed:\n${problems.join('\n')}\n`,
    );
    return 1;
  }
  const sum = crypto.createHash('sha256');
  for (const [rel, src] of files) sum.update(rel).update(fs.readFileSync(src));
  log(
    `packets: ${files.size} files (${`sha256-${sum.digest('base64')}`}); ea-x1r ${JSON.stringify(comparison.summary.x1r)}; ea-x1 ${JSON.stringify(comparison.summary.x1)}`,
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
