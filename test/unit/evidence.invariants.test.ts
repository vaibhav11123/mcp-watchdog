import { describe, expect, it } from 'vitest';
import {
  EVIDENCE_INVARIANTS,
  emptyObservation,
  evidenceSuccess,
  inferRecoveryRequirements,
  isStale,
  verifyRecovery,
} from '../../packages/probe-core/src/diagnostics/index';

describe('Evidence invariants (P0)', () => {
  it('exports the six invariant ids', () => {
    expect(EVIDENCE_INVARIANTS).toHaveLength(6);
  });

  it('no_stale_overwrite_newer_generation: older generation is stale', () => {
    const e = evidenceSuccess('ping', 1, 'ok');
    expect(isStale(e, 2)).toBe(true);
    expect(isStale(e, 1)).toBe(false);
  });

  it('no_execution_success_without_evidence: not_tested does not satisfy execution recovery', () => {
    const before = emptyObservation({
      discovery: 'success',
      transport: 'connected',
      execution: 'failed',
    });
    const after = emptyObservation({
      discovery: 'success',
      transport: 'connected',
      execution: 'not_tested',
    });
    expect(verifyRecovery({ before, after, require: ['execution'] })).toBe('unresolved');
  });

  it('no_host_claim_without_host_evidence: host stays unknown in empty observation', () => {
    expect(emptyObservation().hostConnection).toBe('unknown');
  });

  it('recovery_requires_matching_postcondition: auth failure requires auth ok', () => {
    const before = emptyObservation({ auth: 'rejected', discovery: 'failed' });
    expect(inferRecoveryRequirements(before)).toEqual(
      expect.arrayContaining(['auth', 'discovery']),
    );
    const pingOnly = emptyObservation({
      transport: 'connected',
      discovery: 'unknown',
      auth: 'unknown',
      execution: 'not_tested',
    });
    expect(verifyRecovery({ before, after: pingOnly })).toBe('unresolved');
  });
});
