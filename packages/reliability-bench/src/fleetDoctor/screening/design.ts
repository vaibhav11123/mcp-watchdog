/**
 * The signed screening design (protocol `screening`): a 2^(6-2) resolution IV
 * fractional factorial over the six optimization factors, 16 runs, generators
 * E = ABC and F = BCD, defining relation I = ABCE = BCDF = ADEF.
 *
 * Words are bitmasks over the factors (A = 1, B = 2, C = 4, D = 8, E = 16,
 * F = 32). The 63 non-identity words fall into 15 alias classes of four words
 * each; every class is one estimable contrast of the 16-run design.
 *
 * Pure: no I/O, no `vscode`, no runtime dependency.
 */

export const FACTORS = ['A', 'B', 'C', 'D', 'E', 'F'] as const;
export type Factor = (typeof FACTORS)[number];

/** Signed factor names (protocol `screening.factors`). */
export const FACTOR_NAMES: Readonly<Record<Factor, string>> = {
  A: 'adaptive delegation',
  B: 'evidence compression',
  C: 'redundant-call dedup',
  D: 'selective invalidation',
  E: 'deterministic verification',
  F: 'critical-path scheduling',
};

export type Level = -1 | 1;
export type Levels = Readonly<Record<Factor, Level>>;

const BIT: Readonly<Record<Factor, number>> = { A: 1, B: 2, C: 4, D: 8, E: 16, F: 32 };

export function word(factors: string): number {
  let w = 0;
  for (const ch of factors) {
    const bit = BIT[ch as Factor];
    if (bit === undefined) throw new Error(`unknown factor ${ch}`);
    w ^= bit;
  }
  return w;
}

export function wordName(w: number): string {
  if (w === 0) return 'I';
  return FACTORS.filter((f) => (w & BIT[f]) !== 0).join('');
}

function order(w: number): number {
  let n = 0;
  for (let x = w; x !== 0; x &= x - 1) n += 1;
  return n;
}

/** Generators as signed: E = ABC, F = BCD. */
export const GENERATORS: Readonly<Partial<Record<Factor, string>>> = { E: 'ABC', F: 'BCD' };

/** The defining relation words, including I. */
export const DEFINING_RELATION: readonly number[] = (() => {
  const g1 = word('ABCE');
  const g2 = word('BCDF');
  return [0, g1, g2, g1 ^ g2];
})();

export interface DesignRun {
  /** 1-based standard (Yates) order over the base factors A-D. */
  readonly run: number;
  readonly levels: Levels;
}

/** The 16 runs in standard order: A varies fastest; E and F from the generators. */
export function screeningDesign(): DesignRun[] {
  const runs: DesignRun[] = [];
  for (let i = 0; i < 16; i += 1) {
    const lv = (bit: number): Level => ((i >> bit) & 1 ? 1 : -1);
    const A = lv(0);
    const B = lv(1);
    const C = lv(2);
    const D = lv(3);
    const levels: Levels = { A, B, C, D, E: (A * B * C) as Level, F: (B * C * D) as Level };
    runs.push({ run: i + 1, levels });
  }
  return runs;
}

/** The contrast column of a word: the product of its factors' levels. */
export function wordLevel(levels: Levels, w: number): Level {
  let s = 1;
  for (const f of FACTORS) if ((w & BIT[f]) !== 0) s *= levels[f];
  return s as Level;
}

export interface AliasClass {
  /** Every word in the class, lowest order first. */
  readonly words: readonly string[];
  /** The lowest-order word: the class's label. */
  readonly label: string;
  readonly order: number;
  readonly mask: number;
}

export function aliasClasses(): AliasClass[] {
  const seen = new Set<number>(DEFINING_RELATION);
  const classes: AliasClass[] = [];
  for (let w = 1; w < 64; w += 1) {
    if (seen.has(w)) continue;
    const members = DEFINING_RELATION.map((g) => w ^ g).sort(
      (a, b) => order(a) - order(b) || a - b,
    );
    for (const m of members) seen.add(m);
    classes.push({
      words: members.map(wordName),
      label: wordName(members[0]),
      order: order(members[0]),
      mask: members[0],
    });
  }
  return classes.sort((a, b) => a.order - b.order || a.mask - b.mask);
}

/** The resolution: the shortest non-identity word in the defining relation. */
export function resolution(): number {
  return Math.min(...DEFINING_RELATION.filter((w) => w !== 0).map(order));
}

export interface Contrast {
  readonly label: string;
  readonly words: readonly string[];
  readonly order: number;
  /** mean(y | +) - mean(y | -). */
  readonly effect: number;
}

/** Estimates every alias-class contrast from one response per design run. */
export function contrasts(runs: readonly DesignRun[], y: readonly number[]): Contrast[] {
  if (runs.length !== y.length) throw new Error('one response per run');
  return aliasClasses().map((c) => {
    let plus = 0;
    let minus = 0;
    let np = 0;
    let nm = 0;
    runs.forEach((r, i) => {
      if (wordLevel(r.levels, c.mask) === 1) {
        plus += y[i];
        np += 1;
      } else {
        minus += y[i];
        nm += 1;
      }
    });
    return { label: c.label, words: c.words, order: c.order, effect: plus / np - minus / nm };
  });
}

export function levelsKey(levels: Levels): string {
  return FACTORS.map((f) => (levels[f] === 1 ? f : f.toLowerCase())).join('');
}
