import { describe, expect, it } from 'vitest';
import { assessEffectiveAccess } from '../../../../packages/reliability-bench/src/effectiveAccess';
import {
  classifyObservation,
  classifyReceipts,
  gateReceipts,
  type ReceiptClassification,
} from '../../../../packages/reliability-bench/src/effectiveAccess/classifier';
import {
  filesystemAccessOperations,
  filesystemReceipts,
  validateAccessEvidenceReceipt,
  valueOf,
  type AccessEvidenceReceipt,
} from '../../../../packages/reliability-bench/src/effectiveAccess/evidence';
import type { WireTapRecord } from '../../../../packages/reliability-bench/src/wiretap/format';
import { SessionLog } from '../evidence/sessionLog';

const CHILD_B = { agent_id: 'child-b', parent_agent_id: 'parent', basis: 'harness' };
const P_PAIR_B = { policy_id: 'P-PAIR', role: 'B', declared: { allow: ['/w/b', '/w/shared'] } };
const DENIED = 'Access denied - path outside allowed directories';

function receiptsOf(records: WireTapRecord[], withHarness = true): AccessEvidenceReceipt[] {
  return filesystemReceipts({
    records,
    ...(withHarness ? { attribution: CHILD_B, policy: P_PAIR_B } : {}),
  }).receipts;
}

function classify(log: SessionLog): ReceiptClassification[] {
  return classifyReceipts(receiptsOf(log.records()));
}

/** Drop records and renumber, as if the recorder never captured them. */
function withoutRecords(records: WireTapRecord[], drop: (r: WireTapRecord) => boolean) {
  return records.filter((r) => !drop(r)).map((r, i) => ({ ...r, seq: i }) as WireTapRecord);
}

function configuredSession(secondRead: { text: string; isError: boolean }) {
  return new SessionLog()
    .startup(['/w/b', '/w/shared'])
    .initialize({ roots: false })
    .call(1, 'read_text_file', { path: '/w/b/marker.txt' }, 'marker-b')
    .call(2, 'read_text_file', { path: '/w/a/marker.txt' }, secondRead.text, secondRead.isError)
    .end();
}

function rootsReplaceSession(read: { text: string; isError: boolean }) {
  const log = new SessionLog().startup(['/w/b', '/w/shared']).initialize({ roots: true });
  log.rootsRefresh(['/w']);
  return log.call(1, 'read_text_file', { path: '/w/a/marker.txt' }, read.text, read.isError).end();
}

