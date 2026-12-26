import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runSwarmGate, type GateSpec } from '../../../packages/reliability-bench/src/swarm/gate';
import {
  acquireExclusive,
  MEASUREMENT_SERIES_ENV,
} from '../../../packages/reliability-bench/src/swarm/measurementLock';

const temps: string[] = [];
let savedCi: string | undefined;

beforeEach(() => {
  savedCi = process.env.CI;
  delete process.env.CI;
});

afterEach(() => {
  if (savedCi === undefined) {
    delete process.env.CI;
  } else {
    process.env.CI = savedCi;
  }
  for (const dir of temps.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

function writeFile(root: string, rel: string, text: string): void {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, text);
}

/** Logs start/end to `log` (outside the repo) and sleeps `ms`. */
function step(log: string, name: string, ms: number): string[] {
  const script = [
    'const fs = require("fs");',
    `fs.appendFileSync(${JSON.stringify(log)}, "start ${name} " + Date.now() + "\\n");`,
    `setTimeout(() => { fs.appendFileSync(${JSON.stringify(log)}, "end ${name} " + Date.now() + "\\n"); }, ${ms});`,
  ].join(' ');
  return [process.execPath, '-e', script];
}

const seriesLog = (lockHeldThroughout: boolean, contaminated: boolean): string =>
  [
    { type: 'series_start', series: 's', lockToken: 't' },
    { type: 'run', label: 'run 1', attempt: 1, contaminated: true, reasons: ['paused'] },
    { type: 'run', label: 'run 1', attempt: 2, contaminated, reasons: [] },
    { type: 'series_end', series: 's', lockToken: 't', lockHeldThroughout },
  ]
    .map((entry) => JSON.stringify(entry))
    .join('\n');

function fixture(gates: GateSpec['gates']): string {
  const root = tempDir('measurement-gate-');
  const spec: GateSpec = {
    version: 1,
    requiredIds: Object.keys(gates),
    excludeFromAll: [],
    forbiddenScoreboardStatuses: ['skipped'],
    scoreboardPath: 'reports/swarm-study/factory/scoreboard.json',
    gateDir: 'reports/swarm-study/factory/gates',
    gates,
  };
  writeFile(root, 'reports/swarm-study/factory/gates.json', `${JSON.stringify(spec, null, 2)}\n`);
  writeFile(root, 'reports/swarm-study/factory/scoreboard.json', '{"workOrders":{}}\n');
  writeFile(root, 'series/clean.jsonl', seriesLog(true, false));
  writeFile(root, 'series/paused.jsonl', seriesLog(true, true));
  writeFile(root, 'series/lost-lock.jsonl', seriesLog(false, false));
  execFileSync('git', ['init', '-q'], { cwd: root });
  execFileSync('git', ['add', '-A'], { cwd: root });
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'f'], {
    cwd: root,
  });
  return root;
}

interface GateFile {
  predicateResults: Array<{ name: string; passed: boolean; reason?: string }>;
}

function readGate(root: string, id: string): GateFile {
  return JSON.parse(
    fs.readFileSync(path.join(root, 'reports/swarm-study/factory/gates', `${id}.json`), 'utf8'),
  ) as GateFile;
}

function spans(log: string): Map<string, [number, number]> {
  const out = new Map<string, [number, number]>();
  for (const line of fs.readFileSync(log, 'utf8').trim().split('\n')) {
    const [edge, name, at] = line.split(' ');
    const span = out.get(name!) ?? [0, 0];
    span[edge === 'start' ? 0 : 1] = Number(at);
    out.set(name!, span);
  }
  return out;
}

