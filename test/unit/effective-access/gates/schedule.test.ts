import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadGateSpec, runSwarmGate } from '../../../../packages/reliability-bench/src/swarm/gate';
import { cleanupTemps, eaSpec, SPEC_REL, tempRoot, writeJson } from './fixture';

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

/** Logs start/end to `log` (outside the repo), sleeps `ms`, exits 0. */
function step(log: string, name: string, ms = 20): string[] {
  const script = [
    'const fs = require("fs");',
    `fs.appendFileSync(${JSON.stringify(log)}, "start ${name} " + Date.now() + "\\n");`,
    `setTimeout(() => { fs.appendFileSync(${JSON.stringify(log)}, "end ${name} " + Date.now() + "\\n"); }, ${ms});`,
  ].join(' ');
  return [process.execPath, '-e', script];
}

function command(log: string, name: string, ms?: number) {
  return { name, kind: 'command', argv: step(log, name, ms) } as never;
}

function events(log: string): Map<string, number> {
  const times = new Map<string, number>();
  if (!fs.existsSync(log)) {
    return times;
  }
  for (const line of fs.readFileSync(log, 'utf8').trim().split('\n')) {
    const [edge, name, at] = line.split(' ');
    times.set(`${edge} ${name}`, Number(at));
  }
  return times;
}

function repo(
  build: (log: string) => Record<string, unknown>,
  files: Record<string, unknown> = {},
): { root: string; log: string } {
  const root = tempRoot('ea-schedule-');
  const log = path.join(tempRoot('ea-schedule-log-'), 'log.txt');
  writeJson(root, SPEC_REL, build(log));
  for (const [rel, value] of Object.entries(files)) {
    writeJson(root, rel, value);
  }
  execFileSync('git', ['init', '-q'], { cwd: root });
  execFileSync('git', ['add', '-A'], { cwd: root });
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'f'], {
    cwd: root,
  });
  return { root, log };
}

async function gate(root: string, ...argv: string[]): Promise<{ code: number; lines: string[] }> {
  const lines: string[] = [];
  const code = await runSwarmGate(['--spec', SPEC_REL, ...argv], {
    repoRoot: root,
    report: (line) => lines.push(line),
    writeResults: false,
  });
  return { code, lines };
}

function scheduleLine(lines: string[]): string {
  return lines.find((line) => line.startsWith('swarm:gate schedule:')) ?? '';
}

describe('ea:gate scheduling of consumed inputs', { timeout: 30_000 }, () => {
  it('holds the commands of a gate whose input is missing and runs independent gates', async () => {
    const { root, log } = repo((l) =>
      eaSpec(
        {
          producer: { predicates: [command(l, 'producer')] },
          consumer: { consumes: ['out/missing'], predicates: [command(l, 'consumer')] },
          independent: { predicates: [command(l, 'independent')] },
        },
        { 'out/missing': { producer: 'producer', path: 'missing.json' } },
      ),
    );
    const { code, lines } = await gate(root, '--all', '--jobs', '2');
    const seen = events(log);
    expect(code).toBe(1);
    expect(seen.has('start producer')).toBe(true);
    expect(seen.has('start independent')).toBe(true);
    expect(seen.has('start consumer')).toBe(false);
    expect(scheduleLine(lines)).toContain('2 commands');
    expect(scheduleLine(lines)).toContain('1 held on unmet inputs');
    expect(lines).toContain('swarm:gate cache off (spec freshOnly): every command ran fresh');
    expect(fs.existsSync(path.join(root, '.factory-cache'))).toBe(false);
  });

  it('never starts the commands of a branch stopped by an unsupported input', async () => {
    const { root, log } = repo(
      (l) =>
        eaSpec(
          {
            producer: { outcome: { path: 'producer.json' } },
            consumer: { consumes: ['out/arm'], predicates: [command(l, 'consumer')] },
          },
          { 'out/arm': { producer: 'producer' } },
        ),
      { 'producer.json': { outcome: { kind: 'unsupported', evidence: ['x0/probe.json'] } } },
    );
    const { code, lines } = await gate(root, '--all', '--jobs', '2');
    expect(code).toBe(0);
    expect(events(log).has('start consumer')).toBe(false);
    expect(scheduleLine(lines)).toContain('1 held on unmet inputs');
  });

  it('plans the producer of a consumed output for --id and releases the consumer after it', async () => {
    const { root, log } = repo((l) =>
      eaSpec(
        {
          producer: { predicates: [command(l, 'producer', 150)] },
          consumer: { consumes: ['out/ready'], predicates: [command(l, 'consumer')] },
        },
        { 'out/ready': { producer: 'producer' } },
      ),
    );
    const { code, lines } = await gate(root, '--id', 'consumer', '--jobs', '2');
    const seen = events(log);
    expect(code).toBe(0);
    expect(scheduleLine(lines)).toContain('2 commands');
    expect(scheduleLine(lines)).not.toContain('held');
    expect(seen.get('start consumer')!).toBeGreaterThanOrEqual(seen.get('end producer')!);
  });

  it('releases each branch as soon as its own inputs resolve', async () => {
    const { root, log } = repo((l) =>
      eaSpec(
        {
          slowProducer: { predicates: [command(l, 'slowProducer', 400)] },
          slowConsumer: { consumes: ['out/slow'], predicates: [command(l, 'slowConsumer')] },
          fastProducer: { predicates: [command(l, 'fastProducer', 20)] },
          fastConsumer: { consumes: ['out/fast'], predicates: [command(l, 'fastConsumer')] },
        },
        {
          'out/slow': { producer: 'slowProducer' },
          'out/fast': { producer: 'fastProducer' },
        },
      ),
    );
    const { code } = await gate(root, '--all', '--jobs', '2');
    const seen = events(log);
    expect(code).toBe(0);
    expect(seen.get('start fastConsumer')!).toBeLessThan(seen.get('end slowProducer')!);
    expect(seen.get('start slowConsumer')!).toBeGreaterThanOrEqual(seen.get('end slowProducer')!);
  });

  it('keeps output availability checks off the command pool', () => {
    const root = tempRoot();
    writeJson(
      root,
      SPEC_REL,
      eaSpec(
        { producer: {}, consumer: { consumes: ['out/a'] } },
        {
          'out/a': {
            producer: 'producer',
            path: 'a.json',
            availableWhen: [{ name: 'probe', kind: 'command', argv: ['node', '-v'] }],
          },
        },
      ),
    );
    expect(() => loadGateSpec(root, SPEC_REL)).toThrow(/availableWhen must be file predicates/);
  });
});
