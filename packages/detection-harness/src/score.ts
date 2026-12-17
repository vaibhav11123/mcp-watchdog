/**
 * Scoring: turn probe outcomes into the counts behind the two rates.
 *
 * A faulty entry that is flagged is a true positive; a healthy entry that is
 * flagged is a false positive. A timeout, a crash or an inconclusive race is
 * never a detection: an inconclusive probe reports `flagged: false` upstream and
 * lands here as a miss, which is the honest direction to fail in.
 */

import type { CorpusEntry, EntryResult, HarnessCounts, HarnessReport, ProbeOutcome } from './types';

export function scoreEntry(entry: CorpusEntry, outcome: ProbeOutcome): EntryResult {
  const flagged = outcome.flagged;
  const faulty = entry.label === 'faulty';

  if (faulty && flagged) {
    return {
      entry,
      outcome,
      flagged,
      verdict: 'true_positive',
      classMatched: outcome.causeId === entry.class,
    };
  }
  if (faulty) return { entry, outcome, flagged, verdict: 'false_negative' };
  if (flagged) return { entry, outcome, flagged, verdict: 'false_positive' };
  return { entry, outcome, flagged, verdict: 'true_negative' };
}

export function summarize(
  results: EntryResult[],
  opts: { corpusSource: string; generatedAt?: string },
): HarnessReport {
  const counts = countResults(results);
  return {
    generatedAt: opts.generatedAt ?? new Date().toISOString(),
    corpusSource: opts.corpusSource,
    counts,
    detectionRate: counts.faulty === 0 ? 0 : counts.truePositives / counts.faulty,
    falsePositiveRate: counts.healthy === 0 ? 0 : counts.falsePositives / counts.healthy,
    results,
  };
}

export function countResults(results: EntryResult[]): HarnessCounts {
  const counts: HarnessCounts = {
    entries: results.length,
    healthy: 0,
    faulty: 0,
    truePositives: 0,
    falsePositives: 0,
    trueNegatives: 0,
    falseNegatives: 0,
    classMatched: 0,
    classChecked: 0,
  };
  for (const result of results) {
    if (result.entry.label === 'healthy') counts.healthy += 1;
    else counts.faulty += 1;
    switch (result.verdict) {
      case 'true_positive':
        counts.truePositives += 1;
        counts.classChecked += 1;
        if (result.classMatched) counts.classMatched += 1;
        break;
      case 'false_positive':
        counts.falsePositives += 1;
        break;
      case 'true_negative':
        counts.trueNegatives += 1;
        break;
      case 'false_negative':
        counts.falseNegatives += 1;
        break;
    }
  }
  return counts;
}
