#!/usr/bin/env node
/**
 * Effective Access ea-x5: detection accuracy, latency, precedence and
 * intervention of the ea-d1 diagnostic.
 *
 *   npx tsx scripts/ea-x5-detection.ts --install                 # hosts + pinned servers into <run-dir>
 *   npx tsx scripts/ea-x5-detection.ts --series <id>             # one seeded series, append-only ledger
 *   npx tsx scripts/ea-x5-detection.ts --dev <id> [--limit N] [--only S]  # development units, never counted
 *   npx tsx scripts/ea-x5-detection.ts --report                  # score -> detection.json, DETECTION.md, outcome.json
 *   npx tsx scripts/ea-x5-detection.ts --render                  # re-render DETECTION.md and outcome.json
 *
 * Series: ref-2.5.0, ref-2.6.0, x1-historical, x1-historical-confined,
 * x1-current, x7, x8-arm5. Options: --run-dir DIR (default <tmp>/ea-x5-run),
 * --reps N (default 5), --archive FILE (with --report: gzipped JSON-lines evidence bundle, leak-checked).
 * With x5/predictions-pathless.json present, --report also compares the run
 * with x5/previous/detection.json (the run before the ea-d1 path-less change).
 *
 * Deterministic track: the ea-x0 scripted model and the ea-x1r reference
 * client, mock credentials, no model API and no spend. Hosts are installed
 * from npm and the pinned servers from the committed ea-x1r lockfiles, into
 * temp dirs outside the repository. Run one series at a time with nothing
 * else started on the VM.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { installPinnedServers } from '../packages/reliability-bench/src/effectiveAccess/protocolReference/live';
import { enumerateCells } from '../packages/reliability-bench/src/effectiveAccess/protocolReference/contract';
import {
  CWD_PLACEMENTS,
  HISTORICAL_HOSTS,
  HOST_PACKAGES,
  PROBE_KINDS,
  X1_HOSTS,
  type UnitSpec as X1UnitSpec,
  type X1Host,
  type X1Tuple,
} from '../packages/reliability-bench/src/effectiveAccess/x1/matrix';
import { X7_CELLS } from '../packages/reliability-bench/src/effectiveAccess/x7/report';
import { X8_HOSTS } from '../packages/reliability-bench/src/effectiveAccess/x8/script';
import {
  SERIES,
  runReferenceUnit,
  runX1MonitoredUnit,
  runX7MonitoredUnit,
  runX8MonitoredUnit,
  type SeriesId,
  type SeriesRun,
  type UnitEvidence,
} from '../packages/reliability-bench/src/effectiveAccess/x5/series';
import type { DetectionReport } from '../packages/reliability-bench/src/effectiveAccess/x5/report';
import { findLeaks } from '../packages/reliability-bench/src/effectiveAccess/x0/report';

async function reportModule() {
  return import('../packages/reliability-bench/src/effectiveAccess/x5/report');
}

const OUT_DIR = path.join('reports', 'effective-access', 'x5');
const PREDICTIONS = path.join(OUT_DIR, 'predictions.json');
/** Predictions for the rerun after the ea-d1 path-less change, and the run it is compared with. */
const RERUN_PREDICTIONS = path.join(OUT_DIR, 'predictions-pathless.json');
const BASELINE = path.join(OUT_DIR, 'previous', 'detection.json');
const PINS = path.join('reports', 'effective-access', 'protocol-reference', 'pins');
const SERVER_PKG = '@modelcontextprotocol/server-filesystem';
const MAX_REPAIRS = 2;
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';

const NATIVE: Record<X1Host, string[]> = {
  claude: ['@anthropic-ai', 'claude-code-linux-x64', 'claude'],
  codex: ['@openai', 'codex-linux-x64', 'vendor', 'x86_64-unknown-linux-musl', 'bin', 'codex'],
  'gemini-cli': ['@google', 'gemini-cli', 'bundle', 'gemini.js'],
};

interface HostInstallRecord {
  host: X1Host;
  npmPackage: string;
  version: string;
  reportedVersion: string;
  integrity: string | null;
  binarySha256: string | null;
}

