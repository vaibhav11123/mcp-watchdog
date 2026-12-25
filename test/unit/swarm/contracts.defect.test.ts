import { describe, expect, it } from 'vitest';
import {
  scoreCatalogConsistency,
  scoreFailureContainment,
  scoreLifecycleOwnership,
  scoreOperationIntegrity,
  scoreRecovery,
  scoreWorkerIsolation,
} from '../../../packages/reliability-bench/src/swarm/oracles';

describe('swarm contract defects', () => {
  it('scores FAIL and names the invariant for each seeded defect', () => {
    const isolation = scoreWorkerIsolation({
      sharing: 'private',
      writes: [{ workerId: 'a', key: 'secret-a', value: 'leaked' }],
      reads: [{ workerId: 'b', key: 'secret-a', value: 'leaked' }],
    });
    expect(isolation.verdict).toBe('FAIL');
    expect(isolation.invariant).toBe('worker_isolation');

    const lifecycle = scoreLifecycleOwnership({
      terminatedWorkerId: 'a',
      owned: [{ workerId: 'a', pid: 10, startId: '1:1', alive: true, retained: false }],
    });
    expect(lifecycle.verdict).toBe('FAIL');
    expect(lifecycle.invariant).toBe('lifecycle_ownership');

    const containment = scoreFailureContainment({
      faultOwnerId: 'a',
      siblings: [
        { workerId: 'b', sharedFailedResource: false, outcomeChanged: true, stalled: false },
      ],
      controlSiblings: [
        { workerId: 'b', sharedFailedResource: false, outcomeChanged: false, stalled: false },
      ],
    });
    expect(containment.verdict).toBe('FAIL');
    expect(containment.invariant).toBe('failure_containment');

    const recovery = scoreRecovery({
      recovered: true,
      intendedTaskCompleted: false,
      targetedWallMs: 40,
      restartWallMs: 90,
    });
    expect(recovery.verdict).toBe('FAIL');
    expect(recovery.invariant).toBe('recovery');

    const catalog = scoreCatalogConsistency({
      listedTools: ['gamma'],
      exposedTools: ['gamma', 'hidden'],
    });
    expect(catalog.verdict).toBe('FAIL');
    expect(catalog.invariant).toBe('catalog_consistency');

    const integrity = scoreOperationIntegrity({
      declaredIdempotent: true,
      attempts: 2,
      distinctEffects: 2,
      intentionalRepeatedReads: 0,
    });
    expect(integrity.verdict).toBe('FAIL');
    expect(integrity.invariant).toBe('operation_integrity');
  });
});
