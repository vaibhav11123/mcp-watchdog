import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadCorpus } from '../../../packages/detection-harness/src/manifest';
import { probeCatalog } from '../../../packages/detection-harness/src/probes/catalog';
import type { CorpusEntry } from '../../../packages/detection-harness/src/types';

const manifestPath = path.join(
  __dirname,
  '../../../packages/detection-harness/corpus/manifest.json',
);
const corpus = loadCorpus(manifestPath);

function catalogEntry(id: string): Extract<CorpusEntry, { probe: 'catalog' }> {
  const entry = corpus.entries.find((e) => e.id === id);
  if (!entry || entry.probe !== 'catalog') throw new Error(`missing catalog entry ${id}`);
  return entry;
}

describe('catalog-consistency probe', () => {
  it('does not flag a stable catalog', async () => {
    const outcome = await probeCatalog(catalogEntry('healthy-stable-catalog'));
    expect(outcome.flagged).toBe(false);
    expect(outcome.detail).toContain('matches truth');
  }, 60_000);

  it('flags the MCP-002 stale overwrite: the client keeps the pre-change catalog', async () => {
    const outcome = await probeCatalog(catalogEntry('seed-mcp-002-stale-overwrite'));
    expect(outcome.flagged).toBe(true);
    expect(outcome.detail).toContain('gamma');
  }, 60_000);

  it('reports an ungradable race as inconclusive instead of a detection', async () => {
    const outcome = await probeCatalog(catalogEntry('seed-mcp-002-stale-overwrite'), {
      repoRoot: path.join(os.tmpdir(), 'no-such-repo-root'),
    });
    expect(outcome.flagged).toBe(false);
    expect(outcome.detail).toContain('inconclusive');
  }, 30_000);
});
