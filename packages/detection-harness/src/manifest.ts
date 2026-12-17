/**
 * Corpus manifest: load, validate, and resolve a labelled corpus.
 *
 * The manifest is untrusted input (a stranger may edit it), so every field is
 * checked here and a bad entry fails with its id in the message. Relative
 * fixture paths are resolved against the corpus directory; the `node` command is
 * replaced by the running Node binary so a run does not depend on PATH.
 */

import fs from 'node:fs';
import path from 'node:path';
import type {
  CatalogScenario,
  CorpusEntry,
  FailureClass,
  LoadedCorpus,
  ProbeKind,
  ServerSpec,
} from './types';

export const CORPUS_VERSION = 1;

export const PROBE_KINDS: readonly ProbeKind[] = ['availability', 'catalog'];

export const FAILURE_CLASSES: readonly FailureClass[] = [
  'spawn.enoent',
  'spawn.closed',
  'transport.timeout',
  'transport.http',
  'auth.missing',
  'auth.rejected',
  'auth.expired',
  'auth.oauth_needed',
  'discovery.failed',
  'protocol.incompatible',
  'catalog.stale_overwrite',
  'catalog.aborted_refresh',
];

export const CATALOG_SCENARIOS: readonly CatalogScenario[] = [
  'stable',
  'stale_overwrite',
  'aborted_refresh',
];

const ID_PATTERN = /^[a-z0-9][a-z0-9-]*$/;
const SCRIPT_ARG = /\.(?:js|mjs|cjs|ts)$/;

export class CorpusError extends Error {
  constructor(
    message: string,
    readonly entryId?: string,
  ) {
    super(entryId ? `corpus entry "${entryId}": ${message}` : `corpus: ${message}`);
    this.name = 'CorpusError';
  }
}

export interface ResolveOptions {
  /** Directory relative fixture paths are resolved against. */
  corpusDir: string;
  /** Replaces the manifest's `node` command. Defaults to `process.execPath`. */
  nodeCommand?: string;
}

export interface LoadCorpusOptions extends Partial<ResolveOptions> {
  /** Defaults to `corpusDir` when the manifest sits inside the corpus directory. */
  corpusDir?: string;
}

