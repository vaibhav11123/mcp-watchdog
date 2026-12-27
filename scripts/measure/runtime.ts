#!/usr/bin/env node
/**
 * Dev-only runtime measurements for the terminal CLI (`dist/cli.js`), complementing the
 * size/build/activation baseline:
 *
 *   - first-result latency, cold (page cache dropped) and warm, against local fixtures
 *   - diagnostic latency per server and at fleet scale (1, 10, 50 synthetic servers)
 *   - child-process count and peak memory during a run (Linux /proc, macOS ps)
 *   - leftover processes and temp/home/cwd files after exit (shutdown cleanup)
 *   - network syscalls of idle and stdio-only paths (Linux strace)
 *   - agent context cost of `--help` and `doctor` JSON, compact and --full
 *
 *   npm run build && npm run measure:runtime -- [--out file.json] [--repeats N]
 *       [--cold-repeats N] [--drop-caches] [--quick] [--only id,id]
 *
 * --drop-caches runs `sudo -n` to drop the Linux page cache before each cold sample; without
 * it, cold latency is reported as unavailable. Fixtures are local only: a dependency-free
 * stdio server (stdio-fixture-server.mjs) and the Streamable HTTP fixture
 * (scripts/fixture-mcp-server.ts). Output never contains env or header values.
 */
import { spawn, spawnSync, execFileSync, type ChildProcess } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {
  RESULT_SCHEMA,
  TOKEN_METHOD,
  addedEntries,
  buildFleetConfig,
  contextCost,
  descendantsOf,
  fleetSize,
  parseHarnessArgs,
  parseProcStat,
  parsePsTable,
  parseStraceNetwork,
  parseVmRssKb,
  round,
  spillPath,
  summarize,
  type ContextCost,
  type FleetSpec,
  type HarnessArgs,
  type NetworkSyscalls,
  type ProcEntry,
} from './runtimeLib';

const repoRoot = path.resolve(__dirname, '..', '..');
const cliBin = path.join(repoRoot, 'bin', 'mcp-watchdog.mjs');
const cliBundle = path.join(repoRoot, 'dist', 'cli.js');
const stdioFixture = path.join(__dirname, 'stdio-fixture-server.mjs');
const httpFixture = path.join(repoRoot, 'scripts', 'fixture-mcp-server.ts');
const LEFTOVER_GRACE_MS = 1_000;
const SAMPLE_MS_PROC = 20;
const SAMPLE_MS_PS = 50;

interface Scenario {
  id: string;
  description: string;
  args: string[];
  fleet?: FleetSpec;
  cold?: boolean;
  network?: boolean;
  full?: boolean;
  maxRepeats?: number;
}

const SCENARIOS: Scenario[] = [
  { id: 'help', description: '`--help`', args: ['--help'], cold: true, network: true },
  {
    id: 'no-config',
    description: '`doctor` with no MCP config (idle path)',
    args: ['doctor'],
    network: true,
  },
  {
    id: 'stdio-1',
    description: '`doctor`, 1 healthy stdio server',
    args: ['doctor'],
    fleet: { healthy: 1 },
    cold: true,
    network: true,
    full: true,
  },
  {
    id: 'http-1',
    description: '`doctor`, 1 healthy Streamable HTTP server (loopback)',
    args: ['doctor'],
    fleet: { healthy: 0, http: 1 },
    network: true,
  },
  {
    id: 'stdio-10',
    description: '`doctor`, 10 healthy stdio servers',
    args: ['doctor'],
    fleet: { healthy: 10 },
    network: true,
    full: true,
  },
  {
    id: 'stdio-50',
    description: '`doctor`, 50 healthy stdio servers',
    args: ['doctor'],
    fleet: { healthy: 50 },
    full: true,
  },
  {
    id: 'mixed-50',
    description: '`doctor`, 45 healthy stdio + 3 missing binary + 2 refused HTTP',
    args: ['doctor'],
    fleet: { healthy: 45, missingBinary: 3, refusedHttp: 2 },
    full: true,
  },
  {
    id: 'hang-10',
    description: '`doctor`, 9 healthy stdio + 1 stdio server that never answers',
    args: ['doctor'],
    fleet: { healthy: 9, hang: 1 },
    maxRepeats: 3,
  },
];

interface RunResult {
  exitCode: number | null;
  signal: string | null;
  firstByteMs: number | null;
  exitMs: number;
  stdout: string;
  stderrBytes: number;
}