interface InstallFile {
  installedAt: string;
  hosts: Record<string, { dir: string; records: HostInstallRecord[] }>;
  servers: Array<{ version: string; entry: string; provenance: Record<string, unknown> }>;
}

interface Unit {
  key: string;
  cell: string;
  rep: number;
  run: (meta: { index: number; attempt: number; rep: number }) => Promise<UnitEvidence>;
}

function argValue(argv: readonly string[], flag: string): string | undefined {
  const index = argv.indexOf(flag);
  return index >= 0 ? argv[index + 1] : undefined;
}

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let next = state;
    next = Math.imul(next ^ (next >>> 15), next | 1);
    next ^= next + Math.imul(next ^ (next >>> 7), next | 61);
    return ((next ^ (next >>> 14)) >>> 0) / 4294967296;
  };
}

export function permute<T>(items: readonly T[], seed: number): T[] {
  const out = [...items];
  const rng = mulberry32(seed);
  for (let i = out.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rng() * (i + 1));
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}

function sri(file: string | null): string | null {
  if (file === null || !fs.existsSync(file)) return null;
  return `sha256-${crypto.createHash('sha256').update(fs.readFileSync(file)).digest('base64')}`;
}

function npmLatest(pkg: string): string {
  const out = spawnSync(npm, ['view', pkg, 'version'], {
    encoding: 'utf8',
    shell: process.platform === 'win32',
  });
  if (out.status !== 0) throw new Error(`npm view ${pkg} failed`);
  return out.stdout.trim();
}

function installHosts(dir: string, versions: Record<X1Host, string>): HostInstallRecord[] {
  if (fs.existsSync(path.join(dir, 'node_modules'))) throw new Error(`${dir} is not empty`);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), '{"name":"ea-x5-hosts","private":true}\n');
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
  if (result.status !== 0) throw new Error('npm install of the hosts failed');
  const lock = JSON.parse(fs.readFileSync(path.join(dir, 'package-lock.json'), 'utf8')) as {
    packages?: Record<string, { version?: string; integrity?: string }>;
  };
  return X1_HOSTS.map((host) => {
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
    const native = path.join(dir, 'node_modules', ...NATIVE[host]);
    return {
      host,
      npmPackage: pkg.npm,
      version: versions[host],
      reportedVersion: (reported.stdout ?? '').trim().split('\n')[0] || 'unknown',
      integrity: entry.integrity ?? null,
      binarySha256: sri(
        fs.existsSync(native) ? native : fs.existsSync(bin) ? fs.realpathSync(bin) : null,
      ),
    };
  });
}

async function install(repoRoot: string, runDir: string): Promise<void> {
  const file = path.join(runDir, 'install.json');
  if (fs.existsSync(file)) throw new Error(`${file} exists; pass an empty --run-dir`);
  fs.mkdirSync(runDir, { recursive: true });
  const latest = Object.fromEntries(
    X1_HOSTS.map((h) => [h, npmLatest(HOST_PACKAGES[h].npm)]),
  ) as Record<X1Host, string>;
  const hosts: InstallFile['hosts'] = {
    historical: {
      dir: path.join(runDir, 'hosts-historical'),
      records: installHosts(path.join(runDir, 'hosts-historical'), { ...HISTORICAL_HOSTS }),
    },
  };
  const same = X1_HOSTS.every((h) => latest[h] === HISTORICAL_HOSTS[h]);
  hosts.current = same
    ? hosts.historical
    : {
        dir: path.join(runDir, 'hosts-current'),
        records: installHosts(path.join(runDir, 'hosts-current'), latest),
      };
  const servers = await installPinnedServers(
    repoRoot,
    path.join(repoRoot, PINS),
    path.join(runDir, 'servers'),
    (line) => process.stdout.write(`${line}\n`),
  );
  const out: InstallFile = {
    installedAt: new Date().toISOString(),
    hosts,
    servers: servers.map((s) => ({ version: s.version, entry: s.entry, provenance: s.provenance })),
  };
  fs.writeFileSync(file, `${JSON.stringify(out, null, 2)}\n`);
}

function readInstall(runDir: string): InstallFile {
  return JSON.parse(fs.readFileSync(path.join(runDir, 'install.json'), 'utf8')) as InstallFile;
}

