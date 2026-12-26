import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  acquireExclusive,
  acquireShared,
  assessRun,
  checkSeriesLog,
  MEASUREMENT_SERIES_ENV,
  withMeasurementSeries,
  type ClockSample,
} from '../../../packages/reliability-bench/src/swarm/measurementLock';

const temps: string[] = [];

afterEach(() => {
  for (const dir of temps.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'measurement-lock-'));
  temps.push(dir);
  return dir;
}

const tick = (ms = 30): Promise<void> => new Promise((done) => setTimeout(done, ms));

function clock(wallMs: number, uptimeMs: number, extra: Partial<ClockSample> = {}): ClockSample {
  return {
    wallMs,
    uptimeMs,
    forkCount: 0,
    busyMs: null,
    stealMs: null,
    ownCpuMs: null,
    ...extra,
  };
}

/** A sampler whose wall clock jumps `pauses[n]` ms past uptime during the n-th sampled run. */
function sampler(pauses: number[]): () => Promise<ClockSample> {
  let wall = 1_000_000;
  let up = 5_000;
  let calls = 0;
  return async () => {
    calls += 1;
    const run = Math.floor((calls - 2) / 2);
    if (calls > 1 && calls % 2 === 1) {
      wall += 1_000 + (pauses[run] ?? 0);
      up += 1_000;
    }
    return clock(wall, up);
  };
}

describe('assessRun', () => {
  it('keeps a run whose wall time matches uptime', () => {
    const result = assessRun(clock(0, 0), clock(60_000, 59_500));
    expect(result.contaminated).toBe(false);
    expect(result.pauseDriftMs).toBe(500);
  });

  it('marks a run contaminated when the wall clock outruns uptime (VM pause)', () => {
    const result = assessRun(clock(0, 0), clock(1_549_000, 170_000));
    expect(result.contaminated).toBe(true);
    expect(result.reasons[0]).toMatch(/VM pause or clock step/);
  });

  it('marks a run contaminated when the clock steps back', () => {
    expect(assessRun(clock(10_000, 0), clock(0, 10_000)).contaminated).toBe(true);
  });

  it('marks a run contaminated when the kernel logs a VM fork, even without drift', () => {
    const result = assessRun(clock(0, 0, { forkCount: 2 }), clock(1_000, 1_000, { forkCount: 3 }));
    expect(result.forkDelta).toBe(1);
    expect(result.reasons).toEqual(['kernel logged 1 virtual machine fork(s) during the run']);
  });

  it('records CPU used outside the run without failing it', () => {
    const result = assessRun(
      clock(0, 0, { busyMs: 1_000, ownCpuMs: 100, stealMs: 0 }),
      clock(10_000, 10_000, { busyMs: 9_000, ownCpuMs: 6_100, stealMs: 40 }),
    );
    expect(result).toMatchObject({ foreignCpuMs: 2_000, stealMs: 40, contaminated: false });
  });

  it('treats an unreadable fork signal as unknown, not as a fork', () => {
    const result = assessRun(clock(0, 0, { forkCount: null }), clock(1_000, 1_000));
    expect(result).toMatchObject({ forkDelta: null, contaminated: false });
  });
});

describe('machine lock', () => {
  it('makes a series wait for running factory commands, then holds new ones off', async () => {
    const dir = tempDir();
    const factory = await acquireShared({ dir, label: 'gate A' });
    const waits: string[] = [];
    let seriesHeld = false;
    const series = acquireExclusive({
      dir,
      label: 'series S',
      pollMs: 10,
      onWait: (m) => waits.push(m),
    }).then((lock) => {
      seriesHeld = true;
      return lock;
    });
    await tick();
    expect(seriesHeld).toBe(false);
    expect(waits).toEqual(['waiting for 1 factory command(s) to finish']);

    let laterHeld = false;
    const laterWaits: string[] = [];
    const later = acquireShared({
      dir,
      label: 'gate B',
      pollMs: 10,
      onWait: (m) => laterWaits.push(m),
    }).then((lock) => {
      laterHeld = true;
      return lock;
    });
    await tick();
    expect(laterHeld).toBe(false);

    factory.release();
    const lock = await series;
    expect(lock.drained).toBe(1);
    expect(lock.held()).toBe(true);
    await tick();
    expect(laterHeld).toBe(false);
    expect(laterWaits[0]).toMatch(/^waiting for measurement series S \(pid \d+\)$/);

    lock.release();
    (await later).release();
    expect(laterHeld).toBe(true);
  });

  it('runs one series at a time', async () => {
    const dir = tempDir();
    const first = await acquireExclusive({ dir, label: 'first' });
    let secondHeld = false;
    const second = acquireExclusive({ dir, label: 'second', pollMs: 10 }).then((lock) => {
      secondHeld = true;
      return lock;
    });
    await tick();
    expect(secondHeld).toBe(false);
    first.release();
    const lock = await second;
    expect(first.held()).toBe(false);
    expect(lock.held()).toBe(true);
    lock.release();
  });

  it('clears a lock left by a process that has exited', async () => {
    const dir = tempDir();
    fs.mkdirSync(path.join(dir, 'shared'), { recursive: true });
    const dead = { token: 'dead', pid: 2 ** 22 + 12345, bootId: '', label: 'crashed', since: '' };
    fs.writeFileSync(path.join(dir, 'exclusive.json'), JSON.stringify(dead));
    fs.writeFileSync(path.join(dir, 'shared', 'dead.json'), JSON.stringify(dead));
    const shared = await acquireShared({ dir, label: 'gate' });
    shared.release();
    const lock = await acquireExclusive({ dir, label: 'series' });
    expect(lock.drained).toBe(0);
    lock.release();
  });

  it('waits on a holder in another process until that process exits', async () => {
    const dir = tempDir();
    fs.mkdirSync(path.join(dir, 'shared'), { recursive: true });
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 400)']);
    const owner = { token: 'child', pid: child.pid, bootId: '', label: 'other', since: '' };
    fs.writeFileSync(path.join(dir, 'exclusive.json'), JSON.stringify(owner));
    const exited = new Promise((done) => child.on('exit', done));
    const started = Date.now();
    const shared = await acquireShared({ dir, label: 'gate', pollMs: 20 });
    await exited;
    expect(Date.now() - started).toBeGreaterThanOrEqual(300);
    shared.release();
  });

  it('stops waiting when aborted', async () => {
    const dir = tempDir();
    const held = await acquireExclusive({ dir, label: 'series' });
    const controller = new AbortController();
    const waiting = acquireShared({ dir, label: 'gate', pollMs: 10, signal: controller.signal });
    await tick();
    controller.abort();
    await expect(waiting).rejects.toThrow(/aborted/);
    held.release();
  });

  it('lets work started inside a series join it instead of waiting on it', async () => {
    const dir = tempDir();
    const series = await acquireExclusive({ dir, label: 'series' });
    const saved = process.env[MEASUREMENT_SERIES_ENV];
    process.env[MEASUREMENT_SERIES_ENV] = series.owner.token;
    try {
      (await acquireShared({ dir, label: 'gate', pollMs: 10 })).release();
      const inner = await acquireExclusive({ dir, label: 'inner', pollMs: 10 });
      expect(inner).toMatchObject({ nested: true, drained: 0, owner: series.owner });
      inner.release();
      expect(series.held()).toBe(true);
    } finally {
      if (saved === undefined) {
        delete process.env[MEASUREMENT_SERIES_ENV];
      } else {
        process.env[MEASUREMENT_SERIES_ENV] = saved;
      }
    }
    series.release();
  });
});