interface ProcessSample {
  peakDescendants: number;
  peakFixtureChildren: number;
  peakCliRssKb: number | null;
  peakTreeRssKb: number | null;
  samples: number;
  sampleIntervalMs: number;
  method: string;
}

interface Unavailable {
  measurement: string;
  reason: string;
}

interface Workspace {
  root: string;
  project: string;
  home: string;
  tmp: string;
}

function log(msg: string): void {
  process.stderr.write(`[measure] ${msg}\n`);
}

function loadavg(): number[] | null {
  return process.platform === 'win32' ? null : os.loadavg().map((v) => round(v, 2));
}

function cliEnv(ws: Workspace): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH ?? '',
    HOME: ws.home,
    USERPROFILE: ws.home,
    TMPDIR: ws.tmp,
    TMP: ws.tmp,
    TEMP: ws.tmp,
  };
  for (const k of ['SystemRoot', 'SYSTEMROOT', 'windir', 'ComSpec', 'PATHEXT', 'Path']) {
    if (process.env[k] !== undefined) env[k] = process.env[k];
  }
  return env;
}

function makeWorkspace(base: string, id: string): Workspace {
  const root = path.join(base, id);
  const ws = {
    root,
    project: path.join(root, 'project'),
    home: path.join(root, 'home'),
    tmp: path.join(root, 'tmp'),
  };
  for (const d of [ws.project, ws.home, ws.tmp]) fs.mkdirSync(d, { recursive: true });
  return ws;
}

function listTree(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string, rel: string): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      out.push(e.isDirectory() ? `${r}/` : r);
      if (e.isDirectory()) walk(path.join(d, e.name), r);
    }
  };
  walk(dir, '');
  return out.sort();
}

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

function procTable(): ProcEntry[] {
  const out: ProcEntry[] = [];
  for (const name of fs.readdirSync('/proc')) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const e = parseProcStat(fs.readFileSync(`/proc/${name}/stat`, 'utf8'));
      if (e) out.push(e);
    } catch {
      // Process exited between readdir and read.
    }
  }
  return out;
}

function procCmdline(pid: number): string {
  try {
    return fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').replace(/\0/g, ' ');
  } catch {
    return '';
  }
}

function procRssKb(pid: number): number | null {
  try {
    return parseVmRssKb(fs.readFileSync(`/proc/${pid}/status`, 'utf8'));
  } catch {
    return null;
  }
}

function psTable(): ProcEntry[] {
  try {
    return parsePsTable(
      execFileSync('ps', ['-A', '-o', 'pid=,ppid=,rss=,command='], {
        encoding: 'utf8',
        maxBuffer: 16 * 1024 * 1024,
      }),
    );
  } catch {
    return [];
  }
}

const procSampling: 'proc' | 'ps' | null =
  process.platform === 'linux' && fs.existsSync('/proc/self/stat')
    ? 'proc'
    : process.platform === 'darwin'
      ? 'ps'
      : null;

function markerProcesses(marker: string): number[] {
  if (procSampling === 'proc') {
    return procTable()
      .filter((e) => e.pid !== process.pid && procCmdline(e.pid).includes(marker))
      .map((e) => e.pid);
  }
  if (procSampling === 'ps') {
    return psTable()
      .filter((e) => e.pid !== process.pid && (e.command ?? '').includes(marker))
      .map((e) => e.pid);
  }
  return [];
}

/** Kills this scenario's own fixture processes (found by their unique marker) by PID. */
function reap(pids: readonly number[]): void {
  for (const pid of pids) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // Already gone.
    }
  }
}

class Sampler {
  private timer: NodeJS.Timeout | null = null;
  private readonly result: ProcessSample;

  constructor(
    private readonly rootPid: number,
    private readonly marker: string,
  ) {
    this.result = {
      peakDescendants: 0,
      peakFixtureChildren: 0,
      peakCliRssKb: null,
      peakTreeRssKb: null,
      samples: 0,
      sampleIntervalMs: procSampling === 'proc' ? SAMPLE_MS_PROC : SAMPLE_MS_PS,
      method: procSampling === 'proc' ? '/proc polling' : 'ps polling',
    };
  }

  start(): void {
    this.sample();
    this.timer = setInterval(() => this.sample(), this.result.sampleIntervalMs);
  }