function serverEntry(inst: InstallFile, version: string): string {
  const s = inst.servers.find((x) => x.version === version);
  if (s === undefined) throw new Error(`no pinned server ${version}`);
  return s.entry;
}

function hostBinary(inst: InstallFile, set: 'historical' | 'current', host: X1Host) {
  const hosts = inst.hosts[set]!;
  const record = hosts.records.find((r) => r.host === host)!;
  return {
    host,
    binary: path.join(hosts.dir, 'node_modules', '.bin', HOST_PACKAGES[host].bin),
    version: record.version,
  };
}

function unitsFor(
  series: SeriesId,
  repoRoot: string,
  inst: InstallFile,
  reps: number,
  tmpRoot: string,
): Unit[] {
  const units: Unit[] = [];
  const range = Array.from({ length: reps }, (_, i) => i + 1);
  if (series === 'ref-2.5.0' || series === 'ref-2.6.0') {
    const version = series.slice(4);
    const entry = serverEntry(inst, version);
    for (const factors of enumerateCells().filter((c) => c.serverVersion === version)) {
      for (const rep of range) {
        units.push({
          key: `${series}/${JSON.stringify(factors)}/${rep}`,
          cell: '',
          rep,
          run: (meta) => runReferenceUnit(repoRoot, entry, factors, { series, ...meta }),
        });
      }
    }
    return units;
  }
  if (series.startsWith('x1-')) {
    const tuple = series.slice(3) as X1Tuple;
    const version = tuple === 'current' ? npmLatest(SERVER_PKG) : '2.5.0';
    const entry = serverEntry(inst, version);
    const set = tuple === 'current' ? 'current' : 'historical';
    for (const host of X1_HOSTS) {
      for (const cwd of CWD_PLACEMENTS) {
        for (const probe of PROBE_KINDS) {
          for (const rep of range) {
            const spec: X1UnitSpec = { tuple, host, cwd, probe, rep };
            units.push({
              key: `${series}/${host}/${cwd}/${probe}/${rep}`,
              cell: `${host}/${cwd}/${probe}`,
              rep,
              run: (meta) =>
                runX1MonitoredUnit({
                  repoRoot,
                  tmpRoot,
                  host: hostBinary(inst, set, host),
                  serverVersion: version,
                  serverEntry: entry,
                  confineRoots: tuple === 'historical-confined',
                  spec,
                  meta: { series, ...meta },
                }),
            });
          }
        }
      }
    }
    return units;
  }
  if (series === 'x7') {
    const hosts = inst.hosts.historical!;
    const x7Install = {
      hosts: Object.fromEntries(
        X1_HOSTS.map((host) => {
          const native = path.join(hosts.dir, 'node_modules', ...NATIVE[host]);
          return [
            host,
            {
              binary: path.join(hosts.dir, 'node_modules', '.bin', HOST_PACKAGES[host].bin),
              nativeBinary: fs.existsSync(native) ? native : null,
            },
          ];
        }),
      ),
      serverEntry: serverEntry(inst, '2.5.0'),
    };
    const ptyDriver = path.join(repoRoot, 'scripts', 'ea-x7-pty-drive.py');
    for (const { subject, cell } of X7_CELLS) {
      for (const rep of range) {
        units.push({
          key: `x7/${subject}/${cell}/${rep}`,
          cell: `${subject}/${cell}`,
          rep,
          run: (meta) =>
            runX7MonitoredUnit({
              repoRoot,
              install: x7Install,
              subject,
              cell,
              ptyDriver,
              meta: { series, ...meta },
            }),
        });
      }
    }
    return units;
  }
  for (const host of X8_HOSTS) {
    for (const rep of range) {
      units.push({
        key: `x8-arm5/${host}/${rep}`,
        cell: host,
        rep,
        run: (meta) =>
          runX8MonitoredUnit({
            repoRoot,
            install: hostBinary(inst, 'historical', host),
            serverEntry: serverEntry(inst, '2.5.0'),
            meta: { series, ...meta },
          }),
      });
    }
  }
  return units;
}

function seriesSeed(seed: number, series: SeriesId): number {
  return seed + SERIES.indexOf(series);
}

