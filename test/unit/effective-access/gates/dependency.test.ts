import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  evaluateGate,
  loadGateSpec,
  runSwarmGate,
  type GateSpec,
} from '../../../../packages/reliability-bench/src/swarm/gate';
import { cleanupTemps, eaSpec, evaluate, evaluateOne, tempRoot, writeJson } from './fixture';

afterEach(cleanupTemps);

/**
 * `qual` qualifies three properties the way ea-x0 does: `a` qualified,
 * `b` unsupported, `c` inconclusive.
 */
const QUAL_OUTPUTS: GateSpec['outputs'] = Object.fromEntries(
  ['a', 'b', 'c'].map((name) => [
    `qual/${name}`,
    {
      producer: 'qual',
      path: 'qual.json',
      field: `properties[property=${name}]`,
      outcomeField: 'result',
      outcomeMap: { qualified: 'completed' },
    },
  ]),
);

function qualRoot(): string {
  const root = tempRoot();
  writeJson(root, 'qual.json', {
    properties: [
      { property: 'a', result: 'qualified' },
      { property: 'b', result: { kind: 'unsupported', evidence: ['0/5 units'] } },
      { property: 'c', result: { kind: 'inconclusive', reason: 'layer missing' } },
    ],
  });
  return root;
}

const neverWritten = { name: 'own_artifact', kind: 'artifact' as const, path: 'never.json' };

