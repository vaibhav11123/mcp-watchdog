/**
 * Content-addressed cache for deterministic Fleet Doctor ablation artifacts
 * (simulator correctness chunks, manifests). The key is a SHA-256 over the
 * artifact kind, its inputs, a digest of every source file the result
 * depends on, and the environment (Node version, platform, architecture).
 *
 * Measured runtimes are never cached: `put` refuses timing kinds, and a hit
 * is always reported as cached, so a cached result cannot be counted as an
 * independent repetition.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const REPO = path.resolve(__dirname, '..');

/** Sources a deterministic ablation result depends on. */
const IMPLEMENTATION_ROOTS = [
  'packages/reliability-bench/src/fleetDoctor/evidenceGraph',
  'packages/reliability-bench/src/fleetDoctor/recovery',
  'packages/reliability-bench/src/fleetDoctor/diagnosticTools',
  'packages/reliability-bench/src/fleetDoctor/controller',
  'packages/reliability-bench/src/fleetDoctor/evidence.ts',
  'packages/reliability-bench/src/fleetDoctor/finding.ts',
  'packages/reliability-bench/src/fleetDoctor/manifest.ts',
  'packages/reliability-bench/src/fleetDoctor/vocabulary.ts',
  'packages/reliability-bench/src/effectiveAccess/x1/matrix.ts',
  'packages/reliability-bench/src/effectiveAccess/evidence/schema.ts',
  'scripts/fleet-recovery-ablation.ts',
  'scripts/fleet-recovery-real.ts',
  'scripts/fleet-recovery-sweep.ts',
  'scripts/fleet-recovery-cache.ts',
];

function files(p: string): string[] {
  const abs = path.join(REPO, p);
  if (!fs.statSync(abs).isDirectory()) return [p];
  return fs
    .readdirSync(abs)
    .sort()
    .flatMap((f) => files(path.join(p, f)))
    .filter((f) => f.endsWith('.ts'));
}

let implementation: string | null = null;

/** SHA-256 over the path and bytes of every implementation source, in path order. */
export function implementationDigest(): string {
  if (implementation) return implementation;
  const h = crypto.createHash('sha256');
  for (const f of IMPLEMENTATION_ROOTS.flatMap(files).sort()) {
    h.update(f);
    h.update('\0');
    h.update(fs.readFileSync(path.join(REPO, f)));
    h.update('\0');
  }
  implementation = h.digest('hex');
  return implementation;
}

export function environment(): Record<string, string> {
  return { node: process.version, platform: process.platform, arch: process.arch };
}

export interface CacheEntry<T> {
  readonly key: string;
  readonly kind: string;
  readonly inputs: unknown;
  readonly implementation: string;
  readonly environment: Record<string, string>;
  readonly created: string;
  readonly result: T;
}

const NEVER_CACHED = /timing|latency|episode|memory|profile/;

export class ContentCache {
  hits = 0;
  misses = 0;

  constructor(readonly dir: string) {
    fs.mkdirSync(dir, { recursive: true });
  }

  key(kind: string, inputs: unknown): string {
    return crypto
      .createHash('sha256')
      .update(
        JSON.stringify({
          kind,
          inputs,
          implementation: implementationDigest(),
          environment: environment(),
        }),
      )
      .digest('hex');
  }

  private file(key: string): string {
    return path.join(this.dir, key.slice(0, 2), `${key}.json`);
  }

  get<T>(kind: string, inputs: unknown): CacheEntry<T> | null {
    const f = this.file(this.key(kind, inputs));
    if (!fs.existsSync(f)) {
      this.misses += 1;
      return null;
    }
    this.hits += 1;
    return JSON.parse(fs.readFileSync(f, 'utf8')) as CacheEntry<T>;
  }

  put<T>(kind: string, inputs: unknown, result: T): CacheEntry<T> {
    if (NEVER_CACHED.test(kind)) throw new Error(`${kind} is a measurement and is never cached`);
    const key = this.key(kind, inputs);
    const entry: CacheEntry<T> = {
      key,
      kind,
      inputs,
      implementation: implementationDigest(),
      environment: environment(),
      created: new Date().toISOString(),
      result,
    };
    const f = this.file(key);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    const tmp = `${f}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(entry)}\n`);
    fs.renameSync(tmp, f);
    return entry;
  }

  /** The cached result, or compute it, store it and return it; `cached` says which. */
  getOrCompute<T>(kind: string, inputs: unknown, compute: () => T): { result: T; cached: boolean } {
    const hit = this.get<T>(kind, inputs);
    if (hit) return { result: hit.result, cached: true };
    return { result: this.put(kind, inputs, compute()).result, cached: false };
  }
}
