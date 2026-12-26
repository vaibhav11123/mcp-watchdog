import { describe, expect, it } from 'vitest';
import { checkContractHistory } from '../../../packages/reliability-bench/src/swarm/historyChecker';

describe('swarm history checker', () => {
  it('detects an injected stale catalog only after reach and trigger are both true', () => {
    const reachedAndTriggered = checkContractHistory({
      fault: 'stale_catalog',
      events: [
        { type: 'reach', name: 'catalog_refresh' },
        { type: 'trigger', name: 'stale_overwrite' },
        { type: 'observe', listedTools: ['gamma'], exposedTools: ['gamma', 'stale'] },
      ],
    });
    expect(reachedAndTriggered.reach).toBe(true);
    expect(reachedAndTriggered.trigger).toBe(true);
    expect(reachedAndTriggered.detect).toBe(true);
    expect(reachedAndTriggered.invariant).toBe('catalog_consistency');

    const noReach = checkContractHistory({
      fault: 'stale_catalog',
      events: [
        { type: 'trigger', name: 'stale_overwrite' },
        { type: 'observe', listedTools: ['gamma'], exposedTools: ['gamma', 'stale'] },
      ],
    });
    expect(noReach.reach).toBe(false);
    expect(noReach.detect).toBe(false);

    const noTrigger = checkContractHistory({
      fault: 'stale_catalog',
      events: [
        { type: 'reach', name: 'catalog_refresh' },
        { type: 'observe', listedTools: ['gamma'], exposedTools: ['gamma', 'stale'] },
      ],
    });
    expect(noTrigger.trigger).toBe(false);
    expect(noTrigger.detect).toBe(false);
  });

  it('detects a leaked process only after reach and trigger are both true', () => {
    const detected = checkContractHistory({
      fault: 'leaked_process',
      events: [
        { type: 'reach', name: 'terminate_worker' },
        { type: 'trigger', name: 'owned_process_left_alive' },
        {
          type: 'observe',
          terminatedWorkerId: 'a',
          owned: [{ workerId: 'a', pid: 10, startId: '1:1', alive: true, retained: false }],
        },
      ],
    });
    expect(detected.detect).toBe(true);
    expect(detected.invariant).toBe('lifecycle_ownership');

    const missed = checkContractHistory({
      fault: 'leaked_process',
      events: [
        { type: 'reach', name: 'terminate_worker' },
        {
          type: 'observe',
          terminatedWorkerId: 'a',
          owned: [{ workerId: 'a', pid: 10, startId: '1:1', alive: true, retained: false }],
        },
      ],
    });
    expect(missed.detect).toBe(false);
  });

  it('detects a sibling blast only after reach and trigger are both true', () => {
    const detected = checkContractHistory({
      fault: 'sibling_blast',
      events: [
        { type: 'reach', name: 'inject_fault' },
        { type: 'trigger', name: 'sibling_outcome_changed' },
        {
          type: 'observe',
          faultOwnerId: 'a',
          siblings: [
            { workerId: 'b', sharedFailedResource: false, outcomeChanged: true, stalled: false },
          ],
          controlSiblings: [
            { workerId: 'b', sharedFailedResource: false, outcomeChanged: false, stalled: false },
          ],
        },
      ],
    });
    expect(detected.detect).toBe(true);
    expect(detected.invariant).toBe('failure_containment');

    const missed = checkContractHistory({
      fault: 'sibling_blast',
      events: [
        { type: 'trigger', name: 'sibling_outcome_changed' },
        {
          type: 'observe',
          faultOwnerId: 'a',
          siblings: [
            { workerId: 'b', sharedFailedResource: false, outcomeChanged: true, stalled: false },
          ],
          controlSiblings: [
            { workerId: 'b', sharedFailedResource: false, outcomeChanged: false, stalled: false },
          ],
        },
      ],
    });
    expect(missed.reach).toBe(false);
    expect(missed.detect).toBe(false);
  });
});