  stop(): ProcessSample {
    if (this.timer) clearInterval(this.timer);
    return this.result;
  }

  private sample(): void {
    const table = procSampling === 'proc' ? procTable() : psTable();
    if (!table.some((e) => e.pid === this.rootPid)) return;
    const desc = descendantsOf(this.rootPid, table);
    const rss = (pid: number): number | null =>
      procSampling === 'proc' ? procRssKb(pid) : (table.find((e) => e.pid === pid)?.rssKb ?? null);
    const command = (pid: number): string =>
      procSampling === 'proc'
        ? procCmdline(pid)
        : (table.find((e) => e.pid === pid)?.command ?? '');
    let fixtures = 0;
    let treeRss = rss(this.rootPid) ?? 0;
    for (const pid of desc) {
      if (command(pid).includes(this.marker)) fixtures++;
      treeRss += rss(pid) ?? 0;
    }
    const cliRss = rss(this.rootPid);
    const r = this.result;
    r.samples++;
    r.peakDescendants = Math.max(r.peakDescendants, desc.size);
    r.peakFixtureChildren = Math.max(r.peakFixtureChildren, fixtures);
    if (cliRss !== null) r.peakCliRssKb = Math.max(r.peakCliRssKb ?? 0, cliRss);
    r.peakTreeRssKb = Math.max(r.peakTreeRssKb ?? 0, treeRss);
  }
}

function runCli(
  args: string[],
  ws: Workspace,
  opts: { marker?: string; sample?: boolean; straceLog?: string } = {},
): Promise<RunResult & { process?: ProcessSample }> {
  return new Promise((resolve, reject) => {
    const argv = [cliBin, ...args];
    const t0 = performance.now();
    const child: ChildProcess = opts.straceLog
      ? spawn(
          'strace',
          [
            '-f',
            '-qq',
            '-e',
            'trace=socket,connect',
            '-o',
            opts.straceLog,
            process.execPath,
            ...argv,
          ],
          { cwd: ws.project, env: cliEnv(ws), stdio: ['ignore', 'pipe', 'pipe'] },
        )
      : spawn(process.execPath, argv, {
          cwd: ws.project,
          env: cliEnv(ws),
          stdio: ['ignore', 'pipe', 'pipe'],
        });
    let firstByteMs: number | null = null;
    const out: Buffer[] = [];
    let stderrBytes = 0;
    const sampler =
      opts.sample && procSampling && child.pid ? new Sampler(child.pid, opts.marker ?? '\0') : null;
    sampler?.start();
    child.stdout!.on('data', (c: Buffer) => {
      if (firstByteMs === null) firstByteMs = performance.now() - t0;
      out.push(c);
    });
    child.stderr!.on('data', (c: Buffer) => {
      stderrBytes += c.length;
    });
    child.once('error', reject);
    child.once('close', (code, signal) => {
      const exitMs = performance.now() - t0;
      resolve({
        exitCode: code,
        signal,
        firstByteMs: firstByteMs === null ? null : round(firstByteMs),
        exitMs: round(exitMs),
        stdout: Buffer.concat(out).toString('utf8'),
        stderrBytes,
        process: sampler?.stop(),
      });
    });
  });
}

function canDropCaches(): boolean {
  if (process.platform !== 'linux') return false;
  return spawnSync('sudo', ['-n', 'true'], { stdio: 'ignore' }).status === 0;
}

function dropCaches(): boolean {
  return (
    spawnSync('sudo', ['-n', 'sh', '-c', 'sync; echo 3 > /proc/sys/vm/drop_caches'], {
      stdio: 'ignore',
    }).status === 0
  );
}

function straceVersion(): string | null {
  if (process.platform !== 'linux') return null;
  const r = spawnSync('strace', ['-V'], { encoding: 'utf8' });
  return r.status === 0 ? (r.stdout.split('\n')[0] ?? '').trim() : null;
}

function git(args: string[]): string | null {
  const r = spawnSync('git', args, { cwd: repoRoot, encoding: 'utf8' });
  return r.status === 0 ? r.stdout.trim() : null;
}

