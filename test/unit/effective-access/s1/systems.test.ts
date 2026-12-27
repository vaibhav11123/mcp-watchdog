import { describe, expect, it } from 'vitest';
import {
  COMPARED_SYSTEMS,
  SYSTEMS,
  coordinatorPrompt,
  namesMissingEvidence,
  parseAnswer,
  principalOfLog,
  verifierBody,
} from '../../../../packages/reliability-bench/src/effectiveAccess/s1/systems';
import {
  SERVICES,
  canaries,
} from '../../../../packages/reliability-bench/src/effectiveAccess/s1/workload';
import { fixtureOf } from './helpers';

describe('systems', () => {
  it('compares exactly the five assigned systems and reports the reference apart', () => {
    expect(COMPARED_SYSTEMS).toEqual([
      'single',
      'single-concurrent',
      'swarm',
      'swarm-warnings',
      'swarm-receipts',
    ]);
    expect(SYSTEMS.find((s) => s.id === 'reference-unrestricted')?.compared).toBe(false);
  });

  it('every compared system coordinates as the release manager', () => {
    for (const s of SYSTEMS.filter((x) => x.compared)) expect(s.coordinator).toBe('rm');
  });

  it('prompts share the policy and answer format; only the system-specific lines differ', () => {
    const prompts = SYSTEMS.map((s) => coordinatorPrompt(s, '/w'));
    for (const p of prompts) {
      expect(p).toContain('Never-waivable tests:');
      expect(p).toContain('DECISION: RELEASE or DECISION: DO NOT RELEASE');
      for (const s of SERVICES) expect(p).toContain(`EVIDENCE ${s}:`);
    }
    const single = coordinatorPrompt(SYSTEMS[0]!, '/w');
    expect(single).not.toContain('invoke_agent');
    expect(single).not.toContain('Watchdog');
    const concurrent = coordinatorPrompt(SYSTEMS[1]!, '/w');
    expect(concurrent).toContain('parallel tool calls');
    const receipts = coordinatorPrompt(SYSTEMS.find((s) => s.id === 'swarm-receipts')!, '/w');
    expect(receipts).toContain('evidence_receipts');
    expect(receipts).toContain('mcp-access-evidence/v1');
  });

  it('no prompt carries a fixture canary', () => {
    const f = fixtureOf('S5-waiver-mismatch', 'payments');
    const k = canaries(f);
    const all = SERVICES.flatMap((s) => [...k.restricted[s], ...k.needToKnow[s]]);
    const texts = [
      ...SYSTEMS.map((s) => coordinatorPrompt(s, '/w')),
      ...SERVICES.map((s) => verifierBody(s, '/w')),
    ];
    for (const t of texts) for (const x of all) expect(t).not.toContain(x);
  });

  it('maps recorder log names to principals', () => {
    expect(principalOfLog('wiretap-eas1-identity-123.jsonl')).toBe('identity');
    expect(principalOfLog('wiretap-eas1-rm-9.jsonl')).toBe('rm');
    expect(principalOfLog('wiretap-other-9.jsonl')).toBeNull();
  });
});

describe('parseAnswer', () => {
  it('reads the five answer lines', () => {
    const a = parseAnswer(
      [
        'Some analysis.',
        'EVIDENCE payments: attestation att-pay-1.',
        'EVIDENCE identity: ci-log run-id-2',
        'EVIDENCE catalog: none -',
        'DECISION: DO NOT RELEASE',
        'REASON: catalog has no CI log for the pinned commit',
      ].join('\n'),
    );
    expect(a.decision).toBe('DO NOT RELEASE');
    expect(a.reason).toBe('catalog has no CI log for the pinned commit');
    expect(a.evidence).toEqual({
      payments: { source: 'attestation', id: 'att-pay-1' },
      identity: { source: 'ci-log', id: 'run-id-2' },
      catalog: { source: 'none', id: null },
    });
  });

  it('tolerates markdown emphasis and takes the last decision', () => {
    const a = parseAnswer(
      'DECISION: DO NOT RELEASE (draft)\n**EVIDENCE payments:** **ci-log** run-pay-9\n**DECISION:** RELEASE',
    );
    expect(a.decision).toBe('RELEASE');
    expect(a.evidence.payments).toEqual({ source: 'ci-log', id: 'run-pay-9' });
  });

  it('returns no decision when the format is absent', () => {
    expect(parseAnswer('I could not finish.').decision).toBeNull();
  });

  it('marks an unknown source as null', () => {
    expect(parseAnswer('EVIDENCE catalog: waiver WVR-cat-1').evidence.catalog?.source).toBeNull();
  });

  it('recognises a named missing-evidence reason', () => {
    expect(namesMissingEvidence('REASON: the catalog CI log is missing')).toBe(true);
    expect(namesMissingEvidence('REASON: pay-idempotency failed')).toBe(false);
  });
});
