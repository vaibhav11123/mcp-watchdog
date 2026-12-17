import { describe, expect, it } from 'vitest';
import { countResults, scoreEntry, summarize } from '../../../packages/detection-harness/src/score';
import type { CorpusEntry, ProbeOutcome } from '../../../packages/detection-harness/src/types';

const healthy: CorpusEntry = {
  id: 'healthy-a',
  label: 'healthy',
  probe: 'availability',
  server: { type: 'stdio', command: 'node', args: [] },
};

const faulty: CorpusEntry = {
  id: 'faulty-a',
  label: 'faulty',
  probe: 'availability',
  class: 'spawn.closed',
  server: { type: 'stdio', command: 'node', args: [] },
};

const faultyCatalog: CorpusEntry = {
  id: 'seed-a',
  label: 'faulty',
  probe: 'catalog',
  class: 'catalog.stale_overwrite',
  catalog: 'stale_overwrite',
};

function outcome(flagged: boolean, causeId?: string): ProbeOutcome {
  return { flagged, detail: flagged ? 'flagged' : 'clean', causeId };
}

describe('detection harness scoring', () => {
  it('names each verdict from the label and the flag', () => {
    expect(scoreEntry(faulty, outcome(true, 'spawn.closed')).verdict).toBe('true_positive');
    expect(scoreEntry(faulty, outcome(false)).verdict).toBe('false_negative');
    expect(scoreEntry(healthy, outcome(true)).verdict).toBe('false_positive');
    expect(scoreEntry(healthy, outcome(false)).verdict).toBe('true_negative');
  });

  it('counts a matching causeId as class accuracy and a different one as a miss', () => {
    expect(scoreEntry(faulty, outcome(true, 'spawn.closed')).classMatched).toBe(true);
    expect(scoreEntry(faulty, outcome(true, 'generic')).classMatched).toBe(false);
    expect(scoreEntry(faulty, outcome(true)).classMatched).toBe(false);
  });

  it('never scores an inconclusive probe as a detection', () => {
    const inconclusive: ProbeOutcome = {
      flagged: false,
      detail: 'inconclusive: in-flight tools/list never started',
    };
    const result = scoreEntry(faultyCatalog, inconclusive);
    expect(result.verdict).toBe('false_negative');
    expect(result.flagged).toBe(false);
  });

  it('keeps every count that a rate is built from', () => {
    const results = [
      scoreEntry(faulty, outcome(true, 'spawn.closed')),
      scoreEntry(faulty, outcome(false)),
      scoreEntry(healthy, outcome(false)),
      scoreEntry(healthy, outcome(false)),
      scoreEntry(healthy, outcome(true)),
    ];
    expect(countResults(results)).toEqual({
      entries: 5,
      healthy: 3,
      faulty: 2,
      truePositives: 1,
      falsePositives: 1,
      trueNegatives: 2,
      falseNegatives: 1,
      classMatched: 1,
      classChecked: 1,
    });
  });

  it('divides by the right denominators', () => {
    const report = summarize(
      [
        scoreEntry(faulty, outcome(true, 'spawn.closed')),
        scoreEntry(faulty, outcome(true, 'generic')),
        scoreEntry(healthy, outcome(false)),
        scoreEntry(healthy, outcome(true)),
      ],
      { corpusSource: 'inline', generatedAt: '2026-12-17T00:00:00.000Z' },
    );
    expect(report.detectionRate).toBe(1);
    expect(report.falsePositiveRate).toBe(0.5);
    expect(report.counts.classMatched).toBe(1);
    expect(report.counts.classChecked).toBe(2);
    expect(report.generatedAt).toBe('2026-12-17T00:00:00.000Z');
  });
});