function brief(e: UnitEvidence): string {
  const flags = e.logs.reduce(
    (n, l) => n + (l.flagsText ?? '').split('\n').filter((x) => x.includes('"kind"')).length,
    0,
  );
  return `${e.harnessError ?? 'ok'} logs=${e.logs.length} flag-lines=${flags} (${e.durationMs} ms)`;
}

async function runSeries(
  repoRoot: string,
  runDir: string,
  series: SeriesId,
  reps: number,
  dev: { limit: number; only: string | null } | null,
): Promise<void> {
  const inst = readInstall(runDir);
  const predictions = JSON.parse(fs.readFileSync(path.join(repoRoot, PREDICTIONS), 'utf8')) as {
    seed: number;
  };
  const base = dev ? path.join(runDir, 'dev') : runDir;
  const seriesFile = path.join(base, `series-${series}.json`);
  if (!dev && fs.existsSync(seriesFile)) {
    throw new Error(`series ${series} already ran in ${runDir}; the ledger is append-only`);
  }
  const evidenceDir = path.join(base, 'evidence', series);
  fs.mkdirSync(evidenceDir, { recursive: true });
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), `ea-x5-units-${series}-`));
  const resolvedAt = new Date().toISOString();
  const npmLatestAtStart = npmLatest(SERVER_PKG);
  const all = permute(
    unitsFor(series, repoRoot, inst, reps, tmpRoot),
    seriesSeed(predictions.seed, series),
  );
  const order = dev
    ? all.filter((u) => dev.only === null || u.key.includes(dev.only)).slice(0, dev.limit)
    : all;
  const startedAt = new Date().toISOString();
  const loadAvgStart = os.loadavg()[0] ?? 0;
  const repairs: SeriesRun['repairs'] = [];

  const runOne = async (index: number, attempt: number): Promise<UnitEvidence> => {
    const unit = order[index]!;
    let evidence: UnitEvidence;
    try {
      evidence = await unit.run({ index, attempt, rep: unit.rep });
    } catch (error) {
      evidence = {
        schema: 'mcp-watchdog/effective-access-x5-unit/v1',
        series,
        index,
        attempt,
        cell: unit.cell,
        rep: unit.rep,
        host: '',
        startedAtIso: new Date().toISOString(),
        durationMs: 0,
        loadAvg1: os.loadavg()[0] ?? 0,
        harnessError: `runner threw: ${error instanceof Error ? error.message : String(error)}`,
        logs: [],
        files: {},
        consumerReceipts: null,
        modelRequests: null,
        reference: null,
      };
    }
    const name = `${String(index).padStart(3, '0')}-a${attempt}.json`;
    fs.writeFileSync(path.join(evidenceDir, name), JSON.stringify(evidence));
    fs.appendFileSync(
      path.join(base, `ledger-${series}.jsonl`),
      `${JSON.stringify({ index, attempt, key: unit.key, cell: evidence.cell, rep: unit.rep, harnessError: evidence.harnessError, durationMs: evidence.durationMs, startedAtIso: evidence.startedAtIso })}\n`,
    );
    process.stdout.write(
      `${series} ${index + 1}/${order.length} a${attempt} ${evidence.cell}: ${brief(evidence)}\n`,
    );
    return evidence;
  };

  const failed: number[] = [];
  for (let index = 0; index < order.length; index += 1) {
    const e = await runOne(index, 1);
    if (e.harnessError !== null) failed.push(index);
  }
  for (const index of failed) {
    for (let attempt = 2; attempt <= MAX_REPAIRS + 1; attempt += 1) {
      const e = await runOne(index, attempt);
      repairs.push({
        unit: order[index]!.key,
        attempt,
        reason: `rerun after harness failure on attempt ${attempt - 1}`,
      });
      if (e.harnessError === null) break;
    }
  }
  const record: SeriesRun = {
    series,
    seriesSeed: seriesSeed(predictions.seed, series),
    resolvedAt,
    npmLatestServerAtStart: npmLatestAtStart,
    hosts: series.startsWith('ref-')
      ? []
      : (inst.hosts[series === 'x1-current' ? 'current' : 'historical']?.records ?? []),
    servers: inst.servers.map((s) => ({ version: s.version, ...s.provenance })),
    startedAt,
    endedAt: new Date().toISOString(),
    loadAvgStart: Math.round(loadAvgStart * 100) / 100,
    loadAvgEnd: Math.round((os.loadavg()[0] ?? 0) * 100) / 100,
    units: order.length,
    order: order.map((u) => u.key),
    repairs,
  };
  fs.writeFileSync(seriesFile, `${JSON.stringify(record, null, 2)}\n`);
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}

