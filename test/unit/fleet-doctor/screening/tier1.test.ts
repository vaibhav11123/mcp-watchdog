import { describe, expect, it } from 'vitest';
import { generateSchedule } from '../../../../packages/reliability-bench/src/fleetDoctor/recovery/simulator/schedule';
import {
  toObservation,
  toolServerStamps,
} from '../../../../packages/reliability-bench/src/fleetDoctor/recovery/simulator/run';
import {
  DEFAULT_CALIBRATION,
  applyDedup,
  compactIntegrity,
  compactObservation,
  estimateTokens,
  evaluateChunk,
} from '../../../../packages/reliability-bench/src/fleetDoctor/screening';

const rates = DEFAULT_CALIBRATION.evidence;

function someObservation(seed = 700001) {
  const s = generateSchedule(seed);
  const spec = s.observations.find((o) => o.response_ms !== null)!;
  return toObservation(
    s.episode_id,
    spec,
    toolServerStamps(s.events, spec.connection_id, spec.response_ms!),
  );
}

describe('evidence compression (factor B)', () => {
  it('the safe view verifies against the record and is smaller', () => {
    const o = someObservation();
    const view = compactObservation(o, 'safe');
    expect(compactIntegrity(o, view)).toEqual([]);
    expect(JSON.stringify(view).length).toBeLessThan(JSON.stringify(o).length);
  });

  it('a tampered or lossy view fails verification', () => {
    const o = someObservation();
    const view = compactObservation(o, 'safe');
    expect(compactIntegrity(o, { ...view, f: { ...view.f, tampered: true } })).not.toEqual([]);
    expect(compactIntegrity(o, compactObservation(o, 'lossy'))).not.toEqual([]);
  });

  it('hex runs cost more tokens per character than prose', () => {
    const prose = estimateTokens('x'.repeat(64), rates);
    const hex = estimateTokens('ab'.repeat(32), rates);
    expect(hex).toBeGreaterThan(prose);
  });
});

describe('redundant-call dedup (factor C)', () => {
  it('safe dedup serves calls without stale reuse; the restamp control reuses stale content', () => {
    let saved = 0;
    let restampStale = 0;
    for (let seed = 700000; seed < 700040; seed += 1) {
      const s = generateSchedule(seed);
      const safe = applyDedup(s, 'safe');
      expect(safe.stale).toEqual([]);
      saved += safe.saved;
      restampStale += applyDedup(s, 'restamp').stale.length;
    }
    expect(saved).toBeGreaterThan(0);
    expect(restampStale).toBeGreaterThan(0);
  });
});

describe('tier 1 over FD-13 schedules', () => {
  it('safe engine configurations have no violations and the profile matches the engine run', () => {
    for (const key of [
      { dedup: 'safe', recovery: 'selective', mutant: null },
      { dedup: 'off', recovery: 'broad', mutant: null },
    ] as const) {
      const works = evaluateChunk(key, 700000, 30, rates);
      expect(works).toHaveLength(30);
      for (const w of works) {
        expect(w.violations).toEqual({});
        expect(w.compression.safe).toBe(0);
      }
      expect(works.some((w) => w.compression.lossy > 0)).toBe(true);
    }
  });

  it('selective recovery does less recovery work than broad restart', () => {
    const sel = evaluateChunk(
      { dedup: 'off', recovery: 'selective', mutant: null },
      700000,
      30,
      rates,
    );
    const broad = evaluateChunk(
      { dedup: 'off', recovery: 'broad', mutant: null },
      700000,
      30,
      rates,
    );
    const sum = (ws: typeof sel) => ws.reduce((s, w) => s + w.recovery.revalidations, 0);
    expect(sum(sel)).toBeLessThan(sum(broad));
  });
});
