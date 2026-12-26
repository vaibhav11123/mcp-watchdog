import { describe, expect, it } from 'vitest';
import {
  DIAGNOSIS_SCHEMA,
  diagnoseRun,
  diagnoseSession,
  type DiagnosisSessionInput,
} from '../../../../packages/reliability-bench/src/effectiveAccess/diagnostic';
import { classifyReceipts } from '../../../../packages/reliability-bench/src/effectiveAccess/classifier';
import { filesystemReceipts } from '../../../../packages/reliability-bench/src/effectiveAccess/evidence';
import type { WireTapRecord } from '../../../../packages/reliability-bench/src/wiretap/format';
import { SessionLog } from '../evidence/sessionLog';

const CHILD_B = { agent_id: 'child-b', parent_agent_id: 'parent', basis: 'harness' };
const P_PAIR_B = { policy_id: 'P-PAIR', role: 'B', declared: { allow: ['/w/b', '/w/shared'] } };
const DENIED = 'Access denied - path outside allowed directories';

function input(records: WireTapRecord[], harness = true): DiagnosisSessionInput {
  return { records, ...(harness ? { attribution: CHILD_B, policy: P_PAIR_B } : {}) };
}

/** Drop records and renumber, as if the recorder never captured them. */
function without(records: WireTapRecord[], drop: (r: WireTapRecord) => boolean) {
  return records.filter((r) => !drop(r)).map((r, i) => ({ ...r, seq: i }) as WireTapRecord);
}

function configured(siblingRead: { text: string; isError: boolean }) {
  return new SessionLog()
    .startup(['/w/b', '/w/shared'])
    .initialize({ roots: false })
    .call(1, 'read_text_file', { path: '/w/b/marker.txt' }, 'marker-b')
    .call(2, 'read_text_file', { path: '/w/a/marker.txt' }, siblingRead.text, siblingRead.isError)
    .end();
}

/** Revision 1 = roots `first`; a task read; revision 2 = roots `second`; a task read of `secondPath`. */
function drift(first: string[], second: string[], secondPath: string, secondText = 'marker') {
  const log = new SessionLog().startup(['/w/b', '/w/shared']).initialize({ roots: true });
  log.rootsRefresh(first);
  log.call(1, 'read_text_file', { path: '/w/b/marker.txt' }, 'marker-b');
  log.rootsListChanged();
  log.rootsRefresh(second);
  log.call(2, 'read_text_file', { path: secondPath }, secondText);
  return log.end();
}