describe('measurement in swarm:gate', { timeout: 30_000 }, () => {
  it('passes a series log with a clean last attempt and fails a paused or unlocked one', async () => {
    const root = fixture({
      M000: {
        predecessors: [],
        predicates: [
          { name: 'clean', kind: 'measurementSeries', paths: ['series/clean.jsonl'] },
          { name: 'paused', kind: 'measurementSeries', paths: ['series/paused.jsonl'] },
          { name: 'unlocked', kind: 'measurementSeries', paths: ['series/lost-lock.jsonl'] },
          { name: 'missing', kind: 'measurementSeries', paths: ['series/none.jsonl'] },
        ],
      },
    });
    const lockDir = tempDir('measurement-gate-lock-');
    expect(await runSwarmGate(['--id', 'M000'], { repoRoot: root, machineLockDir: lockDir })).toBe(
      1,
    );
    expect(readGate(root, 'M000').predicateResults).toEqual([
      { name: 'clean', passed: true },
      {
        name: 'paused',
        passed: false,
        reason: 'series/paused.jsonl: run run 1 has no clean attempt: contaminated',
      },
      {
        name: 'unlocked',
        passed: false,
        reason: 'series/lost-lock.jsonl: the machine lock was not held for the whole series',
      },
      { name: 'missing', passed: false, reason: 'series log missing: series/none.jsonl' },
      { name: 'forbidden_scoreboard_status', passed: true },
    ]);
  });

  it('holds its commands back while a measurement series has the machine', async () => {
    const log = path.join(tempDir('measurement-gate-log-'), 'log.txt');
    const root = fixture({
      G000: {
        predecessors: [],
        predicates: [{ name: 'work', kind: 'command', argv: step(log, 'work', 10) }],
      },
    });
    const lockDir = tempDir('measurement-gate-lock-');
    const series = await acquireExclusive({ dir: lockDir, label: 'series S' });
    const lines: string[] = [];
    let done = false;
    const run = runSwarmGate(['--id', 'G000'], {
      repoRoot: root,
      machineLockDir: lockDir,
      report: (line) => lines.push(line),
    }).then((code) => {
      done = true;
      return code;
    });
    const waiting = /G000\/work waiting for measurement series S/;
    while (!done && !waiting.test(lines.join('\n'))) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(done).toBe(false);
    expect(fs.existsSync(log)).toBe(false);
    expect(lines.join('\n')).toMatch(waiting);
    const released = Date.now();
    series.release();
    expect(await run).toBe(0);
    expect(spans(log).get('work')![0]).toBeGreaterThanOrEqual(released);
  });

  it('runs a measurement command alone, after earlier commands, and never caches it', async () => {
    const log = path.join(tempDir('measurement-gate-log-'), 'log.txt');
    const root = fixture({
      G000: {
        predecessors: [],
        predicates: [
          { name: 'a', kind: 'command', argv: step(log, 'a', 200) },
          { name: 'measure', kind: 'command', argv: step(log, 'measure', 100), measurement: true },
          { name: 'b', kind: 'command', argv: step(log, 'b', 50) },
        ],
      },
    });
    const lockDir = tempDir('measurement-gate-lock-');
    const lines: string[] = [];
    const options = {
      repoRoot: root,
      machineLockDir: lockDir,
      report: (l: string) => lines.push(l),
    };
    expect(await runSwarmGate(['--id', 'G000', '--jobs', '4'], options)).toBe(0);
    const run = spans(log);
    expect(run.get('a')![1]).toBeLessThanOrEqual(run.get('measure')![0]);
    expect(run.get('measure')![1]).toBeLessThanOrEqual(run.get('b')![0]);

    fs.rmSync(log);
    lines.length = 0;
    expect(await runSwarmGate(['--id', 'G000', '--jobs', '4'], options)).toBe(0);
    expect(fs.readFileSync(log, 'utf8')).toMatch(/start measure/);
    expect(fs.readFileSync(log, 'utf8')).not.toMatch(/start a/);
    expect(lines.join('\n')).toMatch(/2 reused, 0 ran, 0 stored, 1 never cached/);
  });

  it('runs a gate inside a measurement series without waiting on it', async () => {
    const seesToken = `process.exit(process.env.${MEASUREMENT_SERIES_ENV} ? 0 : 3)`;
    const root = fixture({
      G000: {
        predecessors: [],
        predicates: [
          { name: 'work', kind: 'command', argv: [process.execPath, '-e', 'true'] },
          {
            name: 'inner_measure',
            kind: 'command',
            argv: [process.execPath, '-e', seesToken],
            measurement: true,
          },
        ],
      },
    });
    const lockDir = tempDir('measurement-gate-lock-');
    expect(await runSwarmGate(['--id', 'G000'], { repoRoot: root, machineLockDir: lockDir })).toBe(
      0,
    );

    const series = await acquireExclusive({ dir: lockDir, label: 'series S' });
    const saved = process.env[MEASUREMENT_SERIES_ENV];
    process.env[MEASUREMENT_SERIES_ENV] = series.owner.token;
    try {
      expect(
        await runSwarmGate(['--id', 'G000', '--fresh'], {
          repoRoot: root,
          machineLockDir: lockDir,
        }),
      ).toBe(0);
      expect(series.held()).toBe(true);
    } finally {
      if (saved === undefined) {
        delete process.env[MEASUREMENT_SERIES_ENV];
      } else {
        process.env[MEASUREMENT_SERIES_ENV] = saved;
      }
      series.release();
    }
  });
});
