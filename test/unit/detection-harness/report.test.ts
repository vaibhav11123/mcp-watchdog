import { describe, expect, it } from 'vitest';
import { formatTextReport } from '../../../packages/detection-harness/src/report';
import { scoreEntry, summarize } from '../../../packages/detection-harness/src/score';
import type { CorpusEntry } from '../../../packages/detection-harness/src/types';

const faulty: CorpusEntry = {
  id: 'faulty-a',
  label: 'faulty',
  probe: 'availability',
  class: 'spawn.closed',
  server: { type: 'stdio', command: 'node', args: [] },
};
const healthy: CorpusEntry = {
  id: 'healthy-a',
  label: 'healthy',
  probe: 'availability',
  server: { type: 'stdio', command: 'node', args: [] },
};

describe('detection harness report', () => {
  it('prints counts beside every rate', () => {
    const report = summarize(
      [
        scoreEntry(faulty, {
          flagged: true,
          detail: 'degraded (spawn.closed)',
          causeId: 'spawn.closed',
        }),
        scoreEntry(healthy, { flagged: false, detail: 'healthy' }),
      ],
      { corpusSource: 'inline' },
    );
    const text = formatTextReport(report);
    expect(text).toContain('detection rate       1/1  100.0%');
    expect(text).toContain('false-positive rate  0/1  0.0%');
    expect(text).toContain('class accuracy       1/1  100.0%');
    expect(text).toContain('missed          none');
    expect(text).toContain('false positives none');
  });

  it('names the entries that were missed or wrongly flagged', () => {
    const report = summarize(
      [
        scoreEntry(faulty, { flagged: false, detail: 'healthy, 1 tool(s)' }),
        scoreEntry(healthy, { flagged: true, detail: 'degraded (generic)' }),
      ],
      { corpusSource: 'inline' },
    );
    const text = formatTextReport(report);
    expect(text).toContain('missed          faulty-a');
    expect(text).toContain('false positives healthy-a');
    expect(text).toContain('MISSED');
    expect(text).toContain('FALSE POSITIVE');
  });

  it('says out loud that one entry is a large slice of a small corpus', () => {
    const report = summarize([scoreEntry(faulty, { flagged: true, detail: 'flagged' })], {
      corpusSource: 'inline',
    });
    expect(formatTextReport(report)).toContain('one entry is 100.0% of a rate at this corpus size');
  });
});