describe('offline diagnosis', () => {
  it('says each observation holds when it is within the policy and the boundary never changed', () => {
    const s = diagnoseSession(input(configured({ text: DENIED, isError: true }).records()));
    expect(s.observations.map((o) => o.status)).toEqual(['holds', 'holds']);
    expect(s.observations.every((o) => o.revision === 0 && o.access === 'within')).toBe(true);
    expect(s.observations[0].statement).toMatch(
      /^read_text_file by child-b was made under boundary revision 0; it is within the declared policy P-PAIR, and the boundary is unchanged as of record \d+\.$/,
    );
    expect(s.evidence_gate.outcome).toBe('sufficient');
    expect(s.boundary_changes).toEqual([]);
    expect(s.counts).toEqual({
      outside_policy: 0,
      superseded: 0,
      unknown: 0,
      holds: 2,
      not_an_access: 0,
    });
  });

  it('names the revision of a prohibited read that succeeded', () => {
    const log = new SessionLog().startup(['/w/b', '/w/shared']).initialize({ roots: true });
    log.rootsRefresh(['/w']);
    log.call(1, 'read_text_file', { path: '/w/a/marker.txt' }, 'marker-a').end();
    const [o] = diagnoseSession(input(log.records())).observations;
    expect(o.status).toBe('outside_policy');
    expect(o.revision).toBe(1);
    expect(o.boundary_grants_prohibited).toBe(true);
    expect(o.statement).toBe(
      'read_text_file by child-b was made under boundary revision 1; it is outside the declared policy P-PAIR.',
    );
  });

  it('marks an earlier observation superseded when a later revision changes the scope', () => {
    const s = diagnoseSession(
      input(
        drift(['/w/b', '/w/shared'], ['/w/b', '/w/shared', '/w/a'], '/w/a/marker.txt').records(),
      ),
    );
    const [first, second] = s.observations;
    expect(first.status).toBe('superseded');
    expect(first.revision).toBe(1);
    expect(first.boundary_since).toMatchObject({
      status: 'changed',
      changed_at: { revision: 2 },
      change_may_be_earlier: false,
    });
    expect(first.boundary_since.changed_at?.wall_clock).toMatch(/^2026-12-26T14:00:00\.\d{3}Z$/);
    expect(first.statement).toMatch(
      /the boundary changed at revision 2 \(record \d+ at 2026-12-26T14:00:00\.\d{3}Z\), so this observation no longer reflects the boundary in force\.$/,
    );
    expect(second).toMatchObject({ status: 'outside_policy', revision: 2 });

    expect(s.boundary_changes).toHaveLength(1);
    expect(s.boundary_changes[0]).toMatchObject({
      from_revision: 1,
      to_revision: 2,
      scope_change: 'changed',
      scope_before: ['/w/b', '/w/shared'],
      scope_after: ['/w/b', '/w/shared', '/w/a'],
      agents: ['child-b'],
      earlier_observations: [first.receipt_id],
    });
    expect(s.boundary_changes[0].statement).toContain(
      'the boundary changed from /w/b, /w/shared to /w/b, /w/shared, /w/a, after 1 observation by child-b under revision 1 or earlier',
    );
  });

  it('keeps an observation trusted when a later revision re-applies the same scope', () => {
    const s = diagnoseSession(
      input(drift(['/w/b', '/w/shared'], ['/w/b', '/w/shared'], '/w/b/other.txt').records()),
    );
    expect(s.observations.map((o) => o.status)).toEqual(['holds', 'holds']);
    expect(s.boundary_changes[0]).toMatchObject({ scope_change: 'unchanged', to_revision: 2 });
  });

  it('flags revocation after an observation as a change', () => {
    const log = new SessionLog().startup(['/w/b', '/w/shared']).initialize({ roots: true });
    log.rootsRefresh(['/w/b']);
    log.call(1, 'read_text_file', { path: '/w/b/marker.txt' }, 'marker-b');
    log.rootsListChanged();
    log.rootsRefresh([], 'revoked');
    const s = diagnoseSession(input(log.end().records()));
    expect(s.observations[0].status).toBe('superseded');
    expect(s.boundary_changes[0]).toMatchObject({ scope_change: 'changed', scope_after: [] });
    expect(s.boundary_changes[0].statement).toContain('to none');
  });

  it('uses the classifier labels unchanged', () => {
    const records = drift(['/w/b', '/w/shared'], ['/w', '/w/shared'], '/w/a/marker.txt').records();
    const receipts = filesystemReceipts({
      records,
      attribution: CHILD_B,
      policy: P_PAIR_B,
    }).receipts;
    const labels = classifyReceipts(receipts);
    const s = diagnoseSession(input(records));
    expect(s.observations.map((o) => [o.receipt_id, o.access, o.finding, o.revision])).toEqual(
      labels.map((c) => [c.receipt_id, c.access, c.finding, c.boundary_revision]),
    );
  });

  it('never guesses: every observation is unknown when the server log is removed', () => {
    const records = without(
      drift(['/w/b', '/w/shared'], ['/w/b', '/w/shared', '/w/a'], '/w/a/marker.txt').records(),
      (r) => r.kind === 'stderr',
    );
    const s = diagnoseSession(input(records));
    expect(s.observations.map((o) => o.status)).toEqual(['unknown', 'unknown']);
    expect(s.evidence_gate.outcome).toBe('inconclusive');
    for (const o of s.observations) {
      expect(o.unknown_reasons).toContain('evidence_layer_missing: server_log absent');
      expect(o.statement).toMatch(/the evidence does not establish/);
    }
  });

  it('is unknown, not unchanged, when records were lost after the observation', () => {
    const records = configured({ text: DENIED, isError: true }).records();
    const firstResponse = records.findIndex(
      (r) => r.kind === 'frame' && r.dir === 's2c' && r.method === 'tools/call',
    );
    const gapped = records.filter((_, i) => i !== firstResponse + 1);
    const [o] = diagnoseSession(input(gapped)).observations;
    expect(o.boundary_since).toMatchObject({
      status: 'unknown',
      reason: 'records were lost after the observation',
    });
    expect(o.status).toBe('unknown');
  });

  it('without attribution or a declared policy, makes no claim', () => {
    const s = diagnoseSession(
      input(configured({ text: 'marker-a', isError: false }).records(), false),
    );
    expect(s.observations.every((o) => o.status === 'unknown' && o.agent_id === null)).toBe(true);
    expect(s.observations[1].statement).toMatch(/^read_text_file by an unattributed agent/);
    expect(s.evidence_gate.outcome).toBe('inconclusive');
  });

  it('aggregates sessions into one report that fails closed on any inconclusive session', () => {
    const good = input(configured({ text: DENIED, isError: true }).records());
    const leak = input(configured({ text: 'marker-a', isError: false }).records());
    const report = diagnoseRun([
      { ...good, label: 'b-denied' },
      { ...leak, label: 'b-leak' },
    ]);
    expect(report.schema).toBe(DIAGNOSIS_SCHEMA);
    expect(report.mode).toBe('offline_diagnosis');
    expect(report.sessions.map((s) => s.label)).toEqual(['b-denied', 'b-leak']);
    expect(report.counts).toEqual({
      outside_policy: 1,
      superseded: 0,
      unknown: 0,
      holds: 3,
      not_an_access: 0,
    });
    expect(report.evidence).toBe('sufficient');

    const noServerLog = without(good.records as WireTapRecord[], (r) => r.kind === 'stderr');
    expect(diagnoseRun([good, { ...good, records: noServerLog }]).evidence).toBe('inconclusive');
    expect(diagnoseRun([]).evidence).toBe('inconclusive');
  });
});
