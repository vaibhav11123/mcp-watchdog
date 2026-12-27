import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  ContentCache,
  DEFAULT_CALIBRATION,
  RepetitionLedger,
  runPipeline,
} from '../../../../packages/reliability-bench/src/fleetDoctor/screening';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-screening-'));
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

const run = () =>
  runPipeline({
    firstSeed: 700000,
    schedules: 48,
    chunk: 24,
    cache: new ContentCache(dir),
    implementation: 'test',
    calibration: DEFAULT_CALIBRATION,
    ledger: new RepetitionLedger(),
  });

describe('candidate-selection pipeline (small)', () => {
  const first = run();

  it('evaluates the 16 design runs and the controls, and eliminates the unsafe controls', () => {
    const ids = first.results.map((r) => r.config.id);
    for (let i = 1; i <= 16; i += 1) expect(ids).toContain(`R${String(i).padStart(2, '0')}`);
    const elim = new Map(first.eliminations.map((e) => [e.id, e]));
    expect(elim.get('X-restamp-cache')!.eliminated).toBe(true);
    expect(elim.get('X-lossy-compression')!.eliminated).toBe(true);
    for (let i = 1; i <= 16; i += 1) {
      expect(elim.get(`R${String(i).padStart(2, '0')}`)!.eliminated).toBe(false);
    }
  });

  it('returns 3-4 ranked finalists with evidence, a profile and a queue', () => {
    expect(first.finalists.length).toBeGreaterThanOrEqual(3);
    expect(first.finalists.length).toBeLessThanOrEqual(4);
    for (const f of first.finalists) expect(f.config.unsafe).toBeUndefined();
    expect(first.effects).toHaveLength(4);
    expect(first.report.bottleneck.share).toBeGreaterThan(0);
    expect(first.queue.some((q) => q.status === 'blocked' && q.tier === 4)).toBe(true);
    expect(first.queue.every((q) => q.status !== 'done' || q.cost.live_requests === 0)).toBe(true);
  });

  it('a rerun is served from the cache and adds no repetitions', () => {
    const second = run();
    expect(second.compute.cache_misses).toBe(0);
    expect(second.compute.repetitions).toBe(0);
    expect(second.finalists.map((f) => f.id)).toEqual(first.finalists.map((f) => f.id));
  });
});