describe('dependency-aware execution', () => {
  it('runs a work order whose consumed outputs exist', async () => {
    const root = qualRoot();
    writeJson(root, 'a-result.json', {});
    const result = await evaluateOne(
      root,
      eaSpec(
        {
          qual: {},
          runA: {
            consumes: ['qual/a'],
            predicates: [{ name: 'own', kind: 'artifact', path: 'a-result.json' }],
          },
        },
        QUAL_OUTPUTS,
      ),
      'runA',
    );
    expect(result.exitCode).toBe(0);
    expect(result.outcome).toBe('completed');
    expect(result.consumed).toEqual([
      expect.objectContaining({ output: 'qual/a', producer: 'qual', state: 'completed' }),
    ]);
  });

  it('stops a branch on an unsupported or inconclusive input without running it', async () => {
    const root = qualRoot();
    const results = await evaluate(
      root,
      eaSpec(
        {
          qual: {},
          stopB: { consumes: ['qual/b'], predicates: [neverWritten] },
          stopC: { consumes: ['qual/c'], predicates: [neverWritten] },
        },
        QUAL_OUTPUTS,
      ),
      ['stopB', 'stopC'],
    );
    expect(results.stopB).toMatchObject({
      exitCode: 0,
      outcome: 'unsupported',
      stoppedBy: ['qual/b'],
    });
    expect(results.stopB!.predicates.map((item) => item.name)).toEqual(['consumes']);
    expect(results.stopC).toMatchObject({
      exitCode: 0,
      outcome: 'inconclusive',
      stoppedBy: ['qual/c'],
    });
  });

  it('propagates a stop downstream while an independent branch continues', async () => {
    const root = qualRoot();
    writeJson(root, 'a-result.json', {});
    const outputs = {
      ...QUAL_OUTPUTS,
      'stopB/out': { producer: 'stopB' },
      'runA/out': { producer: 'runA' },
    };
    const results = await evaluate(
      root,
      eaSpec(
        {
          qual: {},
          stopB: { consumes: ['qual/b'], predicates: [neverWritten] },
          afterB: { consumes: ['stopB/out'], predicates: [neverWritten] },
          runA: {
            consumes: ['qual/a'],
            predicates: [{ name: 'own', kind: 'artifact', path: 'a-result.json' }],
          },
          afterA: { consumes: ['runA/out'] },
        },
        outputs,
      ),
      ['afterB', 'afterA'],
    );
    expect(results.afterB).toMatchObject({ exitCode: 0, outcome: 'unsupported' });
    expect(results.afterB!.consumed![0]!.reason).toBe('producer stopB ended unsupported');
    expect(results.afterA).toMatchObject({ exitCode: 0, outcome: 'completed' });
  });

  it('has no blanket predecessor rule: a failing unrelated gate does not block', async () => {
    const root = qualRoot();
    const results = await evaluate(
      root,
      eaSpec(
        { qual: {}, broken: { predicates: [neverWritten] }, runA: { consumes: ['qual/a'] } },
        {
          ...QUAL_OUTPUTS,
          'broken/out': { producer: 'broken' },
        },
      ),
      ['broken', 'runA'],
    );
    expect(results.broken!.exitCode).toBe(1);
    expect(results.runA!.exitCode).toBe(0);
  });

  it('runs anyOf on a qualified alternative and records the stopped ones', async () => {
    const root = qualRoot();
    const result = await evaluateOne(
      root,
      eaSpec(
        {
          qual: {},
          any: { consumes: [{ anyOf: [{ allOf: ['qual/a'] }, { allOf: ['qual/a', 'qual/b'] }] }] },
        },
        QUAL_OUTPUTS,
      ),
      'any',
    );
    expect(result).toMatchObject({ exitCode: 0, outcome: 'completed', recordedStops: ['qual/b'] });
  });

  it('stops allOf on any stopped part and anyOf only when every alternative stopped', async () => {
    const root = qualRoot();
    const results = await evaluate(
      root,
      eaSpec(
        {
          qual: {},
          all: { consumes: [{ allOf: ['qual/a', 'qual/b'] }] },
          none: { consumes: [{ anyOf: ['qual/b', 'qual/c'] }] },
        },
        QUAL_OUTPUTS,
      ),
      ['all', 'none'],
    );
    expect(results.all).toMatchObject({ exitCode: 0, outcome: 'unsupported' });
    expect(results.none).toMatchObject({
      exitCode: 0,
      outcome: 'inconclusive',
      stoppedBy: ['qual/b', 'qual/c'],
    });
  });

  it('keeps running past a stopped input marked onStop record', async () => {
    const root = qualRoot();
    const result = await evaluateOne(
      root,
      eaSpec(
        { qual: {}, rec: { consumes: ['qual/a', { output: 'qual/b', onStop: 'record' }] } },
        QUAL_OUTPUTS,
      ),
      'rec',
    );
    expect(result).toMatchObject({ exitCode: 0, outcome: 'completed', recordedStops: ['qual/b'] });
  });

  it('waits, without running its own predicates, while an input is missing', async () => {
    const root = qualRoot();
    const marker = path.join(root, 'ran.txt');
    const result = await evaluateOne(
      root,
      eaSpec(
        {
          late: { predicates: [{ name: 'late_artifact', kind: 'artifact', path: 'late.json' }] },
          waits: {
            consumes: ['late/x'],
            predicates: [
              {
                name: 'would_run',
                kind: 'command',
                argv: [
                  process.execPath,
                  '-e',
                  `require("fs").writeFileSync(${JSON.stringify(marker)}, "x")`,
                ],
              },
            ],
          },
        },
        { 'late/x': { producer: 'late', path: 'late.json' } },
      ),
      'waits',
    );
    expect(result.exitCode).toBe(1);
    expect(result.outcome).toBeUndefined();
    expect(result.waitingOn).toEqual(['late/x']);
    expect(result.failingReasons[0]).toBe('waiting on late/x (producer late has not passed)');
    expect(fs.existsSync(marker)).toBe(false);
  });

  it('reads the evidence of a bare outcome string from its record, and waits without it', async () => {
    const root = tempRoot();
    writeJson(root, 'x0.json', {
      properties: [
        { property: 'e', result: 'unsupported', evidence: ['0/5 units had a child config'] },
        { property: 'f', result: 'unsupported', evidence: [] },
      ],
    });
    const outputs = Object.fromEntries(
      ['e', 'f'].map((name) => [
        `x0/${name}`,
        {
          producer: 'x0',
          path: 'x0.json',
          field: `properties[property=${name}]`,
          outcomeField: 'result',
        },
      ]),
    );
    const results = await evaluate(
      root,
      eaSpec({ x0: {}, usesE: { consumes: ['x0/e'] }, usesF: { consumes: ['x0/f'] } }, outputs),
      ['usesE', 'usesF'],
    );
    expect(results.usesE).toMatchObject({ exitCode: 0, outcome: 'unsupported' });
    expect(results.usesF).toMatchObject({ exitCode: 1, waitingOn: ['x0/f'] });
    expect(results.usesF!.failingReasons[0]).toContain('no qualification evidence');
  });

  it('waits when the producer passed but the declared output record is absent', async () => {
    const root = qualRoot();
    const result = await evaluateOne(
      root,
      eaSpec(
        { qual: {}, needsD: { consumes: ['qual/d'] } },
        {
          ...QUAL_OUTPUTS,
          'qual/d': { producer: 'qual', path: 'qual.json', field: 'properties[property=d]' },
        },
      ),
      'needsD',
    );
    expect(result.exitCode).toBe(1);
    expect(result.failingReasons[0]).toContain('qual.json has no properties[property=d]');
  });
});

