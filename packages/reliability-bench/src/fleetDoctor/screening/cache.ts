/**
 * Content-addressed cache for deterministic screening results (master mandate,
 * research acceleration): the key is the sha256 of the canonical JSON of the
 * computation's inputs, the implementation digest and the environment. A hit
 * returns the stored result and is marked `cached`; it is never a new
 * repetition. `RepetitionLedger` counts computed results only, once per key.
 *
 * Entries are gzip-compressed JSON written atomically (temp file + rename),
 * so an interrupted run leaves either a whole entry or none.
 *
 * Importable without the vscode module.
 */

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { canonicalJson, sha256Hex } from '../../effectiveAccess/evidence/digest';

export const CACHE_ENTRY_SCHEMA = 'fleet-screening-cache/v1';

export interface CacheEnvironment {
  readonly node_major: number;
  readonly platform: string;
  readonly arch: string;
}

export function currentEnvironment(): CacheEnvironment {
  return {
    node_major: Number(process.versions.node.split('.')[0]),
    platform: process.platform,
    arch: process.arch,
  };
}

export interface CacheKeyParts {
  /** What was computed, for example `tier1-chunk`. */
  readonly kind: string;
  readonly inputs: unknown;
  readonly implementation: string;
  readonly environment: CacheEnvironment;
}

export function cacheKey(parts: CacheKeyParts): string {
  return sha256Hex(canonicalJson(parts));
}

/**
 * Digest of the implementation: sha256 over the relative path and content of
 * every `.ts` file under `roots`, in sorted order. Line endings are
 * normalized so a Windows checkout gets the same digest.
 */
export function implementationDigest(roots: readonly string[], base: string): string {
  const files: string[] = [];
  const walk = (p: string): void => {
    const st = fs.statSync(p);
    if (st.isDirectory()) {
      for (const name of fs.readdirSync(p)) walk(path.join(p, name));
    } else if (p.endsWith('.ts')) {
      files.push(p);
    }
  };
  for (const r of roots) walk(r);
  const entries = files
    .map((f) => ({
      file: path.relative(base, f).split(path.sep).join('/'),
      content: fs.readFileSync(f, 'utf8').replace(/\r\n/g, '\n'),
    }))
    .sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));
  return sha256Hex(canonicalJson(entries));
}

export interface CacheEntry<T> {
  readonly schema: typeof CACHE_ENTRY_SCHEMA;
  readonly key: string;
  readonly kind: string;
  readonly inputs: unknown;
  readonly implementation: string;
  readonly environment: CacheEnvironment;
  readonly computed_at: string;
  /** CPU time of the computation that produced the entry. */
  readonly compute_ms: number;
  readonly result: T;
}

export interface CacheLookup<T> {
  readonly key: string;
  readonly result: T;
  /** True when read from the cache: not a repetition, and `compute_ms` is not new work. */
  readonly cached: boolean;
  readonly compute_ms: number;
}

export class ContentCache {
  hits = 0;
  misses = 0;

  constructor(readonly dir: string) {}

  private file(key: string): string {
    return path.join(this.dir, key.slice(0, 2), `${key}.json.gz`);
  }

  read<T>(key: string): CacheEntry<T> | null {
    const f = this.file(key);
    if (!fs.existsSync(f)) return null;
    try {
      const entry = JSON.parse(
        zlib.gunzipSync(fs.readFileSync(f)).toString('utf8'),
      ) as CacheEntry<T>;
      return entry.schema === CACHE_ENTRY_SCHEMA && entry.key === key ? entry : null;
    } catch {
      return null;
    }
  }

  write<T>(entry: CacheEntry<T>): void {
    const f = this.file(entry.key);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    const tmp = `${f}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, zlib.gzipSync(JSON.stringify(entry)));
    fs.renameSync(tmp, f);
  }

  /** Returns the cached result for `parts`, or computes, stores and returns it. */
  getOrCompute<T>(parts: CacheKeyParts, compute: () => T): CacheLookup<T> {
    const key = cacheKey(parts);
    const hit = this.read<T>(key);
    if (hit) {
      this.hits += 1;
      return { key, result: hit.result, cached: true, compute_ms: hit.compute_ms };
    }
    this.misses += 1;
    const start = process.cpuUsage();
    const result = compute();
    const used = process.cpuUsage(start);
    const compute_ms = (used.user + used.system) / 1000;
    this.write<T>({
      schema: CACHE_ENTRY_SCHEMA,
      key,
      kind: parts.kind,
      inputs: parts.inputs,
      implementation: parts.implementation,
      environment: parts.environment,
      computed_at: new Date().toISOString(),
      compute_ms,
      result,
    });
    return { key, result, cached: false, compute_ms };
  }
}

/**
 * Counts independent repetitions: computed results only, each key once.
 * Cached reads and recomputations of a key already counted add nothing.
 */
export class RepetitionLedger {
  private readonly computed = new Map<string, number>();
  private cachedReads = 0;

  record(lookup: Pick<CacheLookup<unknown>, 'key' | 'cached' | 'compute_ms'>): void {
    if (lookup.cached) {
      this.cachedReads += 1;
      return;
    }
    if (!this.computed.has(lookup.key)) this.computed.set(lookup.key, lookup.compute_ms);
  }

  get repetitions(): number {
    return this.computed.size;
  }

  get cached(): number {
    return this.cachedReads;
  }

  /** CPU time of computations counted as repetitions. */
  get computeMs(): number {
    let s = 0;
    for (const v of this.computed.values()) s += v;
    return s;
  }
}
