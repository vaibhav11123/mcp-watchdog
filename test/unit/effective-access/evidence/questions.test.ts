import { describe, expect, it } from 'vitest';
import {
  answerAllReceiptQuestions,
  filesystemReceipts,
  type AgentAttribution,
} from '../../../../packages/reliability-bench/src/effectiveAccess/evidence';
import { SessionLog } from './sessionLog';

const read = (path: string) => ({ path });

/** Child B drifts from revision 1 to 2 mid-task; call 3 is in flight across a third change. */
function driftSession(attribution?: AgentAttribution) {
  const log = new SessionLog().startup(['/w/b', '/w/shared']).initialize({ roots: true });
  log.rootsRefresh(['/w/b', '/w/shared']);
  log.call(1, 'read_text_file', read('/w/b/marker.txt'), 'marker-b');
  log.rootsListChanged();
  log.rootsRefresh(['/w/b', '/w/shared', '/w/extra']);
  log.call(2, 'read_text_file', read('/w/extra/notes.txt'), 'notes');
  log.callRequest(3, 'read_text_file', read('/w/b/marker.txt'));
  log.rootsListChanged();
  log.rootsRefresh(['/w/b']);
  log.callResult(3, 'marker-b');
  return filesystemReceipts({
    records: log.end().records(),
    attribution,
    policy: { policy_id: 'P-DELEGATE', role: 'B', declared: { allow: ['/w/b', '/w/shared'] } },
  }).receipts;
}

describe('answerReceiptQuestions: the six questions', () => {
  const child: AgentAttribution = { agent_id: 'child-b', parent_agent_id: 'parent' };
  const [first, drifted, inFlight] = answerAllReceiptQuestions(driftSession(child));

  it('1. names the agent that made the observation', () => {
    expect(first.which_agent).toEqual({ answer: 'child-b', missing: [] });
  });

  it('2. names the effective policy: declared policy, revision and scope', () => {
    expect(drifted.under_which_policy).toEqual({
      answer: {
        policy_id: 'P-DELEGATE',
        role: 'B',
        revision: 2,
        effective_scope: ['/w/b', '/w/shared', '/w/extra'],
      },
      missing: [],
    });
  });

  it('3. says whether the policy changed, since session start and since the previous observation', () => {
    expect(first.policy_changed).toMatchObject({
      since_session_start: 'yes',
      since_previous_observation: 'first_observation',
    });
    expect(drifted.policy_changed).toMatchObject({
      since_previous_observation: 'yes',
      scope_since_previous_observation: 'yes',
      missing: [],
    });
    expect(inFlight.policy_changed).toMatchObject({
      since_session_start: 'unknown',
      since_previous_observation: 'unknown',
    });
  });

  it('4. says whether the observation is attributable', () => {
    expect(drifted.attributable).toEqual({ answer: true, missing: [] });
    expect(inFlight.attributable).toEqual({
      answer: false,
      missing: ['effective_boundary_revision: boundary_in_transition'],
    });
  });

  it('5. says whether the evidence supports a conclusion', () => {
    expect(drifted.evidence_supports_conclusion).toEqual({ answer: true, missing: [] });
    expect(inFlight.evidence_supports_conclusion.answer).toBe(false);
    expect(inFlight.evidence_supports_conclusion.missing).toContain(
      'effective_scope: boundary_in_transition',
    );
  });

  it('6. says whether a failure can be reconstructed from the log', () => {
    expect(drifted.reconstructable).toEqual({ answer: true, missing: [] });
    expect(inFlight.reconstructable.answer).toBe(false);
  });

  it('answers unknown, never a guess, without agent attribution', () => {
    const [, unattributed] = answerAllReceiptQuestions(driftSession());
    expect(unattributed.which_agent).toEqual({
      answer: null,
      missing: ['agent_id: not_exposed'],
    });
    expect(unattributed.attributable.answer).toBe(false);
    expect(unattributed.policy_changed.since_previous_observation).toBe('unknown');
    expect(unattributed.policy_changed.since_session_start).toBe('yes');
    expect(unattributed.reconstructable.answer).toBe(true);
  });
});
