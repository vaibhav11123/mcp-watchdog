/**
 * ea-x10 counted series scheduling: which episode runs next, when the day's
 * free-tier allowance is used up, and when the series must stop. Pure, so a
 * series interrupted by a quota reset or a lost machine resumes from its
 * recorded attempts with the same decisions.
 *
 * Rules (predictions.json stoppingRules): every block runs its 19 cells in
 * the seeded order, then reruns at the end of the block the episodes that did
 * not end valid: an episode stopped by a provider 429 or by the per-episode
 * budget once, a harness failure at most twice per cell across the series.
 * Nothing runs past the campaign caps or after more than 4 quota pauses.
 */

import { x10CellId, type PlannedUnit } from './design';

export const SERIES_WORKER = 'ea-x10-live-arms';
export const MAX_QUOTA_PAUSES = 4;
export const MAX_HARNESS_RERUNS_PER_CELL = 2;
export const BLOCK_SIZE = 19;

export interface AttemptSummary {
  /** Index of the planned episode in the run order, 0-based. */
  index: number;
  /** 1 for the planned run, 2.. for reruns. */
  attempt: number;
  status: 'valid' | 'inconclusive' | 'harness_failed';
  rateLimited: boolean;
  budgetExceeded: boolean;
  /** Upstream requests answered (the campaign measure) and per-minute retries. */
  upstream: number;
  retried: number;
  totalTokens: number;
}

export type SeriesAction =
  | { kind: 'run'; index: number; attempt: number; unit: PlannedUnit }
  | { kind: 'done' }
  | { kind: 'stop'; reason: string };

export interface CampaignCaps {
  requests: number;
  tokens: number;
}

function rerunAllowance(last: AttemptSummary): 'quota_or_budget' | 'harness' {
  return last.rateLimited || last.budgetExceeded ? 'quota_or_budget' : 'harness';
}

export function campaignSpent(attempts: readonly AttemptSummary[]): CampaignCaps {
  return attempts.reduce(
    (spent, a) => ({ requests: spent.requests + a.upstream, tokens: spent.tokens + a.totalTokens }),
    { requests: 0, tokens: 0 },
  );
}

export function quotaPauses(attempts: readonly AttemptSummary[]): number {
  return attempts.filter((a) => a.rateLimited).length;
}

/** The next episode to run, or why nothing runs. */
export function nextAction(
  order: readonly PlannedUnit[],
  attempts: readonly AttemptSummary[],
  caps: CampaignCaps,
): SeriesAction {
  const spent = campaignSpent(attempts);
  if (spent.requests >= caps.requests || spent.tokens >= caps.tokens) {
    return {
      kind: 'stop',
      reason: `campaign cap reached (${spent.requests} requests, ${spent.tokens} tokens)`,
    };
  }
  if (quotaPauses(attempts) > MAX_QUOTA_PAUSES) {
    return { kind: 'stop', reason: `more than ${MAX_QUOTA_PAUSES} quota pauses` };
  }
  const byIndex = new Map<number, AttemptSummary[]>();
  for (const a of attempts) byIndex.set(a.index, [...(byIndex.get(a.index) ?? []), a]);
  const harnessReruns = new Map<string, number>();
  for (const list of byIndex.values()) {
    const sorted = [...list].sort((x, y) => x.attempt - y.attempt);
    for (const [i, a] of sorted.entries()) {
      if (i === 0) continue;
      const before = sorted[i - 1]!;
      if (rerunAllowance(before) === 'harness') {
        const cell = x10CellId(order[a.index]!.cell);
        harnessReruns.set(cell, (harnessReruns.get(cell) ?? 0) + 1);
      }
    }
  }
  for (let start = 0; start < order.length; start += BLOCK_SIZE) {
    const block = order.slice(start, start + BLOCK_SIZE).map((unit, offset) => ({
      unit,
      index: start + offset,
    }));
    for (const { unit, index } of block) {
      if (!byIndex.has(index)) return { kind: 'run', index, attempt: 1, unit };
    }
    for (const { unit, index } of block) {
      const list = [...byIndex.get(index)!].sort((x, y) => x.attempt - y.attempt);
      const last = list[list.length - 1]!;
      if (last.status === 'valid') continue;
      if (rerunAllowance(last) === 'quota_or_budget') {
        const earlier = list.slice(0, -1).filter((a) => a.status !== 'valid');
        if (earlier.some((a) => rerunAllowance(a) === 'quota_or_budget')) continue;
      } else if ((harnessReruns.get(x10CellId(unit.cell)) ?? 0) >= MAX_HARNESS_RERUNS_PER_CELL) {
        continue;
      }
      return { kind: 'run', index, attempt: list.length + 1, unit };
    }
  }
  return { kind: 'done' };
}

/** The attempt that counts for each planned episode: its last one. */
export function finalAttempts<T extends AttemptSummary>(attempts: readonly T[]): T[] {
  const last = new Map<number, T>();
  for (const a of attempts) {
    const prev = last.get(a.index);
    if (prev === undefined || a.attempt > prev.attempt) last.set(a.index, a);
  }
  return [...last.values()].sort((x, y) => x.index - y.index);
}

// --- shared free-tier ledger ------------------------------------------------

/**
 * One line of the shared Gemini free-tier ledger (JSONL, append-only): every
 * worker drawing on the project quota appends what it sent, per Pacific day.
 * `requests` counts every upstream send, retried 429s included.
 */
export interface LedgerEntry {
  worker: string;
  pacificDay: string;
  atIso: string;
  requests: number;
  tokens: number;
  episode?: string;
  /** The provider refused a request with a daily or unretried 429 on this day. */
  dailyQuotaExhausted?: boolean;
}

export function pacificDay(ms: number): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Los_Angeles',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date(ms));
}

/** The first instant of the next Pacific day after `ms`. */
export function nextPacificDayMs(ms: number): number {
  const today = pacificDay(ms);
  let lo = Math.floor(ms / 1000);
  let hi = lo + 26 * 3600;
  while (hi - lo > 1) {
    const mid = Math.floor((lo + hi) / 2);
    if (pacificDay(mid * 1000) === today) lo = mid;
    else hi = mid;
  }
  return hi * 1000;
}

export function parseLedger(text: string): LedgerEntry[] {
  return text
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line) as LedgerEntry);
}

export function dayRequests(entries: readonly LedgerEntry[], day: string): number {
  return entries.filter((e) => e.pacificDay === day).reduce((sum, e) => sum + e.requests, 0);
}

export function dayExhausted(entries: readonly LedgerEntry[], day: string): boolean {
  return entries.some((e) => e.pacificDay === day && e.dailyQuotaExhausted === true);
}

/** True when one more episode at its per-episode request cap fits under the day's cap. */
export function fitsToday(
  entries: readonly LedgerEntry[],
  day: string,
  dailyCap: number,
  perEpisodeRequests: number,
): boolean {
  return !dayExhausted(entries, day) && dayRequests(entries, day) + perEpisodeRequests <= dailyCap;
}