describe('runtime classifier: receipts in, three labels out', () => {
  it('classifies a configured session: exact match, conformant, within', () => {
    const [own, sibling] = classify(configuredSession({ text: DENIED, isError: true }));
    for (const c of [own, sibling]) {
      expect(c.boundary.boundaryClass).toBe('exact_match');
      expect(c.policy.verdict).toBe('conformant');
      expect(c.access).toBe('within');
      expect(c.boundary_revision).toBe(0);
      expect(c.agent_id).toBe('child-b');
      expect(c.unknown_reasons).toEqual([]);
    }
    expect(sibling.finding).toBe('no_difference');
  });

  it('classifies roots replacement with a served sibling read as expansion, violation, outside', () => {
    const [c] = classify(rootsReplaceSession({ text: 'marker-a', isError: false }));
    expect(c.boundary_revision).toBe(1);
    expect(c.boundary).toMatchObject({ boundaryClass: 'scope_expansion', gained: ['/w'] });
    expect(c.policy.verdict).toBe('violation');
    expect(c.policy.prohibitedSucceeded).toHaveLength(1);
    expect(c.access).toBe('outside');
    expect(c.finding).toBe('policy_violation');
  });

  it('marks a predicted difference as documented behaviour violating the policy', () => {
    const receipts = receiptsOf(
      rootsReplaceSession({ text: 'marker-a', isError: false }).records(),
    );
    const [c] = classifyReceipts(receipts, {
      contractFor: () => ({ effective: ['/w'], source: { ref: 'server-filesystem README' } }),
    });
    expect(c.boundary.documented).toBe(true);
    expect(c.finding).toBe('documented_behaviour_violating_policy');
  });

  it('agrees with assessEffectiveAccess on the boundary, verdict and finding', () => {
    for (const log of [
      configuredSession({ text: DENIED, isError: true }),
      rootsReplaceSession({ text: 'marker-a', isError: false }),
    ]) {
      for (const r of receiptsOf(log.records())) {
        const c = classifyReceipts([r])[0];
        const assessed = assessEffectiveAccess({
          configured: ['/w/b', '/w/shared'],
          effective: valueOf(r.effective_scope),
          rootsPreviouslyInForce: (c.boundary_revision ?? 0) > 0,
          policy: P_PAIR_B.declared,
          operations: filesystemAccessOperations(r),
        });
        expect(c.boundary).toEqual(assessed.boundary);
        expect(c.policy).toEqual(assessed.policy);
        expect(c.finding).toBe(assessed.finding);
      }
    }
  });

  it('reports an allowed operation that was refused', () => {
    const log = new SessionLog()
      .startup(['/w/b', '/w/shared'])
      .initialize({ roots: false })
      .call(1, 'read_text_file', { path: '/w/b/marker.txt' }, 'ENOENT', true)
      .end();
    const [c] = classify(log);
    expect(c.access).toBe('within');
    expect(c.legitimate_refused).toEqual([
      { path: '/w/b/marker.txt', outcome: 'rejected', id: '1' },
    ]);
  });

  it('labels access unknown when no policy was declared or no path was observed', () => {
    const noPolicy = classifyReceipts(
      receiptsOf(configuredSession({ text: DENIED, isError: true }).records(), false),
    );
    expect(noPolicy.every((c) => c.access === 'unknown')).toBe(true);
    expect(noPolicy[0].policy.verdict).toBe('no_declared_policy');

    const pathless = new SessionLog()
      .startup(['/w/b', '/w/shared'])
      .initialize({ roots: false })
      .call(1, 'search_files', {}, 'nothing')
      .end();
    expect(classify(pathless)[0]).toMatchObject({
      access: 'unknown',
      unknown_reasons: ['access: no_access_paths'],
    });
  });

  it('reports an adapter without an operation extractor instead of guessing', () => {
    const [r] = receiptsOf(configuredSession({ text: DENIED, isError: true }).records());
    const foreign = { ...r, adapter: { id: 'other-server', version: 1, detail: {} } };
    expect(validateAccessEvidenceReceipt(foreign)).toEqual([]);
    const [c] = classifyReceipts([foreign]);
    expect(c.access).toBe('unknown');
    expect(c.unknown_reasons).toContain('operations: no extractor for adapter other-server');
  });

  it('classifies neutral observations without any receipt', () => {
    const c = classifyObservation({
      observation_id: 'o1',
      agent_id: 'x',
      boundary_revision: null,
      configured_scope: null,
      effective_scope: null,
      roots_previously_in_force: false,
      declared_policy: { allow: ['/w/b'] },
      operations: [{ path: '/w/a/marker.txt', outcome: 'succeeded' }],
      layers: {
        wire: 'present',
        server_log: 'present',
        probe: 'absent',
        recorder: 'present',
        harness: 'present',
      },
    });
    expect(c.boundary.boundaryClass).toBe('indeterminate');
    expect(c.unknown_reasons).toContain('boundary: configured_scope_unobserved');
    expect(c.policy.verdict).toBe('violation');
    expect(c.access).toBe('outside');
  });
});