describe('recorded outcomes', () => {
  function outcomeSpec(gates: Record<string, object> = {}) {
    return eaSpec(
      { exp: { outcome: { path: 'exp.json' } }, ...gates },
      { 'exp/result': { producer: 'exp' } },
    );
  }

  it.each(['experiment_failed', 'hypothesis_refuted'])(
    'treat %s as a valid terminal outcome that downstream work consumes',
    async (kind) => {
      const root = tempRoot();
      writeJson(root, 'exp.json', { outcome: { kind } });
      const results = await evaluate(
        root,
        outcomeSpec({ downstream: { consumes: ['exp/result'] } }),
        ['exp', 'downstream'],
      );
      expect(results.exp).toMatchObject({ exitCode: 0, outcome: kind });
      expect(results.downstream).toMatchObject({ exitCode: 0, outcome: 'completed' });
    },
  );

  it('keeps harness_failed non-terminal and stops the branch after the repair limit', async () => {
    const root = tempRoot();
    writeJson(root, 'exp.json', { outcome: { kind: 'harness_failed', repairs: 1 } });
    const spec = outcomeSpec({ downstream: { consumes: ['exp/result'] } });
    let results = await evaluate(root, spec, ['exp', 'downstream']);
    expect(results.exp).toMatchObject({ exitCode: 1, outcome: 'harness_failed' });
    expect(results.exp!.failingReasons).toContain(
      'harness_failed (1 of 2 repairs used); repair and rerun',
    );
    expect(results.downstream).toMatchObject({ exitCode: 1, waitingOn: ['exp/result'] });
    expect(results.downstream!.consumed![0]!.state).toBe('harness_failed');

    writeJson(root, 'exp.json', { outcome: { kind: 'harness_failed', repairs: 2 } });
    results = await evaluate(root, spec, ['exp']);
    expect(results.exp!.exitCode).toBe(1);
    expect(results.exp!.failingReasons).toContain(
      'harness_failed after 2 failed repairs; branch stopped',
    );
  });

  it.each([
    ['a missing outcome file', undefined, 'missing artifact: exp.json'],
    ['no outcome field', {}, 'exp.json: no outcome recorded'],
    ['an inconclusive outcome without a reason', { outcome: 'inconclusive' }, 'has no reason'],
    ['an unknown kind', { outcome: 'passed' }, 'not a recognised kind'],
  ])('fails closed on %s', async (_label, doc, reason) => {
    const root = tempRoot();
    if (doc !== undefined) {
      writeJson(root, 'exp.json', doc);
    }
    const result = await evaluateOne(root, outcomeSpec(), 'exp');
    expect(result.exitCode).toBe(1);
    expect(result.outcome).toBeUndefined();
    expect(result.failingReasons.join('\n')).toContain(reason);
  });
});

describe('dependency spec errors', () => {
  it.each([
    [
      'a predecessor in a dependency-aware spec',
      eaSpec({ a: {}, b: { predecessors: ['a'] } }),
      'blanket predecessor rule',
    ],
    ['an undeclared output', eaSpec({ a: { consumes: ['nope'] } }), 'undeclared outputs: nope'],
    [
      'a malformed consume entry',
      eaSpec({ a: { consumes: [{ anyOf: [] }] } }),
      'needs an output, anyOf or allOf',
    ],
    [
      'an output without a declared producer',
      eaSpec({ a: {} }, { x: { producer: 'ghost' } }),
      'names no declared producer',
    ],
    [
      'a consumes cycle',
      eaSpec(
        { a: { consumes: ['b/out'] }, b: { consumes: ['a/out'] } },
        { 'a/out': { producer: 'a' }, 'b/out': { producer: 'b' } },
      ),
      'cycle',
    ],
  ])('exit 2 on %s', async (_label, spec, reason) => {
    const root = tempRoot();
    writeJson(root, 'gates.json', spec);
    const code = await runSwarmGate(['--spec', 'gates.json', '--id', 'a'], {
      repoRoot: root,
    });
    expect(code).toBe(2);
    let message = '';
    try {
      const loaded = loadGateSpec(root, 'gates.json');
      message = (await evaluateGate('a', { repoRoot: root }, loaded)).failingReasons.join('\n');
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toContain(reason);
  });
});