function environment(strace: string | null, dropCachesAvailable: boolean): Record<string, unknown> {
  const cpus = os.cpus();
  const bundle = fs.readFileSync(cliBundle);
  let sdkVersion: string | null = null;
  try {
    sdkVersion = JSON.parse(
      fs.readFileSync(
        path.join(repoRoot, 'node_modules', '@modelcontextprotocol', 'sdk', 'package.json'),
        'utf8',
      ),
    ).version;
  } catch {
    sdkVersion = null;
  }
  return {
    os: { platform: process.platform, type: os.type(), release: os.release(), arch: os.arch() },
    node: process.version,
    cpu: { model: cpus[0]?.model ?? null, count: cpus.length },
    totalMemMb: Math.round(os.totalmem() / 1024 / 1024),
    commit: git(['rev-parse', 'HEAD']),
    dirty: (git(['status', '--porcelain']) ?? '').length > 0,
    cliBundle: {
      path: 'dist/cli.js',
      bytes: bundle.length,
      sha256: createHash('sha256').update(bundle).digest('hex'),
    },
    sdkVersion,
    tools: {
      processSampling: procSampling,
      strace,
      dropCaches: dropCachesAvailable,
    },
    loadavgAtStart: loadavg(),
  };
}

async function startHttpFixture(): Promise<{ url: string; child: ChildProcess } | null> {
  const port = await freePort();
  let tsxCli: string;
  try {
    tsxCli = require.resolve('tsx/cli');
  } catch {
    return null;
  }
  const child = spawn(process.execPath, [tsxCli, httpFixture, String(port)], {
    cwd: repoRoot,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const ready = await new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => resolve(false), 20_000);
    child.stdout!.on('data', (c: Buffer) => {
      if (c.toString('utf8').includes('listening')) {
        clearTimeout(timer);
        resolve(true);
      }
    });
    child.once('exit', () => {
      clearTimeout(timer);
      resolve(false);
    });
  });
  if (!ready) {
    child.kill();
    return null;
  }
  return { url: `http://127.0.0.1:${port}/mcp`, child };
}

interface ScenarioResult {
  id: string;
  description: string;
  servers: number;
  exitCodes: number[];
  cwdPathBytes: number;
  latency?: {
    cold?: {
      method: string;
      firstByteMs: ReturnType<typeof summarize>;
      exitMs: ReturnType<typeof summarize>;
    };
    warm: {
      firstByteMs: ReturnType<typeof summarize>;
      exitMs: ReturnType<typeof summarize>;
      perServerMs: number | null;
    };
  };
  process?: ProcessSample & {
    leftoverAtExit: number;
    leftoverAfterGrace: number;
    leftoverGraceMs: number;
    killedByHarness: number;
    exitMs: number;
  };
  writes?: { project: string[]; home: string[]; tmp: string[] };
  network?: NetworkSyscalls & { method: string };
  context?: {
    /** stdout; above the CLI's byte budget this is a pointer and spillFile is the file. */
    compact: ContextCost & { spilled: boolean; spillFile?: ContextCost };
    full?: ContextCost;
  };
  /** Fixture processes still alive the instant a timed run exited, summed over timed runs. */
  aliveAtExitTimedRuns?: number;
  loadavg?: { before: number[] | null; after: number[] | null };
}

