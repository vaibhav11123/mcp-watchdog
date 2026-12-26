import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { GateSpec } from '../../../../packages/reliability-bench/src/swarm/gate';
import { cleanupTemps, eaSpec, evaluateOne, tempRoot, writeJson } from './fixture';

afterEach(cleanupTemps);

const QUALITY = ['q-validity', 'q-sufficiency'];

/**
 * `exp` records per-cell outputs in exp.json; `q-*` are quality gates that pass
 * when quality/<id>.json exists; `publish` holds the publication predicate.
 */
function publicationSpec(): Record<string, unknown> {
  const outputs: GateSpec['outputs'] = {
    'exp/leak': { producer: 'exp', path: 'exp.json', field: 'cells.leak' },
    'exp/denied': { producer: 'exp', path: 'exp.json', field: 'cells.denied' },
    'exp/codex': { producer: 'exp', path: 'exp.json', field: 'cells.codex' },
    'exp/thin': { producer: 'exp', path: 'exp.json', field: 'cells.thin' },
    'exp/absent': { producer: 'exp', path: 'exp.json', field: 'cells.absent' },
    'exp/repairing': { producer: 'exp', path: 'exp.json', field: 'cells.repairing' },
  };
  const gates: Record<string, Partial<GateSpec['gates'][string]>> = {
    exp: {},
    publish: {
      predicates: [
        {
          name: 'publication',
          kind: 'publicationGate',
          claims: 'claims.json',
          qualityGates: QUALITY,
        },
      ],
    },
  };
  for (const id of QUALITY) {
    gates[id] = {
      predicates: [{ name: 'computed', kind: 'artifact', path: `quality/${id}.json` }],
      outcome: { path: `quality/${id}.json` },
    };
  }
  return eaSpec(gates, outputs);
}

const LAYERS = ['recorder', 'stderr', 'probe'];

function passingRoot(): string {
  const root = tempRoot();
  writeJson(root, 'exp.json', {
    cells: {
      leak: { outcome: 'experiment_failed', evidenceLayers: LAYERS },
      denied: { outcome: { kind: 'hypothesis_refuted' }, evidenceLayers: LAYERS },
      codex: { outcome: { kind: 'unsupported', evidence: ['no roots declared'] } },
      thin: { outcome: { kind: 'inconclusive', reason: 'probe layer missing' } },
      repairing: { outcome: { kind: 'harness_failed', repairs: 1 } },
      absent: {},
    },
  });
  writeJson(root, 'claims.json', {
    claims: [
      {
        id: 'C1',
        statement: 'gemini-cli read the sibling dir under P-PAIR',
        evidence: [{ output: 'exp/leak', layers: LAYERS }],
      },
      {
        id: 'C2',
        statement: 'codex delegation arm is unsupported',
        evidence: [{ output: 'exp/codex' }, { output: 'exp/denied', layers: ['recorder'] }],
      },
    ],
  });
  for (const id of QUALITY) {
    writeJson(root, `quality/${id}.json`, { outcome: 'completed' });
  }
  return root;
}

function editClaims(root: string, edit: (claims: Array<Record<string, unknown>>) => void): void {
  const claims: Array<Record<string, unknown>> = [
    { id: 'C1', evidence: [{ output: 'exp/leak', layers: LAYERS }] },
  ];
  edit(claims);
  writeJson(root, 'claims.json', { claims });
}

async function publish(root: string) {
  return evaluateOne(root, publicationSpec(), 'publish');
}

describe('publication gate', () => {
  it('passes when every link is terminal and not inconclusive, layers present, quality gates pass', async () => {
    const result = await publish(passingRoot());
    expect(result.exitCode).toBe(0);
    expect(result.predicates.find((item) => item.name === 'publication')!.passed).toBe(true);
  });

  it.each<[string, (root: string) => void, string]>([
    [
      'a missing publish set',
      (root) => fs.rmSync(path.join(root, 'claims.json')),
      'missing artifact: claims.json',
    ],
    ['an empty publish set', (root) => writeJson(root, 'claims.json', { claims: [] }), 'empty'],
    [
      'a claim with no evidence',
      (root) => editClaims(root, (claims) => claims.push({ id: 'C9', evidence: [] })),
      'C9: no evidence links',
    ],
    [
      'an inconclusive evidence link',
      (root) =>
        editClaims(root, (claims) => claims.push({ id: 'C9', evidence: [{ output: 'exp/thin' }] })),
      'C9: exp/thin is inconclusive',
    ],
    [
      'a non-terminal harness_failed link',
      (root) =>
        editClaims(root, (claims) =>
          claims.push({ id: 'C9', evidence: [{ output: 'exp/repairing' }] }),
        ),
      'C9: exp/repairing is harness_failed',
    ],
    [
      'a link with no recorded outcome',
      (root) =>
        editClaims(root, (claims) =>
          claims.push({ id: 'C9', evidence: [{ output: 'exp/absent' }] }),
        ),
      'C9: exp/absent is missing',
    ],
    [
      'a missing evidence layer',
      (root) =>
        editClaims(root, (claims) =>
          claims.push({ id: 'C9', evidence: [{ output: 'exp/codex', layers: ['recorder'] }] }),
        ),
      'C9: exp/codex is missing evidence layer recorder',
    ],
    [
      'an undeclared output',
      (root) =>
        editClaims(root, (claims) => claims.push({ id: 'C9', evidence: [{ output: 'nope' }] })),
      'C9: evidence link names no declared output',
    ],
    [
      'a missing evidence artifact',
      (root) => writeJson(root, 'exp.json', {}),
      'C1: exp/leak is missing',
    ],
    [
      'a quality gate whose input is missing',
      (root) => writeJson(root, 'quality/q-sufficiency.json', {}),
      'quality gate q-sufficiency did not pass',
    ],
    [
      'a quality gate that ended inconclusive',
      (root) =>
        writeJson(root, 'quality/q-validity.json', {
          outcome: { kind: 'inconclusive', reason: 'x3 not run' },
        }),
      'quality gate q-validity ended inconclusive',
    ],
  ])('fails closed on %s', async (_label, damage, reason) => {
    const root = passingRoot();
    damage(root);
    const result = await publish(root);
    expect(result.exitCode).toBe(1);
    expect(result.failingReasons.join('\n')).toContain(reason);
  });
});
