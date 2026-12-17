import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadCorpus } from '../../../packages/detection-harness/src/manifest';
import { probeAvailability } from '../../../packages/detection-harness/src/probes/availability';
import type { CorpusEntry } from '../../../packages/detection-harness/src/types';

const manifestPath = path.join(
  __dirname,
  '../../../packages/detection-harness/corpus/manifest.json',
);
const corpus = loadCorpus(manifestPath);

function availabilityEntry(id: string): Extract<CorpusEntry, { probe: 'availability' }> {
  const entry = corpus.entries.find((e) => e.id === id);
  if (!entry || entry.probe !== 'availability') throw new Error(`missing availability entry ${id}`);
  return entry;
}

describe('availability probe', () => {
  it('does not flag a healthy server', async () => {
    const outcome = await probeAvailability(availabilityEntry('healthy-echo'));
    expect(outcome.flagged).toBe(false);
    expect(outcome.detail).toContain('healthy');
    expect(outcome.causeId).toBeUndefined();
  }, 30_000);

  it('flags a server whose configured command does not exist', async () => {
    const outcome = await probeAvailability(availabilityEntry('faulty-spawn-enoent'));
    expect(outcome.flagged).toBe(true);
    expect(outcome.causeId).toBeDefined();
  }, 30_000);
});
