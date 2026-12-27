import { describe, expect, it } from 'vitest';
import {
  blockedRunOrder,
  x10CellId,
} from '../../../../packages/reliability-bench/src/effectiveAccess/x10/design';
import {
  dayExhausted,
  dayRequests,
  finalAttempts,
  fitsToday,
  nextAction,
  nextPacificDayMs,
  pacificDay,
  parseLedger,
  type AttemptSummary,
  type LedgerEntry,
} from '../../../../packages/reliability-bench/src/effectiveAccess/x10/series';

const ORDER = blockedRunOrder(20261227, 2);
const CAPS = { requests: 10_000, tokens: 100_000_000 };

function attempt(index: number, patch: Partial<AttemptSummary> = {}): AttemptSummary {
  return {
    index,
    attempt: 1,
    status: 'valid',
    rateLimited: false,
    budgetExceeded: false,
    upstream: 9,
    retried: 0,
    totalTokens: 66_000,
    ...patch,
  };
}

function validThrough(n: number): AttemptSummary[] {
  return Array.from({ length: n }, (_, i) => attempt(i));
}

describe('ea-x10 series: next episode', () => {
  it('runs the planned order, block by block', () => {
    expect(nextAction(ORDER, [], CAPS)).toMatchObject({ kind: 'run', index: 0, attempt: 1 });
    expect(nextAction(ORDER, validThrough(5), CAPS)).toMatchObject({ kind: 'run', index: 5 });
    expect(nextAction(ORDER, validThrough(38), CAPS)).toEqual({ kind: 'done' });
  });

  it('reruns a quota-stopped episode once, at the end of its block', () => {
    const attempts = validThrough(19).map((a) =>
      a.index === 3 ? { ...a, status: 'inconclusive' as const, rateLimited: true } : a,
    );
    expect(nextAction(ORDER, attempts, CAPS)).toMatchObject({ kind: 'run', index: 3, attempt: 2 });
    const failedAgain = [
      ...attempts,
      attempt(3, { attempt: 2, status: 'inconclusive', budgetExceeded: true }),
    ];
    expect(nextAction(ORDER, failedAgain, CAPS)).toMatchObject({ kind: 'run', index: 19 });
  });

  it('finishes the block before any rerun, even when the stop came mid-block', () => {
    const attempts = [
      ...validThrough(3),
      attempt(3, { status: 'inconclusive', rateLimited: true }),
    ];
    expect(nextAction(ORDER, attempts, CAPS)).toMatchObject({ index: 4, attempt: 1 });
  });

  it('reruns harness failures at most twice per cell across the series', () => {
    const cellOf = (i: number) => x10CellId(ORDER[i]!.cell);
    const first = 0;
    const second = ORDER.findIndex((u, i) => i >= 19 && cellOf(i) === cellOf(first));
    const block1 = validThrough(19).map((a) =>
      a.index === first ? { ...a, status: 'harness_failed' as const } : a,
    );
    const afterTwo = [
      ...block1,
      attempt(first, { attempt: 2, status: 'harness_failed' }),
      attempt(first, { attempt: 3, status: 'valid' }),
    ];
    expect(nextAction(ORDER, block1, CAPS)).toMatchObject({ index: first, attempt: 2 });
    const block2 = [
      ...afterTwo,
      ...Array.from({ length: 19 }, (_, k) =>
        attempt(19 + k, 19 + k === second ? { status: 'harness_failed' } : {}),
      ),
    ];
    expect(nextAction(ORDER, block2, CAPS)).toEqual({ kind: 'done' });
    expect(finalAttempts(block2).find((a) => a.index === first)?.attempt).toBe(3);
  });

  it('stops at the campaign caps and after more than four quota pauses', () => {
    expect(nextAction(ORDER, validThrough(3), { requests: 27, tokens: 1e9 })).toMatchObject({
      kind: 'stop',
    });
    expect(nextAction(ORDER, validThrough(3), { requests: 1e6, tokens: 198_000 })).toMatchObject({
      kind: 'stop',
    });
    const pauses = Array.from({ length: 5 }, (_, i) =>
      attempt(i, { status: 'inconclusive', rateLimited: true }),
    );
    expect(nextAction(ORDER, pauses, CAPS)).toMatchObject({ kind: 'stop' });
    expect(nextAction(ORDER, pauses.slice(0, 4), CAPS)).toMatchObject({ kind: 'run', index: 4 });
  });
});

describe('ea-x10 series: shared free-tier ledger', () => {
  const at = Date.parse('2026-12-27T11:00:00Z');

  it('dates entries by Pacific day and finds the next reset', () => {
    expect(pacificDay(at)).toBe('2026-12-27');
    expect(pacificDay(Date.parse('2026-12-28T07:59:59Z'))).toBe('2026-12-27');
    expect(pacificDay(Date.parse('2026-12-28T08:00:00Z'))).toBe('2026-12-28');
    expect(nextPacificDayMs(at)).toBe(Date.parse('2026-12-28T08:00:00Z'));
  });

  it('sums every worker against the day cap and honours a provider 429', () => {
    const entries: LedgerEntry[] = parseLedger(
      [
        {
          worker: 'ea-x10-live-arms',
          pacificDay: '2026-12-27',
          atIso: '',
          requests: 300,
          tokens: 0,
        },
        { worker: 'fleet-doctor', pacificDay: '2026-12-27', atIso: '', requests: 50, tokens: 0 },
        {
          worker: 'ea-x10-live-arms',
          pacificDay: '2026-12-26',
          atIso: '',
          requests: 360,
          tokens: 0,
        },
      ]
        .map((e) => JSON.stringify(e))
        .join('\n'),
    );
    expect(dayRequests(entries, '2026-12-27')).toBe(350);
    expect(fitsToday(entries, '2026-12-27', 370, 22)).toBe(false);
    expect(fitsToday(entries, '2026-12-27', 370, 20)).toBe(true);
    const refused = [
      ...entries,
      {
        worker: 'ea-x10-live-arms',
        pacificDay: '2026-12-28',
        atIso: '',
        requests: 3,
        tokens: 0,
        dailyQuotaExhausted: true,
      },
    ];
    expect(dayExhausted(refused, '2026-12-28')).toBe(true);
    expect(fitsToday(refused, '2026-12-28', 370, 22)).toBe(false);
  });
});