describe('measurement series log', () => {
  it('reruns a paused attempt and logs both; the log then passes the check', async () => {
    const dir = tempDir();
    const logPath = path.join(dir, 'series.jsonl');
    let calls = 0;
    await withMeasurementSeries(
      { series: 's1', logPath, lockDir: dir, sample: sampler([0, 30_000, 0]) },
      async (series) => {
        await series.runClean('run 1', async () => (calls += 1));
        const second = await series.runClean('run 2', async () => (calls += 1));
        expect(second.record).toMatchObject({ attempt: 2, contaminated: false });
      },
    );
    expect(calls).toBe(3);
    const lines = fs
      .readFileSync(logPath, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(lines.map((line) => [line.type, line.label, line.attempt, line.contaminated])).toEqual([
      ['series_start', undefined, undefined, undefined],
      ['run', 'run 1', 1, false],
      ['run', 'run 2', 1, true],
      ['run', 'run 2', 2, false],
      ['series_end', undefined, undefined, undefined],
    ]);
    expect(lines[4]).toMatchObject({ lockHeldThroughout: true, runs: 3, contaminatedRuns: 1 });
    expect(checkSeriesLog(fs.readFileSync(logPath, 'utf8'))).toEqual([]);
    expect(fs.existsSync(path.join(dir, 'exclusive.json'))).toBe(false);
  });

  it('gives up after maxAttempts and the check names the run', async () => {
    const dir = tempDir();
    const logPath = path.join(dir, 'series.jsonl');
    await withMeasurementSeries(
      { series: 's2', logPath, lockDir: dir, sample: sampler([60_000, 60_000]) },
      async (series) => {
        const outcome = await series.runClean('run 1', async () => 0, { maxAttempts: 2 });
        expect(outcome.record).toMatchObject({ attempt: 2, contaminated: true });
      },
    );
    expect(checkSeriesLog(fs.readFileSync(logPath, 'utf8'))).toEqual([
      'run run 1 has no clean attempt: VM pause or clock step: wall time 61000 ms against uptime 1000 ms',
    ]);
  });

  it('refuses to append to an existing series log', async () => {
    const dir = tempDir();
    const logPath = path.join(dir, 'series.jsonl');
    fs.writeFileSync(logPath, '');
    await expect(
      withMeasurementSeries({ series: 's', logPath, lockDir: dir }, async () => undefined),
    ).rejects.toThrow(/already exists/);
  });

  it('fails a log whose lock was lost or whose holders differ', () => {
    const start = { type: 'series_start', series: 's', lockToken: 'a' };
    const run = { type: 'run', label: 'run 1', attempt: 1, contaminated: false };
    const end = { type: 'series_end', series: 's', lockToken: 'a', lockHeldThroughout: true };
    const log = (...entries: object[]) => entries.map((e) => JSON.stringify(e)).join('\n');
    expect(checkSeriesLog(log(start, run, end))).toEqual([]);
    expect(checkSeriesLog(log(start, run, { ...end, lockHeldThroughout: false }))).toEqual([
      'the machine lock was not held for the whole series',
    ]);
    expect(checkSeriesLog(log(start, run, { ...end, lockToken: 'b' }))).toEqual([
      'series start and end name different lock holders',
    ]);
    expect(checkSeriesLog(log(start, end))).toEqual(['series log records no runs']);
    expect(checkSeriesLog(log(start, run, end, start, run, end))).toContain(
      'series log has more than one series in it',
    );
    expect(checkSeriesLog('not json')).toEqual(['series log has a line that is not JSON']);
    expect(checkSeriesLog('')).toEqual([
      'series log does not begin with series_start and end with series_end',
    ]);
  });
});
