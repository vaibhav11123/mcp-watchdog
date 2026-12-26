/**
 * Machine-wide measurement lock and per-run pause detection. Importable
 * without the vscode module.
 *
 * A measurement series holds the lock exclusively; factory work (every
 * `swarm:gate` command) holds it shared. Both sides announce themselves before
 * they look at the other, so at least one of them always sees the other: a
 * series waits for running factory commands to drain, and a factory command
 * that sees a series backs off until it ends. Only cooperating processes are
 * held back; anything else on the machine shows up in a run's `foreignCpuMs`.
 * The measured command gets the series lock token in MEASUREMENT_SERIES_ENV,
 * so a gate or test run inside the series joins it instead of waiting on it.
 *
 * A VM pause (snapshot or fork) stops uptime but not the wall clock, so a run
 * whose wall time outgrows its uptime by more than the threshold, or during
 * which the kernel logs a virtual machine fork, is contaminated. Contaminated
 * runs stay in the series log and are rerun; they are never counted.
 */

import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { execBounded } from './exec';
import { IDENTITY_FIELDS, readMachineIdentity } from './machineIdentity';

export const MACHINE_LOCK_ENV = 'MCP_WATCHDOG_MACHINE_LOCK_DIR';
export const MEASUREMENT_SERIES_ENV = 'MCP_WATCHDOG_MEASUREMENT_SERIES';
export const DEFAULT_PAUSE_THRESHOLD_MS = 2_000;
const DEFAULT_POLL_MS = 250;
const CLOCK_TICK_MS = 10;
const FORK_LINE = /virtual machine fork/gi;

export function defaultMachineLockDir(): string {
  const fromEnv = process.env[MACHINE_LOCK_ENV];
  if (fromEnv) {
    return fromEnv;
  }
  return process.platform === 'win32'
    ? path.join(os.tmpdir(), 'mcp-watchdog-machine-lock')
    : '/tmp/mcp-watchdog-machine-lock';
}

export interface LockOwner {
  token: string;
  pid: number;
  bootId: string;
  label: string;
  since: string;
}

export interface LockOptions {
  dir?: string;
  label: string;
  pollMs?: number;
  signal?: AbortSignal;
  /** Called once per distinct holder being waited on. */
  onWait?: (message: string) => void;
}

function bootId(): string {
  try {
    return fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
  } catch {
    return '';
  }
}

function newOwner(label: string): LockOwner {
  return {
    token: randomBytes(8).toString('hex'),
    pid: process.pid,
    bootId: bootId(),
    label,
    since: new Date().toISOString(),
  };
}

function readOwner(file: string): LockOwner | undefined {
  try {
    const value = JSON.parse(fs.readFileSync(file, 'utf8')) as LockOwner;
    return typeof value.token === 'string' && typeof value.pid === 'number' ? value : undefined;
  } catch {
    return undefined;
  }
}

