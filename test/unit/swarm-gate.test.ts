import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  evaluateAll,
  evaluateGate,
  loadGateSpec,
  runSwarmGate,
  type GateSpec,
} from '../../packages/reliability-bench/src/swarm/gate';
import { main as swarmGateMain } from '../../scripts/swarm-gate';

const temps: string[] = [];

afterEach(() => {
  for (const dir of temps.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeRoot(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-gate-'));
  temps.push(dir);
  fs.mkdirSync(path.join(dir, 'reports', 'swarm-study', 'factory'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'scripts'), { recursive: true });
  return dir;
}

function writeJson(root: string, rel: string, value: unknown): void {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, `${JSON.stringify(value, null, 2)}\n`);
}

function completeFixtureSpec(): GateSpec {
  return {
    version: 1,
    requiredIds: ['G000', 'P000', 'M020'],
    excludeFromAll: ['M020'],
    forbiddenScoreboardStatuses: ['blocked', 'partial', 'skipped', "couldn't"],
    scoreboardPath: 'reports/swarm-study/factory/scoreboard.json',
    gateDir: 'reports/swarm-study/factory/gates',
    gates: {
      G000: {
        predecessors: [],
        predicates: [
          { name: 'script', kind: 'artifact', path: 'scripts/swarm-gate.ts' },
          { name: 'required_ids', kind: 'requiredIds' },
        ],
      },
      P000: {
        predecessors: ['G000'],
        predicates: [{ name: 'executability', kind: 'artifact', path: 'executability.json' }],
      },
      M020: {
        predecessors: ['P000'],
        excludeFromAll: true,
        predicates: [{ name: 'publish', kind: 'artifact', path: 'publish-decision.json' }],
      },
    },
  };
}

function writeCompleteFixture(root: string): void {
  fs.writeFileSync(path.join(root, 'scripts', 'swarm-gate.ts'), 'export {};\n');
  fs.writeFileSync(path.join(root, 'executability.json'), '{}\n');
  writeJson(root, 'reports/swarm-study/factory/gates.json', completeFixtureSpec());
}

describe('swarm gate complete fixture', () => {
  it('passes a complete fixture', async () => {
    const root = makeRoot();
    writeCompleteFixture(root);
    const result = await evaluateGate('G000', { repoRoot: root, writeResults: false });
    expect(result.exitCode).toBe(0);
    expect(result.passed).toBe(true);
    expect(await runSwarmGate(['--id', 'G000'], { repoRoot: root, writeResults: false })).toBe(0);
  });
});

describe('swarm gate failures', () => {
  it('fails a missing artifact with exit 1', async () => {
    const root = makeRoot();
    writeCompleteFixture(root);
    fs.unlinkSync(path.join(root, 'scripts', 'swarm-gate.ts'));
    const result = await evaluateGate('G000', { repoRoot: root, writeResults: false });
    expect(result.exitCode).toBe(1);
    expect(result.passed).toBe(false);
    expect(result.failingReasons.some((reason) => reason.includes('missing artifact'))).toBe(true);
    expect(await runSwarmGate(['--id', 'G000'], { repoRoot: root, writeResults: false })).toBe(1);
  });

  it('exits 2 when the spec is unusable', async () => {
    const root = makeRoot();
    writeCompleteFixture(root);
    fs.writeFileSync(path.join(root, 'reports', 'swarm-study', 'factory', 'gates.json'), '{');
    expect(() => loadGateSpec(root)).toThrow();
    expect(await runSwarmGate(['--id', 'G000'], { repoRoot: root, writeResults: false })).toBe(2);
    expect(await swarmGateMain(['--id', 'G000'], root)).toBe(2);
  });

  it('fails skip statuses', async () => {
    const root = makeRoot();
    writeCompleteFixture(root);
    writeJson(root, 'reports/swarm-study/factory/scoreboard.json', {
      workOrders: { G000: { status: 'skipped' } },
    });
    const result = await evaluateGate('G000', { repoRoot: root, writeResults: false });
    expect(result.exitCode).toBe(1);
    expect(result.failingReasons.some((reason) => reason.includes('forbidden'))).toBe(true);
  });

  it('blocks the next work order when a predecessor fails', async () => {
    const root = makeRoot();
    writeCompleteFixture(root);
    fs.unlinkSync(path.join(root, 'scripts', 'swarm-gate.ts'));
    const next = await evaluateGate('P000', { repoRoot: root, writeResults: false });
    expect(next.exitCode).toBe(1);
    expect(next.failingReasons.some((reason) => reason.includes('predecessor G000'))).toBe(true);
  });

  it('fails --all if any required gate is missing', async () => {
    const root = makeRoot();
    writeCompleteFixture(root);
    const spec = completeFixtureSpec();
    spec.requiredIds = ['G000', 'P000', 'M000', 'M020'];
    writeJson(root, 'reports/swarm-study/factory/gates.json', spec);
    const evaluated = await evaluateAll({ repoRoot: root, writeResults: false });
    expect(evaluated.exitCode).toBe(2);
    expect(await runSwarmGate(['--all'], { repoRoot: root, writeResults: false })).toBe(2);
  });

  it('ignores a hand-edited passed bit during --all', async () => {
    const root = makeRoot();
    writeCompleteFixture(root);
    fs.unlinkSync(path.join(root, 'executability.json'));
    writeJson(root, 'reports/swarm-study/factory/gates/P000.json', {
      id: 'P000',
      passed: true,
      exitCode: 0,
    });
    const evaluated = await evaluateAll({ repoRoot: root, writeResults: false });
    expect(evaluated.exitCode).not.toBe(0);
  });

  it('requires a command result field to hold the exact required value', async () => {
    const root = makeRoot();
    writeCompleteFixture(root);
    const spec = completeFixtureSpec();
    const printing = (script: string): GateSpec => ({
      ...spec,
      gates: {
        ...spec.gates,
        G000: {
          predecessors: [],
          predicates: [
            {
              name: 'reencoded',
              kind: 'commandJsonEquals',
              argv: [process.execPath, '-e', script],
              field: 'recordingReencoded',
              equals: true,
            },
          ],
        },
      },
    });
    const evaluate = (script: string) =>
      evaluateGate('G000', { repoRoot: root, writeResults: false }, printing(script));
    expect(
      (
        await evaluate(
          'console.log("log line"); console.log(JSON.stringify({ recordingReencoded: true }))',
        )
      ).passed,
    ).toBe(true);
    const hashOnly = await evaluate('console.log(JSON.stringify({ recordingReencoded: false }))');
    expect(hashOnly.passed).toBe(false);
    expect(hashOnly.failingReasons.some((reason) => reason.includes('recordingReencoded'))).toBe(
      true,
    );
    expect((await evaluate('console.log("{}")')).passed).toBe(false);
    expect((await evaluate('console.log("not json")')).passed).toBe(false);
    expect(
      (await evaluate('console.log(JSON.stringify({ recordingReencoded: true })); process.exit(1)'))
        .passed,
    ).toBe(false);
  });
});

describe('swarm gate hermetic validation', { timeout: 30_000 }, () => {
  function gitInit(root: string): void {
    const git = (...args: string[]) =>
      execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], {
        cwd: root,
        stdio: 'ignore',
      });
    git('init', '-q');
    git('add', '-A');
    git('commit', '-q', '-m', 'fixture');
  }

  function commandSpec(script: string): GateSpec {
    const spec = completeFixtureSpec();
    return {
      ...spec,
      gates: {
        ...spec.gates,
        G000: {
          predecessors: [],
          predicates: [{ name: 'cmd', kind: 'command', argv: [process.execPath, '-e', script] }],
        },
      },
    };
  }

  function fixtureRepo(script: string): string {
    const root = makeRoot();
    writeCompleteFixture(root);
    writeJson(root, 'reports/swarm-study/factory/gates.json', commandSpec(script));
    fs.writeFileSync(path.join(root, 'tracked.txt'), 'committed\n');
    gitInit(root);
    return root;
  }

  it('fails a gate whose validation rewrites a tracked file', async () => {
    const root = fixtureRepo('require("fs").writeFileSync("tracked.txt", "rewritten\\n")');
    expect(await runSwarmGate(['--id', 'G000'], { repoRoot: root })).toBe(1);
    const written = JSON.parse(
      fs.readFileSync(path.join(root, 'reports/swarm-study/factory/gates/G000.json'), 'utf8'),
    ) as { failingReasons: string[] };
    expect(written.failingReasons.join('\n')).toContain(
      'validation modified the working tree: tracked.txt',
    );
  });

  it('fails --all when validation leaves an untracked file', async () => {
    const root = fixtureRepo('require("fs").writeFileSync("stray.json", "{}")');
    expect(await runSwarmGate(['--all'], { repoRoot: root })).toBe(1);
    const all = JSON.parse(
      fs.readFileSync(path.join(root, 'reports/swarm-study/factory/gates/all.json'), 'utf8'),
    ) as { failingReasons: string[] };
    expect(all.failingReasons.join('\n')).toContain('stray.json');
  });

  it('passes when validation only writes outside the tree and the gate writes its results', async () => {
    const root = fixtureRepo(
      'const fs=require("fs"),os=require("os"),p=require("path");fs.writeFileSync(p.join(fs.mkdtempSync(p.join(os.tmpdir(),"gate-")),"x"),"1")',
    );
    fs.writeFileSync(path.join(root, 'tracked.txt'), 'dirty before the run\n');
    expect(await runSwarmGate(['--all'], { repoRoot: root })).toBe(0);
    expect(await runSwarmGate(['--id', 'G000'], { repoRoot: root })).toBe(0);
  });
});