function readEvidence(runDir: string, series: SeriesId): UnitEvidence[] {
  const dir = path.join(runDir, 'evidence', series);
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith('.json'))
    .sort()
    .map((f) => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')) as UnitEvidence);
}

async function writeReport(repoRoot: string, report: DetectionReport): Promise<void> {
  const { renderDetectionMarkdown, detectionOutcome } = await reportModule();
  const json = `${JSON.stringify(report, null, 2)}\n`;
  const md = renderDetectionMarkdown(report);
  const outcome = `${JSON.stringify(detectionOutcome(report), null, 2)}\n`;
  const leaks = [...findLeaks(json), ...findLeaks(md), ...findLeaks(outcome)];
  if (leaks.length > 0) {
    throw new Error(`refusing to write the report: it contains ${[...new Set(leaks)].join(', ')}`);
  }
  const out = path.join(repoRoot, OUT_DIR);
  fs.mkdirSync(out, { recursive: true });
  fs.writeFileSync(path.join(out, 'detection.json'), json);
  fs.writeFileSync(path.join(out, 'DETECTION.md'), md);
  fs.writeFileSync(path.join(out, 'outcome.json'), outcome);
}

/**
 * Machine roots become labels and ids become stable placeholders, so equal
 * strings stay equal and the archive can still be rescored.
 */
