/**
 * Detection harness: run the extension's own probes over a labelled corpus and
 * report a detection rate and a false-positive rate with the counts behind them.
 *
 * The corpus is data (`corpus/manifest.json`); this module owns its shape only.
 */

export type EntryLabel = 'healthy' | 'faulty';

export type ProbeKind = 'availability' | 'catalog';

/** Ground truth for a faulty entry. Labels the fixture, not the watchdog's answer. */
export type FailureClass =
  | 'spawn.enoent'
  | 'spawn.closed'
  | 'transport.timeout'
  | 'transport.http'
  | 'auth.missing'
  | 'auth.rejected'
  | 'auth.expired'
  | 'auth.oauth_needed'
  | 'discovery.failed'
  | 'protocol.incompatible'
  | 'catalog.stale_overwrite'
  | 'catalog.aborted_refresh';

export type CatalogScenario = 'stable' | 'stale_overwrite' | 'aborted_refresh';

export interface StdioServerSpec {
  type: 'stdio';
  command: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
}

export interface HttpServerSpec {
  type: 'http' | 'sse';
  url: string;
  headers?: Record<string, string>;
}

export type ServerSpec = StdioServerSpec | HttpServerSpec;

interface EntryBase {
  id: string;
  note?: string;
  /** Per-entry wall clock for one probe. Defaults to the harness default. */
  timeoutMs?: number;
}

export type CorpusEntry =
  | (EntryBase & { label: 'healthy'; probe: 'availability'; server: ServerSpec })
  | (EntryBase & { label: 'healthy'; probe: 'catalog'; catalog: CatalogScenario })
  | (EntryBase & {
      label: 'faulty';
      probe: 'availability';
      class: FailureClass;
      server: ServerSpec;
    })
  | (EntryBase & {
      label: 'faulty';
      probe: 'catalog';
      class: FailureClass;
      catalog: CatalogScenario;
    });

export interface LoadedCorpus {
  version: number;
  entries: CorpusEntry[];
  source: string;
}

/** One probe's answer about one entry. `flagged` is the only thing scoring reads. */
export interface ProbeOutcome {
  flagged: boolean;
  /** One-line human explanation, safe to print (never contains env values). */
  detail: string;
  /** Watchdog's own cause classification, when the probe produced one. */
  causeId?: string;
  /** Structured evidence for the JSON report. */
  evidence?: Record<string, unknown>;
}

export type Verdict = 'true_positive' | 'false_positive' | 'true_negative' | 'false_negative';

export interface EntryResult {
  entry: CorpusEntry;
  outcome: ProbeOutcome;
  flagged: boolean;
  verdict: Verdict;
  /** For a flagged faulty entry: does the watchdog's causeId match the label? */
  classMatched?: boolean;
}

export interface HarnessCounts {
  entries: number;
  healthy: number;
  faulty: number;
  truePositives: number;
  falsePositives: number;
  trueNegatives: number;
  falseNegatives: number;
  classMatched: number;
  classChecked: number;
}

export interface HarnessReport {
  generatedAt: string;
  corpusSource: string;
  counts: HarnessCounts;
  /** flagged faulty / faulty. */
  detectionRate: number;
  /** flagged healthy / healthy. */
  falsePositiveRate: number;
  results: EntryResult[];
}
