/**
 * Orchestration: probe every entry in a corpus and score it.
 *
 * Entries run one at a time. Each catalog entry drives its own barrier directory
 * and its own server processes, so a serial run is the reproducible one.
 */

import { probeAvailability } from './probes/availability';
import { probeCatalog } from './probes/catalog';
import { scoreEntry, summarize } from './score';
import type { CorpusEntry, EntryResult, HarnessReport, LoadedCorpus, ProbeOutcome } from './types';

export interface RunOptions {
  /** Only probe these ids. Unknown ids are ignored here and reported by the CLI. */
  only?: string[];
  /** Called after each entry so a CLI can stream progress. */
  onResult?: (result: EntryResult) => void;
  /** Overrides the repo root used to locate the barrier fixture (tests). */
  repoRoot?: string;
  /** Overrides the corpus path printed in the report. */
  corpusSource?: string;
  now?: () => Date;
}

export async function probeEntry(entry: CorpusEntry, opts: RunOptions = {}): Promise<ProbeOutcome> {
  if (entry.probe === 'availability') return probeAvailability(entry);
  return probeCatalog(entry, { repoRoot: opts.repoRoot, timeoutMs: entry.timeoutMs });
}

export async function runCorpus(
  corpus: LoadedCorpus,
  opts: RunOptions = {},
): Promise<HarnessReport> {
  const wanted = opts.only && opts.only.length > 0 ? new Set(opts.only) : null;
  const entries = wanted ? corpus.entries.filter((e) => wanted.has(e.id)) : corpus.entries;
  const results: EntryResult[] = [];

  for (const entry of entries) {
    const outcome = await probeEntry(entry, opts);
    const result = scoreEntry(entry, outcome);
    results.push(result);
    opts.onResult?.(result);
  }

  return summarize(results, {
    corpusSource: opts.corpusSource ?? corpus.source,
    generatedAt: (opts.now?.() ?? new Date()).toISOString(),
  });
}
