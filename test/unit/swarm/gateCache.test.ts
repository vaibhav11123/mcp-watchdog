import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runSwarmGate, type GateSpec } from '../../../packages/reliability-bench/src/swarm/gate';
import {
  CACHE_DIR_REL,
  isCacheableArgv,
} from '../../../packages/reliability-bench/src/swarm/gateCache';

const repoRoot = path.resolve(__dirname, '..', '..', '..');
const temps: string[] = [];
let savedCi: string | undefined;

beforeEach(() => {
  savedCi = process.env.CI;
  delete process.env.CI;
  delete process.env.GATE_CACHE_TEST_FAIL;
});

afterEach(() => {
  if (savedCi === undefined) {
    delete process.env.CI;
  } else {
    process.env.CI = savedCi;
  }
  delete process.env.GATE_CACHE_TEST_FAIL;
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

function git(root: string, ...args: string[]): void {
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], {
    cwd: root,
    stdio: 'ignore',
  });
}

/**
 * G000 runs a command that appends one line to a counter file outside the
 * repo and fails when GATE_CACHE_TEST_FAIL is set (not a key input).
 */
function fixture(): { root: string; runs: () => number } {
  const root = tempDir('gate-cache-');
  const counter = path.join(tempDir('gate-cache-counter-'), 'runs.txt');
  const script = [
    'const fs = require("fs");',
    `fs.appendFileSync(${JSON.stringify(counter)}, "x\\n");`,
    'if (process.env.GATE_CACHE_TEST_FAIL) process.exit(1);',
  ].join(' ');
  const spec: GateSpec = {
    version: 1,
    requiredIds: ['G000', 'P000', 'M020'],
    excludeFromAll: ['M020'],
    forbiddenScoreboardStatuses: ['skipped'],
    scoreboardPath: 'reports/swarm-study/factory/scoreboard.json',
    gateDir: 'reports/swarm-study/factory/gates',
    gates: {
      G000: {
        predecessors: [],
        predicates: [{ name: 'cmd', kind: 'command', argv: [process.execPath, '-e', script] }],
      },
      P000: {
        predecessors: ['G000'],
        predicates: [{ name: 'input', kind: 'artifact', path: 'input.txt' }],
      },
      M020: {
        predecessors: ['P000'],
        excludeFromAll: true,
        freshOnly: true,
        predicates: [{ name: 'input', kind: 'artifact', path: 'input.txt' }],
      },
    },
  };
  writeFile(root, 'reports/swarm-study/factory/gates.json', `${JSON.stringify(spec, null, 2)}\n`);
  writeFile(root, 'reports/swarm-study/factory/scoreboard.json', '{"workOrders":{}}\n');
  writeFile(root, 'input.txt', 'v1\n');
  git(root, 'init', '-q');
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '-m', 'fixture');
  const runs = () =>
    fs.existsSync(counter) ? fs.readFileSync(counter, 'utf8').split('\n').length - 1 : 0;
  return { root, runs };
}

async function gate(root: string, ...argv: string[]): Promise<{ code: number; line: string }> {
  let line = '';
  const code = await runSwarmGate(argv, { repoRoot: root, report: (text) => (line = text) });
  return { code, line };
}

function readGateFile(root: string, id: string): { predicateResults: Array<{ cached?: true }> } {
  return JSON.parse(
    fs.readFileSync(path.join(root, 'reports/swarm-study/factory/gates', `${id}.json`), 'utf8'),
  ) as { predicateResults: Array<{ cached?: true }> };
}