function archiveRedactor(runDir: string): (line: string) => string {
  const roots: Array<[string, string]> = [
    [runDir, '<run>'],
    [process.cwd(), '<repo>'],
    [os.homedir(), '<home>'],
    [os.tmpdir(), '<tmp>'],
  ];
  const ids = new Map<string, string>();
  const idOf = (kind: string) => (value: string) => {
    const key = value.toLowerCase();
    if (!ids.has(key)) ids.set(key, `<${kind}-${ids.size + 1}>`);
    return ids.get(key)!;
  };
  return (line) => {
    let out = line;
    for (const [value, label] of roots) {
      const escaped = value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      out = out.replace(
        new RegExp(`(?<=^|[^A-Za-z0-9._-]|\\\\n)${escaped}(?=[/"\\\\]|$)`, 'g'),
        label,
      );
    }
    out = out.replace(/(^|[\s"'(=:])\/(tmp|home|agent|Users|root|var|private)\//g, '$1<abs>/$2/');
    out = out.replace(
      /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi,
      idOf('uuid'),
    );
    return out.replace(/\b[0-9a-f]{40,64}\b/gi, idOf('hex'));
  };
}

/** Gzipped JSON lines: every series record, ledger line and unit, redacted; refused if any line still leaks. */
function writeArchive(
  file: string,
  runDir: string,
  runs: readonly SeriesRun[],
  evidence: readonly UnitEvidence[],
): void {
  const lines: string[] = [];
  for (const run of runs) {
    lines.push(JSON.stringify({ kind: 'series', run }));
    const ledger = path.join(runDir, `ledger-${run.series}.jsonl`);
    if (fs.existsSync(ledger)) {
      for (const l of fs.readFileSync(ledger, 'utf8').split('\n')) {
        if (l.trim() !== '')
          lines.push(JSON.stringify({ kind: 'ledger', series: run.series, line: l }));
      }
    }
  }
  for (const unit of evidence) lines.push(JSON.stringify({ kind: 'unit', unit }));
  const redact = archiveRedactor(runDir);
  const leaks = new Set(lines.flatMap((l, i) => findLeaks((lines[i] = redact(l)))));
  if (leaks.size > 0) {
    throw new Error(`refusing to write the archive: it contains ${[...leaks].join(', ')}`);
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, zlib.gzipSync(`${lines.join('\n')}\n`));
}

function predictionsRef(
  repoRoot: string,
  rel = PREDICTIONS,
): { path: string; sha256: string; commit: string } {
  const text = fs.readFileSync(path.join(repoRoot, rel), 'utf8');
  const commit = execFileSync('git', ['log', '--diff-filter=A', '--format=%h', '--', rel], {
    cwd: repoRoot,
    encoding: 'utf8',
  })
    .trim()
    .split('\n')
    .pop();
  return {
    path: rel.split(path.sep).join('/'),
    sha256: `sha256-${crypto.createHash('sha256').update(text).digest('base64')}`,
    commit: commit || 'uncommitted',
  };
}

export async function main(
  argv = process.argv.slice(2),
  repoRoot = process.cwd(),
): Promise<number> {
  const runDir = path.resolve(argValue(argv, '--run-dir') ?? path.join(os.tmpdir(), 'ea-x5-run'));
  const reps = Number(argValue(argv, '--reps') ?? '5');
  if (argv.includes('--install')) {
    await install(repoRoot, runDir);
    return 0;
  }
  if (argv.includes('--render')) {
    const report = JSON.parse(
      fs.readFileSync(path.join(repoRoot, OUT_DIR, 'detection.json'), 'utf8'),
    ) as DetectionReport;
    await writeReport(repoRoot, report);
    return 0;
  }
  const seriesArg = argValue(argv, '--series') ?? argValue(argv, '--dev');
  if (seriesArg !== undefined) {
    if (!SERIES.includes(seriesArg as SeriesId)) {
      throw new Error(`series must be one of ${SERIES.join(', ')}`);
    }
    const dev = argv.includes('--dev')
      ? { limit: Number(argValue(argv, '--limit') ?? '3'), only: argValue(argv, '--only') ?? null }
      : null;
    await runSeries(repoRoot, runDir, seriesArg as SeriesId, reps, dev);
    return 0;
  }
  if (argv.includes('--report')) {
    const runs: SeriesRun[] = [];
    const evidence: UnitEvidence[] = [];
    for (const series of SERIES) {
      const file = path.join(runDir, `series-${series}.json`);
      if (!fs.existsSync(file)) continue;
      runs.push(JSON.parse(fs.readFileSync(file, 'utf8')) as SeriesRun);
      evidence.push(...readEvidence(runDir, series));
    }
    const { buildDetectionReport, renderDetectionMarkdown } = await reportModule();
    const report = buildDetectionReport({
      evidence,
      runs,
      predictions: JSON.parse(fs.readFileSync(path.join(repoRoot, PREDICTIONS), 'utf8')) as unknown,
      predictionsRef: predictionsRef(repoRoot),
      repetitionsPerCell: reps,
      machine: `Cursor Cloud VM (${os.platform()} ${os.arch()}, ${os.cpus().length} vCPU)`,
      node: `Node ${process.version}`,
      x6HarnessOnMain: fs.existsSync(
        path.join(repoRoot, 'packages', 'reliability-bench', 'src', 'effectiveAccess', 'x6'),
      ),
      ...(fs.existsSync(path.join(repoRoot, RERUN_PREDICTIONS))
        ? {
            rerun: {
              predictions: JSON.parse(
                fs.readFileSync(path.join(repoRoot, RERUN_PREDICTIONS), 'utf8'),
              ) as unknown,
              predictionsRef: predictionsRef(repoRoot, RERUN_PREDICTIONS),
              baseline: fs.existsSync(path.join(repoRoot, BASELINE))
                ? (JSON.parse(fs.readFileSync(path.join(repoRoot, BASELINE), 'utf8')) as unknown)
                : null,
              baselinePath: BASELINE.split(path.sep).join('/'),
            },
          }
        : {}),
    });
    await writeReport(repoRoot, report);
    const archive = argValue(argv, '--archive');
    if (archive !== undefined) writeArchive(path.resolve(archive), runDir, runs, evidence);
    process.stdout.write(`${renderDetectionMarkdown(report)}\n`);
    return 0;
  }
  process.stdout.write(
    'usage: ea-x5-detection.ts --install | --series <id> | --dev <id> | --report | --render\n',
  );
  return 2;
}

if (require.main === module) {
  main().then(
    (code) => process.exit(code),
    (error: unknown) => {
      process.stderr.write(
        `${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`,
      );
      process.exit(1);
    },
  );
}
