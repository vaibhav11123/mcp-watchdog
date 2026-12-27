import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ContentCache,
  RepetitionLedger,
  cacheKey,
  currentEnvironment,
  implementationDigest,
} from '../../../../packages/reliability-bench/src/fleetDoctor/screening';

const dirs: string[] = [];
function tmp(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-cache-'));
  dirs.push(d);
  return d;
}
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

const parts = (inputs: unknown, implementation = 'impl-1') => ({
  kind: 'test',
  inputs,
  implementation,
  environment: currentEnvironment(),
});

describe('content-addressed screening cache', () => {
  it('keys on inputs, implementation and environment, independent of key order', () => {
    expect(cacheKey(parts({ a: 1, b: 2 }))).toBe(cacheKey(parts({ b: 2, a: 1 })));
    expect(cacheKey(parts({ a: 1 }))).not.toBe(cacheKey(parts({ a: 2 })));
    expect(cacheKey(parts({ a: 1 }))).not.toBe(cacheKey(parts({ a: 1 }, 'impl-2')));
    const other = { ...parts({ a: 1 }), environment: { ...currentEnvironment(), arch: 'other' } };
    expect(cacheKey(parts({ a: 1 }))).not.toBe(cacheKey(other));
  });

  it('computes once, then serves the stored result marked cached', () => {
    const cache = new ContentCache(tmp());
    let calls = 0;
    const compute = () => {
      calls += 1;
      return { value: 42 };
    };
    const first = cache.getOrCompute(parts({ n: 1 }), compute);
    const second = cache.getOrCompute(parts({ n: 1 }), compute);
    expect(calls).toBe(1);
    expect(first.cached).toBe(false);
    expect(second.cached).toBe(true);
    expect(second.result).toEqual({ value: 42 });
    expect(second.key).toBe(first.key);
    expect([cache.hits, cache.misses]).toEqual([1, 1]);
    const leftovers = fs
      .readdirSync(cache.dir, { recursive: true })
      .map(String)
      .filter((f) => f.endsWith('.tmp'));
    expect(leftovers).toEqual([]);
  });

  it('a fresh cache on the same directory resumes from stored entries', () => {
    const dir = tmp();
    new ContentCache(dir).getOrCompute(parts({ n: 2 }), () => 'stored');
    const resumed = new ContentCache(dir).getOrCompute(parts({ n: 2 }), () => 'recomputed');
    expect(resumed).toMatchObject({ cached: true, result: 'stored' });
  });

  it('ignores a corrupt entry and recomputes', () => {
    const cache = new ContentCache(tmp());
    const key = cacheKey(parts({ n: 3 }));
    const file = path.join(cache.dir, key.slice(0, 2), `${key}.json.gz`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, 'not gzip');
    expect(cache.getOrCompute(parts({ n: 3 }), () => 7)).toMatchObject({
      cached: false,
      result: 7,
    });
  });

  it('cached results never count as repetitions', () => {
    const cache = new ContentCache(tmp());
    const ledger = new RepetitionLedger();
    for (let i = 0; i < 3; i += 1) ledger.record(cache.getOrCompute(parts({ n: 4 }), () => i));
    ledger.record(cache.getOrCompute(parts({ n: 5 }), () => 0));
    expect(ledger.repetitions).toBe(2);
  });

  it('implementation digest ignores line endings and changes with content', () => {
    const base = tmp();
    const a = path.join(base, 'a.ts');
    fs.writeFileSync(a, 'export const x = 1;\nexport const y = 2;\n');
    const d1 = implementationDigest([base], base);
    fs.writeFileSync(a, 'export const x = 1;\r\nexport const y = 2;\r\n');
    expect(implementationDigest([base], base)).toBe(d1);
    fs.writeFileSync(a, 'export const x = 3;\n');
    expect(implementationDigest([base], base)).not.toBe(d1);
  });
});
