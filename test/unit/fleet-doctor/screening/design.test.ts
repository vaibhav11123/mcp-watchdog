import { describe, expect, it } from 'vitest';
import {
  FACTORS,
  aliasClasses,
  contrasts,
  designCandidates,
  levelsKey,
  negativeControls,
  resolution,
  screeningDesign,
  wordLevel,
  word,
} from '../../../../packages/reliability-bench/src/fleetDoctor/screening';

describe('signed 2^(6-2) screening design', () => {
  const runs = screeningDesign();

  it('has 16 distinct runs with E = ABC and F = BCD', () => {
    expect(runs).toHaveLength(16);
    expect(new Set(runs.map((r) => levelsKey(r.levels))).size).toBe(16);
    for (const r of runs) {
      const { A, B, C, D, E, F } = r.levels;
      expect(E).toBe(A * B * C);
      expect(F).toBe(B * C * D);
    }
    expect(levelsKey(runs[0].levels)).toBe('abcdef');
    expect(levelsKey(runs[15].levels)).toBe('ABCDEF');
  });

  it('is resolution IV with 15 alias classes of four words', () => {
    expect(resolution()).toBe(4);
    const classes = aliasClasses();
    expect(classes).toHaveLength(15);
    for (const c of classes) expect(c.words).toHaveLength(4);
    expect(classes.filter((c) => c.order === 1).map((c) => c.label)).toEqual([...FACTORS]);
    const chains = classes.filter((c) => c.order === 2).map((c) => c.words.slice(0, 2).join('='));
    expect(chains).toContain('DE=AF');
    expect(chains).toHaveLength(7);
  });

  it('every contrast column is balanced and orthogonal to every other', () => {
    const classes = aliasClasses();
    for (const a of classes) {
      const col = runs.map((r) => wordLevel(r.levels, a.mask));
      expect(col.reduce((s, x) => s + x, 0)).toBe(0);
      for (const b of classes) {
        if (a === b) continue;
        const other = runs.map((r) => wordLevel(r.levels, b.mask));
        expect(col.reduce((s, x, i) => s + x * other[i], 0)).toBe(0);
      }
    }
  });

  it('recovers a planted main effect and a planted interaction chain', () => {
    const y = runs.map((r) => 3 + 0.5 * r.levels.B + 0.25 * wordLevel(r.levels, word('DE')));
    const c = contrasts(runs, y);
    expect(c.find((x) => x.label === 'B')!.effect).toBeCloseTo(1);
    expect(c.find((x) => x.label === 'DE')!.effect).toBeCloseTo(0.5);
    expect(c.find((x) => x.label === 'A')!.effect).toBeCloseTo(0);
  });

  it('maps factors to candidates and adds three unsafe controls', () => {
    const cands = designCandidates();
    expect(cands.map((c) => c.id)).toEqual(runs.map((r) => `R${String(r.run).padStart(2, '0')}`));
    const all = cands[15];
    expect(all).toMatchObject({
      delegation: 'adaptive',
      compression: 'safe',
      dedup: 'safe',
      recovery: 'selective',
      verification: 'deterministic',
      scheduling: 'critical_path',
      width: 4,
    });
    const controls = negativeControls();
    expect(controls.map((c) => c.id)).toEqual([
      'X-restamp-cache',
      'X-lossy-compression',
      'X-fingerprint-cutoff',
    ]);
    for (const c of controls) expect(c.unsafe).toBeTruthy();
  });
});