async function measureScenario(
  sc: Scenario,
  base: string,
  args: HarnessArgs,
  fixtures: { httpUrl: string | null; refusedUrl: string },
  caps: { dropCaches: boolean; strace: string | null },
): Promise<ScenarioResult | Unavailable> {
  if (sc.fleet?.http && !fixtures.httpUrl) {
    return { measurement: `scenario ${sc.id}`, reason: 'HTTP fixture did not start' };
  }
  const marker = `mwd-measure-${randomBytes(6).toString('hex')}`;
  const workspace = (suffix: string): Workspace => {
    const w = makeWorkspace(base, `${sc.id}${suffix}`);
    if (sc.fleet) {
      const cfg = buildFleetConfig(sc.fleet, {
        nodePath: process.execPath,
        fixturePath: stdioFixture,
        marker,
        httpUrl: fixtures.httpUrl ?? undefined,
        refusedUrl: fixtures.refusedUrl,
      });
      fs.writeFileSync(path.join(w.project, '.mcp.json'), `${JSON.stringify(cfg, null, 2)}\n`);
    }
    return w;
  };
  const ws = workspace('');
  const result: ScenarioResult = {
    id: sc.id,
    description: sc.description,
    servers: sc.fleet ? fleetSize(sc.fleet) : 0,
    exitCodes: [],
    cwdPathBytes: Buffer.byteLength(ws.project, 'utf8'),
    loadavg: { before: loadavg(), after: null },
  };
  const noteExit = (r: RunResult): void => {
    if (r.exitCode !== null && !result.exitCodes.includes(r.exitCode)) {
      result.exitCodes.push(r.exitCode);
    }
  };
  // Timed runs reap leftovers right away so they never accumulate across samples;
  // the instrumented run counts them after a grace period.
  let aliveAtExitTimedRuns = 0;
  const record = (r: RunResult): void => {
    noteExit(r);
    const alive = markerProcesses(marker);
    aliveAtExitTimedRuns += alive.length;
    reap(alive);
  };

  let cold: NonNullable<ScenarioResult['latency']>['cold'];
  if (sc.cold && args.coldRepeats > 0) {
    if (caps.dropCaches) {
      const first: number[] = [];
      const exit: number[] = [];
      for (let i = 0; i < args.coldRepeats; i++) {
        if (!dropCaches()) break;
        const r = await runCli(sc.args, ws);
        record(r);
        if (r.firstByteMs !== null) first.push(r.firstByteMs);
        exit.push(r.exitMs);
      }
      cold = {
        method: 'Linux page cache dropped (sudo) before each sample',
        firstByteMs: summarize(first),
        exitMs: summarize(exit),
      };
    }
  }

  const repeats = Math.min(args.repeats, sc.maxRepeats ?? args.repeats);
  record(await runCli(sc.args, ws));
  const first: number[] = [];
  const exit: number[] = [];
  let compactOut = '';
  for (let i = 0; i < repeats; i++) {
    const r = await runCli(sc.args, ws);
    record(r);
    if (r.firstByteMs !== null) first.push(r.firstByteMs);
    exit.push(r.exitMs);
    compactOut = r.stdout;
  }
  const warmExit = summarize(exit);
  result.latency = {
    ...(cold ? { cold } : {}),
    warm: {
      firstByteMs: summarize(first),
      exitMs: warmExit,
      perServerMs:
        result.servers > 0 && warmExit.median !== null
          ? round(warmExit.median / result.servers)
          : null,
    },
  };
  const spilled = spillPath(compactOut);
  let spillFile: ContextCost | undefined;
  if (spilled) {
    try {
      spillFile = contextCost(fs.readFileSync(spilled, 'utf8'));
    } catch {
      spillFile = undefined;
    }
  }
  result.context = {
    compact: { ...contextCost(compactOut), spilled: spilled !== null, spillFile },
  };
  if (sc.full) {
    const r = await runCli([...sc.args, '--full'], ws);
    record(r);
    result.context.full = contextCost(r.stdout);
  }

  if (procSampling) {
    // A fresh workspace, so files earlier runs created still count as writes.
    const iws = workspace('-instrumented');
    const before = {
      project: listTree(iws.project),
      home: listTree(iws.home),
      tmp: listTree(iws.tmp),
    };
    const r = await runCli(sc.args, iws, { marker, sample: true });
    noteExit(r);
    const atExit = markerProcesses(marker);
    await new Promise((res) => setTimeout(res, LEFTOVER_GRACE_MS));
    const afterGrace = markerProcesses(marker);
    reap(afterGrace);
    result.process = {
      ...r.process!,
      leftoverAtExit: atExit.length,
      leftoverAfterGrace: afterGrace.length,
      leftoverGraceMs: LEFTOVER_GRACE_MS,
      killedByHarness: afterGrace.length,
      exitMs: r.exitMs,
    };
    result.writes = {
      project: addedEntries(before.project, listTree(iws.project)),
      home: addedEntries(before.home, listTree(iws.home)),
      tmp: addedEntries(before.tmp, listTree(iws.tmp)),
    };
  }

  if (sc.network && caps.strace) {
    const logPath = path.join(ws.root, 'strace.log');
    const r = await runCli(sc.args, ws, { straceLog: logPath });
    record(r);
    const parsed = parseStraceNetwork(fs.readFileSync(logPath, 'utf8'));
    fs.rmSync(logPath, { force: true });
    result.network = { ...parsed, method: 'strace -f -e trace=socket,connect (CLI and children)' };
  }

  result.aliveAtExitTimedRuns = aliveAtExitTimedRuns;
  result.loadavg!.after = loadavg();
  return result;
}