function alive(owner: LockOwner): boolean {
  const current = bootId();
  if (owner.bootId && current && owner.bootId !== current) {
    return false;
  }
  try {
    process.kill(owner.pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** A lock file written moments ago may not be readable yet; treat it as live. */
function liveOwner(file: string): LockOwner | undefined | 'unreadable' {
  const owner = readOwner(file);
  if (owner) {
    return alive(owner) ? owner : undefined;
  }
  try {
    return Date.now() - fs.statSync(file).mtimeMs < 5_000 ? 'unreadable' : undefined;
  } catch {
    return undefined;
  }
}

function removeIfStale(file: string): void {
  if (liveOwner(file) !== undefined) {
    return;
  }
  try {
    fs.unlinkSync(file);
  } catch {
    // Already gone.
  }
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('aborted while waiting for the machine lock'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new Error('aborted while waiting for the machine lock'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function paths(dir: string): { exclusive: string; shared: string } {
  fs.mkdirSync(path.join(dir, 'shared'), { recursive: true });
  return { exclusive: path.join(dir, 'exclusive.json'), shared: path.join(dir, 'shared') };
}

function describe(owner: LockOwner | 'unreadable'): string {
  return owner === 'unreadable' ? 'a holder starting up' : `${owner.label} (pid ${owner.pid})`;
}

function runsInside(holder: LockOwner | 'unreadable'): holder is LockOwner {
  return holder !== 'unreadable' && holder.token === process.env[MEASUREMENT_SERIES_ENV];
}

export interface SharedLock {
  waitedMs: number;
  release(): void;
}

/** Waits while a measurement series holds the machine, then registers as factory work. */
export async function acquireShared(options: LockOptions): Promise<SharedLock> {
  const dir = options.dir ?? defaultMachineLockDir();
  const { exclusive, shared } = paths(dir);
  const owner = newOwner(options.label);
  const file = path.join(shared, `${owner.token}.json`);
  const started = Date.now();
  let announced = '';
  for (;;) {
    fs.writeFileSync(file, JSON.stringify(owner));
    const holder = liveOwner(exclusive);
    if (holder === undefined) {
      let released = false;
      return {
        waitedMs: Date.now() - started,
        release: () => {
          if (!released) {
            released = true;
            fs.rmSync(file, { force: true });
          }
        },
      };
    }
    fs.rmSync(file, { force: true });
    if (runsInside(holder)) {
      return { waitedMs: Date.now() - started, release: () => undefined };
    }
    const message = `waiting for measurement ${describe(holder)}`;
    if (message !== announced) {
      announced = message;
      options.onWait?.(message);
    }
    await sleep(options.pollMs ?? DEFAULT_POLL_MS, options.signal);
  }
}

export interface ExclusiveLock {
  owner: LockOwner;
  /** Taken inside an enclosing series, whose lock this reuses. */
  nested: boolean;
  waitedMs: number;
  /** Factory commands that were running when the series asked and had to finish first. */
  drained: number;
  /** True while the lock file still names this holder. */
  held(): boolean;
  release(): void;
}

function liveShared(shared: string, except?: string): Array<LockOwner | 'unreadable'> {
  const out: Array<LockOwner | 'unreadable'> = [];
  for (const name of fs.readdirSync(shared)) {
    const file = path.join(shared, name);
    if (name === except) {
      continue;
    }
    const holder = liveOwner(file);
    if (holder === undefined) {
      fs.rmSync(file, { force: true });
    } else {
      out.push(holder);
    }
  }
  return out;
}

/** Takes the machine for a measurement series once every factory command has finished. */
export async function acquireExclusive(options: LockOptions): Promise<ExclusiveLock> {
  const dir = options.dir ?? defaultMachineLockDir();
  const { exclusive, shared } = paths(dir);
  const owner = newOwner(options.label);
  const started = Date.now();
  let announced = '';
  const wait = async (message: string): Promise<void> => {
    if (message !== announced) {
      announced = message;
      options.onWait?.(message);
    }
    await sleep(options.pollMs ?? DEFAULT_POLL_MS, options.signal);
  };
  for (;;) {
    try {
      fs.writeFileSync(exclusive, JSON.stringify(owner), { flag: 'wx' });
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') {
        throw err;
      }
    }
    const holder = liveOwner(exclusive);
    if (holder === undefined) {
      removeIfStale(exclusive);
      continue;
    }
    if (runsInside(holder)) {
      return {
        owner: holder,
        nested: true,
        waitedMs: Date.now() - started,
        drained: 0,
        held: () => readOwner(exclusive)?.token === holder.token,
        release: () => undefined,
      };
    }
    await wait(`waiting for measurement ${describe(holder)}`);
  }
  const onExit = (): void => {
    if (readOwner(exclusive)?.token === owner.token) {
      fs.rmSync(exclusive, { force: true });
    }
  };
  process.once('exit', onExit);
  let drained = 0;
  try {
    for (;;) {
      const running = liveShared(shared);
      if (running.length === 0) {
        break;
      }
      drained = Math.max(drained, running.length);
      await wait(`waiting for ${running.length} factory command(s) to finish`);
    }
  } catch (err) {
    onExit();
    process.removeListener('exit', onExit);
    throw err;
  }
  return {
    owner,
    nested: false,
    waitedMs: Date.now() - started,
    drained,
    held: () => readOwner(exclusive)?.token === owner.token,
    release: () => {
      onExit();
      process.removeListener('exit', onExit);
    },
  };
}

export interface ClockSample {
  wallMs: number;
  uptimeMs: number;
  /** "virtual machine fork" lines in the kernel log, or null when it is unreadable. */
  forkCount: number | null;
  /** Machine-wide busy and steal CPU time (Linux /proc/stat), or null. */
  busyMs: number | null;
  stealMs: number | null;
  /** This process plus its waited-for children (Linux /proc/self/stat), or null. */
  ownCpuMs: number | null;
}

function procStat(): { busyMs: number; stealMs: number } | null {
  try {
    const line = fs.readFileSync('/proc/stat', 'utf8').split('\n')[0]!;
    const [, user, nice, system, , , irq, softirq, steal] = line.trim().split(/\s+/).map(Number);
    const busy = [user, nice, system, irq, softirq].reduce((sum, value) => sum! + (value ?? 0), 0)!;
    return Number.isFinite(busy)
      ? { busyMs: busy * CLOCK_TICK_MS, stealMs: (steal ?? 0) * CLOCK_TICK_MS }
      : null;
  } catch {
    return null;
  }
}

function ownCpu(): number | null {
  try {
    const text = fs.readFileSync('/proc/self/stat', 'utf8');
    const fields = text.slice(text.lastIndexOf(')') + 2).split(' ');
    const ticks = [11, 12, 13, 14].reduce((sum, index) => sum + Number(fields[index]), 0);
    return Number.isFinite(ticks) ? ticks * CLOCK_TICK_MS : null;
  } catch {
    return null;
  }
}

function uptimeMs(): number {
  try {
    const seconds = Number(fs.readFileSync('/proc/uptime', 'utf8').split(/\s+/)[0]);
    if (Number.isFinite(seconds)) {
      return seconds * 1000;
    }
  } catch {
    // Not Linux.
  }
  return os.uptime() * 1000;
}

async function forkCount(): Promise<number | null> {
  if (process.platform !== 'linux') {
    return null;
  }
  const result = await execBounded(['dmesg'], { cwd: os.tmpdir(), timeoutMs: 5_000 });
  return result.status === 0 ? (result.stdout.match(FORK_LINE) ?? []).length : null;
}

export async function sampleClocks(): Promise<ClockSample> {
  const forks = await forkCount();
  const stat = procStat();
  return {
    wallMs: Date.now(),
    uptimeMs: uptimeMs(),
    forkCount: forks,
    busyMs: stat?.busyMs ?? null,
    stealMs: stat?.stealMs ?? null,
    ownCpuMs: ownCpu(),
  };
}

export interface RunAssessment {
  wallMs: number;
  uptimeMs: number;
  /** Wall time minus uptime; a VM pause or a clock step makes it large. */
  pauseDriftMs: number;
  forkDelta: number | null;
  foreignCpuMs: number | null;
  stealMs: number | null;
  contaminated: boolean;
  reasons: string[];
}

export function assessRun(
  before: ClockSample,
  after: ClockSample,
  thresholdMs = DEFAULT_PAUSE_THRESHOLD_MS,
): RunAssessment {
  const wallMs = after.wallMs - before.wallMs;
  const upMs = after.uptimeMs - before.uptimeMs;
  const pauseDriftMs = Math.round(wallMs - upMs);
  const forkDelta =
    before.forkCount === null || after.forkCount === null
      ? null
      : Math.max(0, after.forkCount - before.forkCount);
  const reasons: string[] = [];
  if (Math.abs(pauseDriftMs) > thresholdMs) {
    reasons.push(
      `VM pause or clock step: wall time ${Math.round(wallMs)} ms against uptime ${Math.round(upMs)} ms`,
    );
  }
  if (forkDelta !== null && forkDelta > 0) {
    reasons.push(`kernel logged ${forkDelta} virtual machine fork(s) during the run`);
  }
  const delta = (a: number | null, b: number | null): number | null =>
    a === null || b === null ? null : b - a;
  const busy = delta(before.busyMs, after.busyMs);
  const own = delta(before.ownCpuMs, after.ownCpuMs);
  return {
    wallMs: Math.round(wallMs),
    uptimeMs: Math.round(upMs),
    pauseDriftMs,
    forkDelta,
    foreignCpuMs: busy === null || own === null ? null : Math.max(0, busy - own),
    stealMs: delta(before.stealMs, after.stealMs),
    contaminated: reasons.length > 0,
    reasons,
  };
}

export interface SeriesOptions {
  series: string;
  /** JSON Lines log; it must not exist yet. */
  logPath: string;
  lockDir?: string;
  pauseThresholdMs?: number;
  pollMs?: number;
  signal?: AbortSignal;
  onWait?: (message: string) => void;
  /** Injected in tests. */
  sample?: () => Promise<ClockSample>;
}

export interface RunRecord extends RunAssessment {
  type: 'run';
  label: string;
  attempt: number;
  startedAt: string;
  endedAt: string;
  ok: boolean;
  error?: string;
}

export interface RunOutcome<T> {
  value: T;
  record: RunRecord;
}

export class MeasurementSeries {
  private readonly attempts = new Map<string, number>();

  constructor(
    private readonly options: SeriesOptions,
    /** Lock token to hand to measured commands in MEASUREMENT_SERIES_ENV. */
    readonly token: string,
    private readonly write: (entry: object) => void,
  ) {}

  /** Runs `fn` once and records it; `ok` defaults to "did not throw". */
  async run<T>(
    label: string,
    fn: () => Promise<T>,
    ok?: (value: T) => boolean,
  ): Promise<RunOutcome<T>> {
    const sample = this.options.sample ?? sampleClocks;
    const attempt = (this.attempts.get(label) ?? 0) + 1;
    this.attempts.set(label, attempt);
    const before = await sample();
    const startedAt = new Date(before.wallMs).toISOString();
    let value: T | undefined;
    let error: unknown;
    try {
      value = await fn();
    } catch (err) {
      error = err;
    }
    const after = await sample();
    const record: RunRecord = {
      type: 'run',
      label,
      attempt,
      startedAt,
      endedAt: new Date(after.wallMs).toISOString(),
      ...assessRun(before, after, this.options.pauseThresholdMs),
      ok: error === undefined && (ok ? ok(value as T) : true),
      ...(error === undefined
        ? {}
        : { error: error instanceof Error ? error.message : 'run failed' }),
    };
    this.write(record);
    if (error !== undefined) {
      throw error;
    }
    return { value: value as T, record };
  }

  /** Reruns contaminated attempts, up to `maxAttempts`; returns the last attempt. */
  async runClean<T>(
    label: string,
    fn: () => Promise<T>,
    options: { maxAttempts?: number; ok?: (value: T) => boolean } = {},
  ): Promise<RunOutcome<T>> {
    const maxAttempts = Math.max(1, options.maxAttempts ?? 3);
    for (;;) {
      const outcome = await this.run(label, fn, options.ok);
      if (!outcome.record.contaminated || outcome.record.attempt >= maxAttempts) {
        return outcome;
      }
    }
  }
}

function identityFields(): Record<string, unknown> | 'unproven' {
  try {
    const record = readMachineIdentity() as unknown as Record<string, unknown>;
    return Object.fromEntries(IDENTITY_FIELDS.map((field) => [field, record[field]]));
  } catch {
    return 'unproven';
  }
}

/**
 * Holds the machine exclusively for `body`, logging the series start, every
 * run and the series end to `logPath`.
 */
export async function withMeasurementSeries<T>(
  options: SeriesOptions,
  body: (series: MeasurementSeries) => Promise<T>,
): Promise<T> {
  if (fs.existsSync(options.logPath)) {
    throw new Error(`series log ${options.logPath} already exists; use a new path per series`);
  }
  fs.mkdirSync(path.dirname(options.logPath), { recursive: true });
  const lock = await acquireExclusive({
    dir: options.lockDir,
    label: `series ${options.series}`,
    pollMs: options.pollMs,
    signal: options.signal,
    onWait: options.onWait,
  });
  const write = (entry: object): void => {
    fs.appendFileSync(options.logPath, `${JSON.stringify(entry)}\n`);
  };
  const runs: RunRecord[] = [];
  try {
    const start = await (options.sample ?? sampleClocks)();
    write({
      type: 'series_start',
      series: options.series,
      lockToken: lock.owner.token,
      nested: lock.nested,
      pid: process.pid,
      startedAt: new Date(start.wallMs).toISOString(),
      waitedMs: lock.waitedMs,
      drainedFactoryCommands: lock.drained,
      pauseThresholdMs: options.pauseThresholdMs ?? DEFAULT_PAUSE_THRESHOLD_MS,
      forkSignal: start.forkCount === null ? 'unavailable' : 'dmesg',
      identity: identityFields(),
    });
    const series = new MeasurementSeries(options, lock.owner.token, (entry) => {
      runs.push(entry as RunRecord);
      write(entry);
    });
    return await body(series);
  } finally {
    write({
      type: 'series_end',
      series: options.series,
      lockToken: lock.owner.token,
      endedAt: new Date().toISOString(),
      lockHeldThroughout: lock.held(),
      runs: runs.length,
      contaminatedRuns: runs.filter((run) => run.contaminated).length,
    });
    lock.release();
  }
}

/**
 * Reasons a series log does not prove an exclusive, pause-free series; empty
 * when it does. Contaminated attempts may stay in the log, but every label's
 * last attempt must be clean.
 */
export function checkSeriesLog(text: string): string[] {
  const entries: Array<Record<string, unknown>> = [];
  for (const line of text.split('\n')) {
    if (line.trim() === '') {
      continue;
    }
    try {
      entries.push(JSON.parse(line) as Record<string, unknown>);
    } catch {
      return ['series log has a line that is not JSON'];
    }
  }
  const start = entries[0];
  const end = entries[entries.length - 1];
  if (start?.type !== 'series_start' || end?.type !== 'series_end' || entries.length < 2) {
    return ['series log does not begin with series_start and end with series_end'];
  }
  const reasons: string[] = [];
  const middle = entries.slice(1, -1);
  if (middle.some((entry) => entry.type !== 'run')) {
    reasons.push('series log has more than one series in it');
  }
  if (start.lockToken !== end.lockToken || typeof start.lockToken !== 'string') {
    reasons.push('series start and end name different lock holders');
  }
  if (end.lockHeldThroughout !== true) {
    reasons.push('the machine lock was not held for the whole series');
  }
  const last = new Map<string, Record<string, unknown>>();
  for (const run of middle) {
    const label = String(run.label);
    const prior = last.get(label);
    if (!prior || Number(run.attempt) > Number(prior.attempt)) {
      last.set(label, run);
    }
  }
  if (last.size === 0) {
    reasons.push('series log records no runs');
  }
  for (const [label, run] of last) {
    if (run.contaminated !== false) {
      const why =
        Array.isArray(run.reasons) && run.reasons.length > 0
          ? run.reasons.join('; ')
          : 'contaminated';
      reasons.push(`run ${label} has no clean attempt: ${why}`);
    }
  }
  return reasons;
}
