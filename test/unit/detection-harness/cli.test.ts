import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { evaluateGate, parseArgs, UsageError } from '../../../packages/detection-harness/src/cli';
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

describe('detection harness CLI arguments', () => {
  it('defaults to the shipped corpus, text output, and a zero-tolerance gate', () => {
    const opts = parseArgs([]);
    // Windows uses backslashes: compare path segments, not a POSIX suffix.
    expect(path.basename(opts.manifestPath)).toBe('manifest.json');
    expect(path.basename(path.dirname(opts.manifestPath))).toBe('corpus');
    expect(opts.json).toBe(false);
    expect(opts.maxFpRate).toBe(0);
    expect(opts.minDetection).toBe(0);
  });

  it('parses --json, --only and thresholds', () => {
    const opts = parseArgs([
      '--json',
      '--only',
      'healthy-echo, faulty-spawn-exit',
      '--min-detection',
      '0.9',
      '--max-fp-rate',
      '0.1',
    ]);
    expect(opts.json).toBe(true);
    expect(opts.only).toEqual(['healthy-echo', 'faulty-spawn-exit']);
    expect(opts.minDetection).toBe(0.9);
    expect(opts.maxFpRate).toBe(0.1);
  });

  it('rejects unknown arguments and out-of-range thresholds', () => {
    expect(() => parseArgs(['--vibes'])).toThrow(UsageError);
    expect(() => parseArgs(['--min-detection', '2'])).toThrow(/between 0 and 1/);
    expect(() => parseArgs(['--max-fp-rate', 'nope'])).toThrow(/between 0 and 1/);
  });
});

describe('detection harness gate', () => {
  const opts = parseArgs([]);

  it('passes when nothing healthy is flagged', () => {
    const report = summarize(
      [
        scoreEntry(faulty, { flagged: true, detail: 'flagged' }),
        scoreEntry(healthy, { flagged: false, detail: 'clean' }),
      ],
      { corpusSource: 'inline' },
    );
    expect(evaluateGate(report, opts)).toMatchObject({ passed: true, reasons: [] });
  });

  it('fails on a false positive and names the entry', () => {
    const report = summarize(
      [
        scoreEntry(faulty, { flagged: true, detail: 'flagged' }),
        scoreEntry(healthy, { flagged: true, detail: 'flagged' }),
      ],
      { corpusSource: 'inline' },
    );
    const gate = evaluateGate(report, opts);
    expect(gate.passed).toBe(false);
    expect(gate.reasons.join(' ')).toContain('healthy-a');
  });

  it('fails when detection falls under an explicit floor', () => {
    const report = summarize(
      [
        scoreEntry(faulty, { flagged: true, detail: 'flagged' }),
        scoreEntry(faulty, { flagged: false, detail: 'clean' }),
        scoreEntry(healthy, { flagged: false, detail: 'clean' }),
      ],
      { corpusSource: 'inline' },
    );
    expect(evaluateGate(report, parseArgs(['--min-detection', '0.9'])).passed).toBe(false);
    expect(evaluateGate(report, parseArgs(['--min-detection', '0.5'])).passed).toBe(true);
  });
});
