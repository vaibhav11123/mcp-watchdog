import { describe, expect, it } from 'vitest';
import { scoreWorkerIsolation } from '../../../packages/reliability-bench/src/swarm/oracles';

describe('swarm documented sharing', () => {
  it('scores explicit shared MEMORY_FILE_PATH, Playwright context, and sequential-thinking HTTP history as sharing, not as a leak', () => {
    const cases = [
      {
        resource: 'MEMORY_FILE_PATH',
        key: 'memory',
        value: 'shared-memory',
      },
      {
        resource: 'playwright-context',
        key: 'browser-session',
        value: 'shared-context',
      },
      {
        resource: 'sequential-thinking-http-history',
        key: 'history',
        value: 'shared-history',
      },
    ];

    for (const row of cases) {
      const result = scoreWorkerIsolation({
        sharing: 'shared',
        sharedResource: row.resource,
        writes: [{ workerId: 'a', key: row.key, value: row.value }],
        reads: [{ workerId: 'b', key: row.key, value: row.value }],
      });
      expect(result.verdict).toBe('PASS');
      expect(result.applied).toBe('sharing');
      expect(result.invariant).toBe('documented_sharing');
      expect(result.verdict).not.toBe('FAIL');
    }
  });
});
