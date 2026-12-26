/**
 * How the historical Swarm Observatory claims read in the generated narrative
 * (Effective Access Diagnostics step ea-c1, with the ea-s1 minimization scope).
 * The recomputed ledger in claims-recomputed.json keeps its recorded wording and
 * statuses; RESULTS.md and the investigation page state these readings instead,
 * and move the demoted claims and the M024 live-route probes to an appendix.
 */

/** Claims kept only in the appendix: throughput, recovery, and failure spread. */
export const APPENDIX_CLAIMS: readonly string[] = ['SWARM-006', 'SWARM-010', 'SWARM-012'];

/** Work order whose live-route probes are kept only in the appendix. */
export const APPENDIX_WORK_ORDER = 'M024';

export const UNTESTED = 'untested: environment not qualified';

export const APPENDIX_NOTE =
  'Kept as recorded so nothing is dropped. These are not current claims: SWARM-006, SWARM-010, and SWARM-012 have no surviving support after the M023 review, and the M024 probes show one-request route reachability, not live-model behaviour.';

export const MINIMIZATION_SCOPE =
  'Delta debugging cut the 4-step template to 2 steps by removing its two spawn steps. The host executor starts each worker from that worker’s tool calls and does not act on spawn steps, so both schedules run the same writer-then-reader sequence. Discovery drew from 4 fixed templates; it did not search orders or interleavings.';

interface Reading {
  status: string;
  statement: string;
}

const READINGS: Record<string, Reading> = {
  'SWARM-009': {
    status: 'supported, narrowed',
    statement:
      'discovery found a contract violation in one of 4 fixed schedule templates, then confirmed and replayed it.',
  },
  'SWARM-011': {
    status: 'under investigation',
    statement:
      'effective-access discrepancy between separate CLI sessions; documented roots behaviour likely; under investigation.',
  },
  'SWARM-013': {
    status: UNTESTED,
    statement:
      'native delegation was never compared with Acyclic orchestration, because Acyclic did not pass platform certification on this VM.',
  },
};

export interface ClaimReading {
  status: string;
  statement: string;
  narrowed: boolean;
}

export function claimReading(id: string, status: string, statement: string): ClaimReading {
  const reading = READINGS[id];
  return reading === undefined
    ? { status, statement, narrowed: false }
    : { ...reading, narrowed: true };
}

export function isAppendixClaim(id: string): boolean {
  return APPENDIX_CLAIMS.includes(id);
}

export function isAcyclicRun(runId: string): boolean {
  return runId.includes('acyclic');
}

/** The reproduction count, stated as repeats of one schedule rather than as a rate. */
export function reproductionHeadline(reproduced: number, runs: number): string {
  return reproduced === runs
    ? `${reproduced} reproductions (not independent samples)`
    : `${reproduced} reproductions in ${runs} runs (not independent samples)`;
}

export const REPRODUCTION_NOTE =
  'Confirmation, replay, and reruns repeat the same writer-then-reader steps with fresh markers. They are reproductions, not independent samples.';

/**
 * Headline wording ea-c1 removes from the narrative. The recorded statements of
 * every demoted or narrowed claim are checked separately by the callers.
 */
export const DEMOTED_PHRASES: readonly RegExp[] = [
  /\bminimizes\b/i,
  /\bminimized schedule\b/i,
  /\breproduced in \d+ of \d+\b/i,
  /\b\d+ of \d+ runs\b/i,
  /\bcounterproductive\b/i,
  /\bgoodput\b/i,
  /\bsent live model requests\b/i,
  /\blet a sibling worker read a private file\b/i,
  /\bverified finding\b/i,
  /^#+ [^\n]*private filesystem leak/im,
  /<(?:title|h1|h2)\b[^>]*>[^<]*private filesystem leak/i,
];

/** Demoted wording found in `narrative`, given the recorded statements of the demoted and narrowed claims. */
export function demotedWording(narrative: string, recordedStatements: string[]): string[] {
  const found = DEMOTED_PHRASES.filter((pattern) => pattern.test(narrative)).map(String);
  for (const statement of recordedStatements) {
    if (narrative.includes(statement.replace(/\.$/, ''))) {
      found.push(statement);
    }
  }
  return found;
}
