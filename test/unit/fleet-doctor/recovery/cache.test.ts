import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ContentCache, implementationDigest } from '../../../../scripts/fleet-recovery-cache';

describe('fleet recovery content-addressed cache', () => {
  const dirs: string[] = [];
  const cache = () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-cache-'));
    dirs.push(dir);
    return new ContentCache(dir);
  };
  afterEach(() => {
    for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  });

  it('keys on kind and inputs, and reports a hit as cached', () => {
    const c = cache();
    const inputs = { first_seed: 1, schedules: 2 };
    expect(c.key('chunk', inputs)).not.toBe(c.key('chunk', { ...inputs, schedules: 3 }));
    expect(c.key('chunk', inputs)).not.toBe(c.key('other', inputs));
    let runs = 0;
    const compute = () => ({ value: (runs += 1) });
    expect(c.getOrCompute('chunk', inputs, compute)).toEqual({
      result: { value: 1 },
      cached: false,
    });
    expect(c.getOrCompute('chunk', inputs, compute)).toEqual({
      result: { value: 1 },
      cached: true,
    });
    expect(runs).toBe(1);
    expect(c.get('chunk', inputs)?.implementation).toBe(implementationDigest());
  });

  it('never caches a measurement', () => {
    const c = cache();
    for (const kind of ['timing', 'recovery-latency', 'real-episode', 'memory', 'profile'])
      expect(() => c.put(kind, {}, 1)).toThrow(/never cached/);
  });
});
