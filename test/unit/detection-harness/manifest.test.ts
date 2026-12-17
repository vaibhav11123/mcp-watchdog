import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  CorpusError,
  FAILURE_CLASSES,
  loadCorpus,
  validateCorpus,
} from '../../../packages/detection-harness/src/manifest';
import type { CorpusEntry } from '../../../packages/detection-harness/src/types';

const packageDir = path.join(__dirname, '../../../packages/detection-harness');
const corpusDir = path.join(packageDir, 'corpus');
const manifestPath = path.join(corpusDir, 'manifest.json');

function validate(entries: unknown[]): unknown {
  return validateCorpus({ version: 1, entries }, { corpusDir });
}

function healthyEntry(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'healthy-x',
    label: 'healthy',
    probe: 'availability',
    server: { type: 'stdio', command: 'node', args: ['servers/healthy-echo.js'] },
    ...overrides,
  };
}

function faultyEntry(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'faulty-x',
    label: 'faulty',
    probe: 'availability',
    class: 'spawn.enoent',
    server: { type: 'stdio', command: 'missing-binary', args: [] },
    ...overrides,
  };
}

describe('detection harness corpus manifest', () => {
  it('loads the shipped corpus and resolves fixture paths', () => {
    const corpus = loadCorpus(manifestPath);
    expect(corpus.version).toBe(1);
    const healthy = corpus.entries.filter((e) => e.label === 'healthy');
    const faulty = corpus.entries.filter((e) => e.label === 'faulty');
    // The corpus is meant to grow; these are the invariants that keep a rate meaningful.
    expect(corpus.entries.length).toBeGreaterThanOrEqual(15);
    expect(healthy.length / corpus.entries.length).toBeGreaterThanOrEqual(1 / 3);
    expect(faulty.length).toBeGreaterThan(0);
    for (const cls of new Set(faulty.map((e) => (e.label === 'faulty' ? e.class : '')))) {
      expect(FAILURE_CLASSES).toContain(cls);
    }

    const ids = corpus.entries.map((e) => e.id);
    expect(new Set(ids).size).toBe(ids.length);

    for (const entry of corpus.entries) {
      if (entry.probe !== 'availability' || entry.server.type !== 'stdio') continue;
      for (const arg of entry.server.args ?? []) {
        expect(path.isAbsolute(arg)).toBe(true);
      }
      // `node` is replaced by the running binary so a run never depends on PATH;
      // the one deliberately missing command stays missing.
      expect([process.execPath, 'mcp-watchdog-corpus-missing-binary']).toContain(
        entry.server.command,
      );
    }
  });

  it('keeps the two upstream reproductions as seed entries', () => {
    const corpus = loadCorpus(manifestPath);
    const catalog = corpus.entries.filter(
      (e): e is Extract<CorpusEntry, { probe: 'catalog' }> => e.probe === 'catalog',
    );
    expect(
      catalog
        .filter((e) => e.label === 'faulty')
        .map((e) => e.catalog)
        .sort(),
    ).toEqual(['aborted_refresh', 'stale_overwrite']);
    const seeds = catalog.filter((e) => e.label === 'faulty');
    expect(seeds.every((e) => e.note?.includes('reproductions/MCP-'))).toBe(true);
  });

  it('leaves flags and absolute paths alone', () => {
    const corpus = validate([
      healthyEntry({
        server: {
          type: 'stdio',
          command: 'node',
          args: ['--experimental-json', '/abs/path/server.js'],
        },
      }),
      faultyEntry(),
    ]) as { entries: CorpusEntry[] };
    const first = corpus.entries[0];
    expect(first.probe).toBe('availability');
    if (first.probe !== 'availability' || first.server.type !== 'stdio') throw new Error('shape');
    expect(first.server.args).toEqual(['--experimental-json', '/abs/path/server.js']);
  });

  it('rejects a duplicate id and names it', () => {
    expect(() => validate([healthyEntry(), healthyEntry()])).toThrow(/duplicate id/);
    expect(() => validate([healthyEntry(), healthyEntry()])).toThrow(/healthy-x/);
  });

  it('rejects an unknown label', () => {
    expect(() => validate([healthyEntry({ label: 'flaky' }), faultyEntry()])).toThrow(
      /label must be "healthy" or "faulty"/,
    );
  });

  it('rejects a faulty entry without a class', () => {
    const entry = faultyEntry();
    delete entry.class;
    expect(() => validate([healthyEntry(), entry])).toThrow(/faulty entry needs class/);
  });

  it('rejects a healthy entry that carries a class', () => {
    expect(() => validate([healthyEntry({ class: 'spawn.enoent' }), faultyEntry()])).toThrow(
      /healthy entry must not carry class/,
    );
  });

  it('rejects an unknown class', () => {
    expect(() => validate([healthyEntry(), faultyEntry({ class: 'cosmic.ray' })])).toThrow(
      /faulty entry needs class/,
    );
  });

  it('rejects an unknown probe kind', () => {
    expect(() => validate([healthyEntry({ probe: 'vibes' }), faultyEntry()])).toThrow(
      /probe must be one of/,
    );
  });

  it('rejects an availability entry without a server', () => {
    const entry = healthyEntry();
    delete entry.server;
    expect(() => validate([entry, faultyEntry()])).toThrow(/needs a server object/);
  });

  it('rejects a catalog entry with an unknown scenario', () => {
    expect(() =>
      validate([healthyEntry(), faultyEntry({ probe: 'catalog', catalog: 'race_to_the_bottom' })]),
    ).toThrow(/catalog entry needs catalog/);
  });

  it('rejects an id that is not a slug', () => {
    expect(() => validate([healthyEntry({ id: 'Healthy Echo' }), faultyEntry()])).toThrow(
      /needs an id matching/,
    );
  });

  it('rejects a corpus with no denominator on either side', () => {
    expect(() => validate([healthyEntry()])).toThrow(/at least one faulty entry/);
    expect(() => validate([faultyEntry()])).toThrow(/at least one healthy entry/);
  });

  it('rejects an unknown manifest version', () => {
    expect(() => validateCorpus({ version: 99, entries: [] }, { corpusDir })).toThrow(
      /version must be 1/,
    );
  });

  it('reports a missing manifest as a CorpusError, not a raw fs error', () => {
    expect(() => loadCorpus(path.join(corpusDir, 'nope.json'))).toThrow(CorpusError);
  });
});