/** Read, parse and validate a manifest file. Throws CorpusError with a usable message. */
export function loadCorpus(manifestPath: string, opts: LoadCorpusOptions = {}): LoadedCorpus {
  const resolvedPath = path.resolve(manifestPath);
  let raw: string;
  try {
    raw = fs.readFileSync(resolvedPath, 'utf8');
  } catch (err) {
    throw new CorpusError(
      `cannot read ${resolvedPath}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new CorpusError(
      `${resolvedPath} is not valid JSON: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  return validateCorpus(parsed, {
    corpusDir: opts.corpusDir ?? path.dirname(resolvedPath),
    nodeCommand: opts.nodeCommand,
    source: resolvedPath,
  });
}

export interface ValidateOptions extends ResolveOptions {
  source?: string;
}

/** Validate a parsed manifest object. Exported so tests can drive bad input directly. */
export function validateCorpus(raw: unknown, opts: ValidateOptions): LoadedCorpus {
  if (!isRecord(raw)) throw new CorpusError('manifest must be a JSON object');
  if (raw.version !== CORPUS_VERSION) {
    throw new CorpusError(`version must be ${CORPUS_VERSION}`);
  }
  if (!Array.isArray(raw.entries) || raw.entries.length === 0) {
    throw new CorpusError('entries must be a non-empty array');
  }

  const seen = new Set<string>();
  const entries = raw.entries.map((entry, index) => validateEntry(entry, index, opts, seen));

  const healthy = entries.filter((e) => e.label === 'healthy').length;
  const faulty = entries.filter((e) => e.label === 'faulty').length;
  if (healthy === 0) {
    throw new CorpusError(
      'corpus needs at least one healthy entry or the false-positive rate has no denominator',
    );
  }
  if (faulty === 0) {
    throw new CorpusError(
      'corpus needs at least one faulty entry or the detection rate has no denominator',
    );
  }

  return { version: CORPUS_VERSION, entries, source: opts.source ?? '<inline>' };
}

function validateEntry(
  raw: unknown,
  index: number,
  opts: ValidateOptions,
  seen: Set<string>,
): CorpusEntry {
  if (!isRecord(raw)) throw new CorpusError(`entries[${index}] must be an object`);
  const id = raw.id;
  if (typeof id !== 'string' || !ID_PATTERN.test(id)) {
    throw new CorpusError(
      `entries[${index}] needs an id matching ${ID_PATTERN.source} (got ${JSON.stringify(id)})`,
    );
  }
  if (seen.has(id)) throw new CorpusError('duplicate id', id);
  seen.add(id);

  const label = raw.label;
  if (label !== 'healthy' && label !== 'faulty') {
    throw new CorpusError(`label must be "healthy" or "faulty" (got ${JSON.stringify(label)})`, id);
  }

  const probe = raw.probe;
  if (typeof probe !== 'string' || !PROBE_KINDS.includes(probe as ProbeKind)) {
    throw new CorpusError(`probe must be one of ${PROBE_KINDS.join('|')}`, id);
  }

  const timeoutMs = raw.timeoutMs;
  if (timeoutMs !== undefined && (typeof timeoutMs !== 'number' || !(timeoutMs > 0))) {
    throw new CorpusError('timeoutMs must be a positive number', id);
  }
  const note = raw.note;
  if (note !== undefined && typeof note !== 'string') {
    throw new CorpusError('note must be a string', id);
  }

  let failureClass: FailureClass | undefined;
  if (label === 'faulty') {
    const cls = raw.class;
    if (typeof cls !== 'string' || !FAILURE_CLASSES.includes(cls as FailureClass)) {
      throw new CorpusError(
        `faulty entry needs class in ${FAILURE_CLASSES.join('|')} (got ${JSON.stringify(cls)})`,
        id,
      );
    }
    failureClass = cls as FailureClass;
  } else if (raw.class !== undefined) {
    throw new CorpusError('healthy entry must not carry class', id);
  }

  const base = { id, note, timeoutMs } as { id: string; note?: string; timeoutMs?: number };

  if (probe === 'availability') {
    const server = validateServer(raw.server, opts, id);
    return failureClass
      ? { ...base, label: 'faulty', probe, class: failureClass, server }
      : { ...base, label: 'healthy', probe, server };
  }

  const scenario = raw.catalog;
  if (typeof scenario !== 'string' || !CATALOG_SCENARIOS.includes(scenario as CatalogScenario)) {
    throw new CorpusError(
      `catalog entry needs catalog in ${CATALOG_SCENARIOS.join('|')} (got ${JSON.stringify(scenario)})`,
      id,
    );
  }
  return failureClass
    ? {
        ...base,
        label: 'faulty',
        probe: 'catalog',
        class: failureClass,
        catalog: scenario as CatalogScenario,
      }
    : { ...base, label: 'healthy', probe: 'catalog', catalog: scenario as CatalogScenario };
}

function validateServer(raw: unknown, opts: ValidateOptions, id: string): ServerSpec {
  if (!isRecord(raw)) throw new CorpusError('availability entry needs a server object', id);
  const type = raw.type;
  if (type === 'stdio') {
    if (typeof raw.command !== 'string' || raw.command.trim() === '') {
      throw new CorpusError('stdio server needs a command', id);
    }
    const args = raw.args;
    if (args !== undefined && (!Array.isArray(args) || args.some((a) => typeof a !== 'string'))) {
      throw new CorpusError('stdio server args must be an array of strings', id);
    }
    const env = raw.env;
    if (env !== undefined) {
      if (!isRecord(env) || Object.values(env).some((v) => typeof v !== 'string')) {
        throw new CorpusError('stdio server env must map strings to strings', id);
      }
    }
    const cwd = raw.cwd;
    if (cwd !== undefined && typeof cwd !== 'string') {
      throw new CorpusError('stdio server cwd must be a string', id);
    }
    return {
      type: 'stdio',
      command: raw.command === 'node' ? (opts.nodeCommand ?? process.execPath) : raw.command,
      args: (args as string[] | undefined)?.map((arg) => resolveFixtureArg(arg, opts.corpusDir)),
      env: env as Record<string, string> | undefined,
      cwd: cwd === undefined ? undefined : path.resolve(opts.corpusDir, cwd),
    };
  }
  if (type === 'http' || type === 'sse') {
    if (typeof raw.url !== 'string' || raw.url.trim() === '') {
      throw new CorpusError(`${type} server needs a url`, id);
    }
    return {
      type,
      url: raw.url,
      headers: isRecord(raw.headers) ? (raw.headers as Record<string, string>) : undefined,
    };
  }
  throw new CorpusError(`server type must be stdio|http|sse (got ${JSON.stringify(type)})`, id);
}

/** Relative script args live next to the manifest; flags and absolute paths pass through. */
function resolveFixtureArg(arg: string, corpusDir: string): string {
  if (path.isAbsolute(arg) || !SCRIPT_ARG.test(arg)) return arg;
  return path.resolve(corpusDir, arg);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
