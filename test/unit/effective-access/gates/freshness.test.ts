import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runSwarmGate } from '../../../../packages/reliability-bench/src/swarm/gate';
import { CACHE_DIR_REL } from '../../../../packages/reliability-bench/src/swarm/gateCache';
import { cleanupTemps, eaSpec, tempRoot, writeJson } from './fixture';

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
  cleanupTemps();
});

function git(root: string, ...args: string[]): void {
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], {
    cwd: root,
    stdio: 'ignore',
  });
}

/** A git work tree whose one gate runs a command that counts its runs outside the repo. */
function countingRepo(freshOnly: boolean): { root: string; runs: () => number } {
  const root = tempRoot('ea-fresh-');
  const counter = path.join(tempRoot('ea-fresh-counter-'), 'runs.txt');
  const script = `require("fs").appendFileSync(${JSON.stringify(counter)}, "x\\n")`;
  const spec = eaSpec(
    {
      decide: {
        predicates: [{ name: 'cmd', kind: 'command', argv: [process.execPath, '-e', script] }],
      },
    },
    {},
    freshOnly ? {} : { freshOnly: false },
  );
  writeJson(root, 'gates.json', spec);
  git(root, 'init', '-q');
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '-m', 'fixture');
  const runs = () =>
    fs.existsSync(counter) ? fs.readFileSync(counter, 'utf8').split('\n').length - 1 : 0;
  return { root, runs };
}

async function gate(root: string, ...argv: string[]): Promise<{ code: number; line: string }> {
  let line = '';
  const code = await runSwarmGate(['--spec', 'gates.json', ...argv], {
    repoRoot: root,
    report: (text) => (line = text),
  });
  return { code, line };
}

describe('effective-access gate freshness', { timeout: 30_000 }, () => {
  it('never serves a decision from the command cache, nor writes one', async () => {
    const { root, runs } = countingRepo(true);
    for (const argv of [
      ['--id', 'decide'],
      ['--id', 'decide'],
      ['--all'],
      ['--all', '--audit-cache'],
    ]) {
      const { code, line } = await gate(root, ...argv);
      expect(code).toBe(0);
      expect(line).toContain('cache off (spec freshOnly)');
    }
    expect(runs()).toBe(4);
    expect(fs.existsSync(path.join(root, CACHE_DIR_REL))).toBe(false);
  });

  it('differs from a spec without freshOnly, which reuses a stored pass', async () => {
    const { root, runs } = countingRepo(false);
    await gate(root, '--id', 'decide');
    expect((await gate(root, '--id', 'decide')).line).toContain('1 reused, 0 ran');
    expect(runs()).toBe(1);
  });

  it('records the outcome in the gate result file', async () => {
    const { root } = countingRepo(true);
    await gate(root, '--id', 'decide');
    const written = JSON.parse(
      fs.readFileSync(path.join(root, 'factory/gates/decide.json'), 'utf8'),
    ) as { outcome: string; exitCode: number };
    expect(written).toMatchObject({ outcome: 'completed', exitCode: 0 });
  });
});