describe('swarm gate command memo', { timeout: 30_000 }, () => {
  it('reuses a stored pass while the input hash is unchanged', async () => {
    const { root, runs } = fixture();
    expect((await gate(root, '--id', 'P000')).code).toBe(0);
    expect(runs()).toBe(1);
    const second = await gate(root, '--id', 'P000');
    expect(second.code).toBe(0);
    expect(runs()).toBe(1);
    expect(second.line).toContain('1 reused, 0 ran');
    expect((await gate(root, '--id', 'G000')).code).toBe(0);
    expect(runs()).toBe(1);
    expect(readGateFile(root, 'G000').predicateResults[0]!.cached).toBe(true);
    expect((await gate(root, '--all')).code).toBe(0);
    expect(runs()).toBe(1);
  });

  it('reruns when any input file changes, tracked or untracked', async () => {
    const { root, runs } = fixture();
    await gate(root, '--id', 'G000');
    writeFile(root, 'input.txt', 'v2\n');
    await gate(root, '--id', 'G000');
    expect(runs()).toBe(2);
    writeFile(root, 'new-untracked.txt', 'x\n');
    await gate(root, '--id', 'G000');
    expect(runs()).toBe(3);
    await gate(root, '--id', 'G000');
    expect(runs()).toBe(3);
  });

  it('ignores edits to files only the gate runner reads', async () => {
    const { root, runs } = fixture();
    await gate(root, '--id', 'G000');
    writeFile(root, 'reports/swarm-study/factory/scoreboard.json', '{"workOrders":{"G000":{}}}\n');
    writeFile(root, 'reports/swarm-study/factory/gates/G000.json', '{}\n');
    await gate(root, '--id', 'G000');
    expect(runs()).toBe(1);
  });

  it('runs everything under --fresh, CI, and a freshOnly gate closure', async () => {
    const { root, runs } = fixture();
    await gate(root, '--id', 'P000');
    expect((await gate(root, '--id', 'P000', '--fresh')).line).toContain('cache fresh');
    expect(runs()).toBe(2);
    process.env.CI = 'true';
    expect((await gate(root, '--id', 'P000')).line).toContain('cache fresh (CI)');
    expect(runs()).toBe(3);
    delete process.env.CI;
    const publish = await gate(root, '--id', 'M020');
    expect(publish.code).toBe(0);
    expect(publish.line).toContain('freshOnly: M020');
    expect(runs()).toBe(4);
  });

  it('never stores a failure', async () => {
    const { root, runs } = fixture();
    process.env.GATE_CACHE_TEST_FAIL = '1';
    expect((await gate(root, '--id', 'G000')).code).toBe(1);
    delete process.env.GATE_CACHE_TEST_FAIL;
    expect((await gate(root, '--id', 'G000')).code).toBe(0);
    expect(runs()).toBe(2);
  });

  it('fails the cache audit closed and clears the cache when a stored pass disagrees', async () => {
    const { root } = fixture();
    expect((await gate(root, '--all')).code).toBe(0);
    process.env.GATE_CACHE_TEST_FAIL = '1';
    expect((await gate(root, '--all')).code).toBe(0);
    expect((await gate(root, '--all', '--audit-cache')).code).toBe(1);
    const all = JSON.parse(
      fs.readFileSync(path.join(root, 'reports/swarm-study/factory/gates/all.json'), 'utf8'),
    ) as { failingReasons: string[] };
    expect(all.failingReasons.join('\n')).toContain(
      'cache audit: stored pass disagrees with a fresh run for G000/cmd',
    );
    expect(fs.existsSync(path.join(root, CACHE_DIR_REL))).toBe(false);
  });

  it('never caches host binaries', () => {
    expect(isCacheableArgv(['claude', '--version'])).toBe(false);
    expect(isCacheableArgv(['acyclic', '--version'])).toBe(false);
    expect(isCacheableArgv(['npx', 'vitest', 'run'])).toBe(true);
    expect(isCacheableArgv(['xvfb-run', '-a', 'npm', 'run', 'test:host'])).toBe(true);
    expect(isCacheableArgv([process.execPath, '-e', '0'])).toBe(true);
  });
});

describe('runner-only paths', () => {
  it('are read by no code other than the gate runner', () => {
    const allowed = new Set(['gate.ts', 'gateCache.ts']);
    const patterns = [
      /scoreboard\.json/,
      /CHECKPOINT\.md/,
      /factory\/gates\.json/,
      /'factory',\s*'gates\.json'/,
      /reports\/factory\//,
      /'reports',\s*'factory'/,
    ];
    const offenders: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const abs = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          if (entry.name !== 'node_modules') {
            walk(abs);
          }
        } else if (/\.(ts|js|mjs|cjs|py|sh)$/.test(entry.name) && !allowed.has(entry.name)) {
          const text = fs.readFileSync(abs, 'utf8');
          if (patterns.some((pattern) => pattern.test(text))) {
            offenders.push(path.relative(repoRoot, abs));
          }
        }
      }
    };
    for (const rel of ['src', 'scripts', 'packages']) {
      walk(path.join(repoRoot, rel));
    }
    expect(offenders).toEqual([]);
  });
});
