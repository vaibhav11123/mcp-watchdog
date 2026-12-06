/**
 * Delta-debugging (ddmin) schedule / event-trace minimizer.
 * Shrinks a failing sequence of protocol/explorer events (or FS barrier steps)
 * while asserting that an independent oracle still reproduces the exact
 * failure fingerprint (`minimize: 'preserved' | 'drifted'`).
 */

import type { MinimizeGate, ReplayGate } from '../gates';

export interface MinimizeOutcome<T> {
  originalLength: number;
  minimizedLength: number;
  reductionRatio: number;
  oracleEvaluations: number;
  failureFingerprint: string;
  originalSequence: T[];
  minimizedSequence: T[];
  minimizeGate: MinimizeGate;
  replayGate: ReplayGate;
}

/**
 * Standard Zeller & Hildebrandt ddmin over discrete steps.
 * `predicate(seq)` returns `{ matches: boolean; fingerprint?: string }`.
 */
export async function ddmin<T>(args: {
  sequence: readonly T[];
  targetFingerprint: string;
  predicate: (candidate: readonly T[]) =>
    | Promise<{ matches: boolean; fingerprint?: string }>
    | {
        matches: boolean;
        fingerprint?: string;
      };
  minLength?: number;
}): Promise<MinimizeOutcome<T>> {
  const original = [...args.sequence];
  const minLen = args.minLength ?? 1;
  let evals = 0;

  const check = async (cand: readonly T[]): Promise<boolean> => {
    if (cand.length < minLen) return false;
    evals += 1;
    const res = await args.predicate(cand);
    if (!res.matches) return false;
    if (res.fingerprint && res.fingerprint !== args.targetFingerprint) return false;
    return true;
  };

  // Verify the unminimized sequence itself triggers before shrinking.
  const baselineOk = await check(original);
  if (!baselineOk) {
    return {
      originalLength: original.length,
      minimizedLength: original.length,
      reductionRatio: 0,
      oracleEvaluations: evals,
      failureFingerprint: args.targetFingerprint,
      originalSequence: original,
      minimizedSequence: original,
      minimizeGate: 'drifted',
      replayGate: 'flaky',
    };
  }

  let current = [...original];
  let n = 2;

  while (current.length >= 2 && current.length >= minLen) {
    const chunkSize = Math.ceil(current.length / n);
    let reduced = false;

    // 1. Try single chunks first (coarse shrinkage)
    if (n > 2 || current.length > 2) {
      for (let i = 0; i < current.length; i += chunkSize) {
        const subset = current.slice(i, i + chunkSize);
        if (subset.length < current.length && (await check(subset))) {
          current = subset;
          n = 2;
          reduced = true;
          break;
        }
      }
      if (reduced) continue;
    }

    // 2. Try complements (removing one chunk at a time)
    for (let i = 0; i < current.length; i += chunkSize) {
      const complement = [...current.slice(0, i), ...current.slice(i + chunkSize)];
      if (complement.length < current.length && (await check(complement))) {
        current = complement;
        n = Math.max(2, n - 1);
        reduced = true;
        break;
      }
    }
    if (reduced) continue;

    if (n >= current.length) break;
    n = Math.min(current.length, n * 2);
  }

  // Final verification replay on the minimized sequence.
  const finalOk = await check(current);
  const ratio =
    original.length > 0
      ? Number(((original.length - current.length) / original.length).toFixed(4))
      : 0;

  return {
    originalLength: original.length,
    minimizedLength: current.length,
    reductionRatio: ratio,
    oracleEvaluations: evals,
    failureFingerprint: args.targetFingerprint,
    originalSequence: original,
    minimizedSequence: current,
    minimizeGate: finalOk ? 'preserved' : 'drifted',
    replayGate: finalOk ? 'replayed' : 'flaky',
  };
}
