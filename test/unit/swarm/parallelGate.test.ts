import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runSwarmGate, type GateSpec } from '../../../packages/reliability-bench/src/swarm/gate';

const temps: string[] = [];
let savedCi: string | undefined;

beforeEach(() => {
  savedCi = process.env.CI;
  delete process.env.CI;
  delete process.env.PARALLEL_GATE_FAIL_B;
});

afterEach(() => {
  if (savedCi === undefined) {
    delete process.env.CI;
  } else {
    process.env.CI = savedCi;
  }
  delete process.env.PARALLEL_GATE_FAIL_B;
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

/** Logs start/end to `log` (outside the repo), sleeps `ms`, exits `code`. */
function step(log: string, name: string, ms: number, code = 0): string[] {
  const script = [
    'const fs = require("fs");',
    `fs.appendFileSync(${JSON.stringify(log)}, "start ${name} " + Date.now() + "\\n");`,
    `setTimeout(() => { fs.appendFileSync(${JSON.stringify(log)}, "end ${name} " + Date.now() + "\\n"); process.exit(${code}); }, ${ms});`,
  ].join(' ');
  return [process.execPath, '-e', script];
}

/**
 * Stands in for `npm run test:unit`: writes a vitest-style JSON report to the
 * `--outputFile.json=` path the gate appends, failing test/b.test.ts when
 * PARALLEL_GATE_FAIL_B is set (and then exiting 1, like vitest).
 */
function suite(log: string): string[] {
  const script = [
    'const fs = require("fs"); const path = require("path");',
    `fs.appendFileSync(${JSON.stringify(log)}, "start suite " + Date.now() + "\\n");`,
    'const out = process.argv.find((a) => a.startsWith("--outputFile.json="));',
    'const failB = Boolean(process.env.PARALLEL_GATE_FAIL_B);',
    'const testResults = ["test/a.test.ts", "test/b.test.ts"].map((f) => ({',
    '  name: path.join(process.cwd(), f),',
    '  status: f.endsWith("b.test.ts") && failB ? "failed" : "passed" }));',
    'if (out) fs.writeFileSync(out.slice("--outputFile.json=".length), JSON.stringify({ testResults }));',
    `fs.appendFileSync(${JSON.stringify(log)}, "end suite " + Date.now() + "\\n");`,
    'process.exit(failB ? 1 : 0);',
  ].join(' ');
  return [process.execPath, '-e', script];
}

function fixture(): { root: string; log: string } {
  const root = tempDir('parallel-gate-');
  const log = path.join(tempDir('parallel-gate-log-'), 'log.txt');
  const spec: GateSpec = {
    version: 1,
    requiredIds: ['G000', 'P000', 'Q000'],
    excludeFromAll: [],
    forbiddenScoreboardStatuses: ['skipped'],
    scoreboardPath: 'reports/swarm-study/factory/scoreboard.json',
    gateDir: 'reports/swarm-study/factory/gates',
    gates: {
      G000: {
        predecessors: [],
        predicates: [
          { name: 'free1', kind: 'command', argv: step(log, 'free1', 300) },
          {
            name: 'suite',
            kind: 'command',
            argv: suite(log),
            lock: 'dist',
            cpu: 2,
            vitestReport: true,
          },
          { name: 'build', kind: 'command', argv: step(log, 'build', 150), lock: 'dist' },
        ],
      },
      P000: {
        predecessors: ['G000'],
        predicates: [
          {
            name: 'files',
            kind: 'vitestFiles',
            files: ['test/a.test.ts', 'test/b.test.ts'],
          },
          { name: 'free2', kind: 'command', argv: step(log, 'free2', 300) },
        ],
      },
      Q000: {
        predecessors: ['P000'],
        predicates: [
          { name: 'host', kind: 'command', argv: step(log, 'host', 150), lock: 'dist' },
          { name: 'free3', kind: 'command', argv: step(log, 'free3', 300) },
          { name: 'failing', kind: 'command', argv: step(log, 'failing', 10, 3) },
        ],
      },
    },
  };
  writeFile(root, 'reports/swarm-study/factory/gates.json', `${JSON.stringify(spec, null, 2)}\n`);
  writeFile(root, 'reports/swarm-study/factory/scoreboard.json', '{"workOrders":{}}\n');
  execFileSync('git', ['init', '-q'], { cwd: root });
  execFileSync('git', ['add', '-A'], { cwd: root });
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'f'], {
    cwd: root,
  });
  return { root, log };
}

async function gate(root: string, ...argv: string[]): Promise<{ code: number; lines: string[] }> {
  const lines: string[] = [];
  const code = await runSwarmGate(argv, { repoRoot: root, report: (line) => lines.push(line) });
  return { code, lines };
}

interface GateFile {
  exitCode: number;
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

const overlaps = (a: [number, number], b: [number, number]): boolean => a[0] < b[1] && b[0] < a[1];

describe('parallel swarm:gate', { timeout: 30_000 }, () => {
  it('runs commands sharing a lock one at a time, in spec order, and others alongside', async () => {
    const { root, log } = fixture();
    expect((await gate(root, '--all', '--jobs', '4')).code).toBe(1);
    const run = spans(log);
    const lane = ['suite', 'build', 'host'].map((name) => run.get(name)!);
    expect(overlaps(lane[0]!, lane[1]!) || overlaps(lane[1]!, lane[2]!)).toBe(false);
    expect(lane[0]![1]).toBeLessThanOrEqual(lane[1]![0]);
    expect(lane[1]![1]).toBeLessThanOrEqual(lane[2]![0]);
    const free = ['free1', 'free2', 'free3'].map((name) => run.get(name)!);
    expect(free.some((a, i) => free.some((b, j) => i !== j && overlaps(a, b)))).toBe(true);
  });

  it('gives the same verdicts with one job and with four', async () => {
    const serial = fixture();
    const parallel = fixture();
    expect((await gate(serial.root, '--all', '--jobs', '1')).code).toBe(1);
    expect((await gate(parallel.root, '--all', '--jobs', '4')).code).toBe(1);
    for (const id of ['G000', 'P000', 'Q000', 'all']) {
      expect(readGate(parallel.root, id)).toEqual(readGate(serial.root, id));
    }
    expect(readGate(parallel.root, 'Q000').predicateResults).toContainEqual({
      name: 'failing',
      passed: false,
      reason: 'command exited 3',
    });
  });

  it('reads vitestFiles verdicts from the suite report of the same run', async () => {
    const { root } = fixture();
    const { lines } = await gate(root, '--all', '--jobs', '4');
    expect(lines.join('\n')).toContain('1 vitest verdicts read from the suite report');
    expect(readGate(root, 'P000').predicateResults.find((item) => item.name === 'files')).toEqual({
      name: 'files',
      passed: true,
    });
  });

  it('fails a vitestFiles predicate whose file failed in the suite run', async () => {
    const { root } = fixture();
    process.env.PARALLEL_GATE_FAIL_B = '1';
    await gate(root, '--all', '--jobs', '4');
    expect(readGate(root, 'P000').predicateResults.find((item) => item.name === 'files')).toEqual({
      name: 'files',
      passed: false,
      reason: 'vitest files failed in the suite run: test/b.test.ts',
    });
  });
});