async function main(): Promise<void> {
  const args = parseHarnessArgs(process.argv.slice(2));
  if (!fs.existsSync(cliBundle)) {
    process.stderr.write('dist/cli.js is missing; run `npm run build` first.\n');
    process.exit(2);
  }
  const unavailable: Unavailable[] = [];
  const strace = straceVersion();
  const dropOk = args.dropCaches && canDropCaches();
  if (!dropOk) {
    unavailable.push({
      measurement: 'cold first-result latency',
      reason: args.dropCaches
        ? 'page cache cannot be dropped here (needs Linux and passwordless sudo)'
        : 'not requested; pass --drop-caches on Linux with passwordless sudo',
    });
  }
  if (!procSampling) {
    unavailable.push({
      measurement: 'child-process count, peak memory, leftover processes, file writes',
      reason: `no process sampler for ${process.platform} (Linux /proc and macOS ps only)`,
    });
  }
  if (!strace) {
    unavailable.push({
      measurement: 'network syscalls',
      reason: 'needs Linux with strace installed',
    });
  }
  unavailable.push(
    {
      measurement: 'extension activation, idle CPU and memory',
      reason: 'needs a VS Code extension host; this harness is headless and measures the CLI only',
    },
    {
      measurement: 'extension idle network (telemetry, cloud bridge)',
      reason: 'needs a VS Code extension host under a syscall or proxy recorder; not run headless',
    },
  );

  const env = environment(strace, dropOk);
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'mwd-measure-'));
  const refusedPort = await freePort();
  const http = await startHttpFixture();
  if (!http)
    unavailable.push({ measurement: 'scenario http-1', reason: 'HTTP fixture did not start' });

  const scenarios: ScenarioResult[] = [];
  try {
    for (const sc of SCENARIOS) {
      if (args.only && !args.only.includes(sc.id)) continue;
      log(`${sc.id}: ${sc.description}`);
      const r = await measureScenario(
        sc,
        base,
        args,
        { httpUrl: http?.url ?? null, refusedUrl: `http://127.0.0.1:${refusedPort}/mcp` },
        { dropCaches: dropOk, strace },
      );
      if ('measurement' in r) unavailable.push(r);
      else scenarios.push(r);
    }
  } finally {
    http?.child.kill();
    fs.rmSync(base, { recursive: true, force: true });
  }

  const byId = new Map(scenarios.map((s) => [s.id, s]));
  const med = (id: string): number | null => byId.get(id)?.latency?.warm.exitMs.median ?? null;
  const tok = (id: string, kind: 'compact' | 'full'): number | null =>
    byId.get(id)?.context?.[kind]?.approxTokens ?? null;
  const marginal = (a: number | null, b: number | null, n: number): number | null =>
    a !== null && b !== null ? round((b - a) / n) : null;

  const output = {
    schema: RESULT_SCHEMA,
    generatedAt: new Date().toISOString(),
    environment: { ...env, loadavgAtEnd: loadavg() },
    method: {
      repeats: args.repeats,
      coldRepeats: dropOk ? args.coldRepeats : 0,
      warmup: 'one discarded run before warm samples',
      cli: 'node bin/mcp-watchdog.mjs (dist/cli.js), HOME/TMPDIR isolated per scenario',
      probeConcurrency: 'CLI default (4)',
      tokens: TOKEN_METHOD,
      leftoverGraceMs: LEFTOVER_GRACE_MS,
    },
    derived: {
      marginalMsPerServer10to50: marginal(med('stdio-10'), med('stdio-50'), 40),
      // 1 to 10: larger fleets spill compact output to a file, so stdout stops growing.
      marginalTokensPerServerCompact1to10: marginal(
        tok('stdio-1', 'compact'),
        tok('stdio-10', 'compact'),
        9,
      ),
      marginalTokensPerServerFull10to50: marginal(
        tok('stdio-10', 'full'),
        tok('stdio-50', 'full'),
        40,
      ),
    },
    scenarios,
    unavailable,
  };
  const json = `${JSON.stringify(output, null, 2)}\n`;
  if (args.out) {
    fs.mkdirSync(path.dirname(path.resolve(args.out)), { recursive: true });
    fs.writeFileSync(args.out, json);
    log(`wrote ${args.out}`);
  } else {
    process.stdout.write(json);
  }
}

main().catch((err: unknown) => {
  process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