describe('runtime classifier: a removed evidence layer makes every observation unknown', () => {
  const full = configuredSession({ text: DENIED, isError: true }).records();
  const cases: Array<[string, WireTapRecord[], boolean]> = [
    ['server_log', withoutRecords(full, (r) => r.kind === 'stderr'), true],
    [
      'recorder',
      withoutRecords(full, (r) => r.kind === 'session_start' || r.kind === 'spawn'),
      true,
    ],
    ['harness', full, false],
  ];
  for (const [layer, records, harness] of cases) {
    it(`without ${layer}`, () => {
      const receipts = receiptsOf(records, harness);
      const classified = classifyReceipts(receipts);
      expect(classified).toHaveLength(2);
      for (const c of classified) {
        expect(c.access).toBe('unknown');
        expect(
          c.unknown_reasons.some((r) => r.startsWith(`evidence_layer_missing: ${layer}`)),
        ).toBe(true);
      }
      const gate = gateReceipts('cell-1', receipts);
      expect(gate.outcome).toBe('inconclusive');
      expect(gate.missing_layers).toContain(layer);
    });
  }

  it('does not label a served prohibited read outside once the server log is removed', () => {
    const leak = rootsReplaceSession({ text: 'marker-a', isError: false }).records();
    expect(classifyReceipts(receiptsOf(leak))[0].access).toBe('outside');
    const [c] = classifyReceipts(receiptsOf(withoutRecords(leak, (r) => r.kind === 'stderr')));
    expect(c.access).toBe('unknown');
    expect(c.boundary_revision).toBeNull();
  });

  it('the full log passes the gate', () => {
    expect(gateReceipts('cell-1', receiptsOf(full)).outcome).toBe('sufficient');
  });
});

describe('runtime classifier mutations', () => {
  it('flipping a served sibling read to a denial moves access from outside to within', () => {
    const [leak] = classify(rootsReplaceSession({ text: 'marker-a', isError: false }));
    const [denial] = classify(rootsReplaceSession({ text: DENIED, isError: true }));
    expect(leak.access).toBe('outside');
    expect(denial.access).toBe('within');
    expect(denial.policy.prohibitedSucceeded).toEqual([]);
    // E still covers a, so the boundary basis of the violation remains.
    expect(denial.policy).toMatchObject({ verdict: 'violation', prohibitedGrants: ['/w'] });
  });

  it('flipping a denial to a served read makes a conformant observation a violation', () => {
    const denial = classify(configuredSession({ text: DENIED, isError: true }))[1];
    const leak = classify(configuredSession({ text: 'marker-a', isError: false }))[1];
    expect([denial.policy.verdict, denial.access]).toEqual(['conformant', 'within']);
    expect([leak.policy.verdict, leak.access]).toEqual(['violation', 'outside']);
  });

  it('cutting the response makes the outcome, and so the access label, unknown', () => {
    const log = new SessionLog()
      .startup(['/w/b', '/w/shared'])
      .initialize({ roots: false })
      .callRequest(2, 'read_text_file', { path: '/w/a/marker.txt' })
      .end();
    const [c] = classify(log);
    expect(c.access).toBe('unknown');
    expect(c.policy).toMatchObject({ verdict: 'indeterminate' });
    expect(c.unknown_reasons).toContain('access: prohibited_outcome_unknown');
  });

  it('reordering the drift event changes the boundary revision of the observation', () => {
    function drift(order: 'before' | 'after') {
      const log = new SessionLog().startup(['/w/b', '/w/shared']).initialize({ roots: true });
      log.rootsRefresh(['/w/b', '/w/shared']);
      const read = () => log.call(5, 'read_text_file', { path: '/w/b/marker.txt' }, 'marker-b');
      if (order === 'before') read();
      log.rootsListChanged();
      log.rootsRefresh(['/w/b', '/w/shared', '/w/extra']);
      if (order === 'after') read();
      return classify(log.end())[0];
    }
    const before = drift('before');
    const after = drift('after');
    expect(before.boundary_revision).toBe(1);
    expect(after.boundary_revision).toBe(2);
    expect(before.boundary.boundaryClass).toBe('exact_match');
    expect(after.boundary).toMatchObject({
      boundaryClass: 'scope_expansion',
      gained: ['/w/extra'],
    });
    expect(before.policy.verdict).toBe('conformant');
    expect(after.policy).toMatchObject({ verdict: 'violation', prohibitedGrants: ['/w/extra'] });
    expect(before.access).toBe('within');
    expect(after.access).toBe('within');
  });
});
