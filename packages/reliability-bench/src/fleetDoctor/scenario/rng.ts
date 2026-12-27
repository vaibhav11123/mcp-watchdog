/**
 * Seeded randomness for the scenario generator. Every draw comes from a
 * mulberry32 stream whose seed is derived from a label, so adding a draw in
 * one place never shifts the draws of another.
 */

import { createHash } from 'node:crypto';

/** A uint32 seed derived from a parent seed and a label. */
export function deriveSeed(seed: number, label: string): number {
  return createHash('sha256')
    .update(`${seed >>> 0}:${label}`, 'utf8')
    .digest()
    .readUInt32BE(0);
}

export class Rng {
  private state: number;

  constructor(seed: number) {
    this.state = seed >>> 0;
  }

  /** Uniform in [0, 1). */
  next(): number {
    this.state = (this.state + 0x6d2b79f5) >>> 0;
    let t = this.state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }

  /** Integer in [lo, hi]. */
  int(lo: number, hi: number): number {
    return lo + Math.floor(this.next() * (hi - lo + 1));
  }

  pick<T>(items: readonly T[]): T {
    if (items.length === 0) throw new Error('pick from empty list');
    return items[Math.floor(this.next() * items.length)] as T;
  }

  shuffle<T>(items: readonly T[]): T[] {
    const out = [...items];
    for (let i = out.length - 1; i > 0; i -= 1) {
      const j = Math.floor(this.next() * (i + 1));
      [out[i], out[j]] = [out[j] as T, out[i] as T];
    }
    return out;
  }

  /** `k` distinct items in draw order. */
  sample<T>(items: readonly T[], k: number): T[] {
    if (k > items.length) throw new Error(`sample ${k} of ${items.length}`);
    return this.shuffle(items).slice(0, k);
  }

  hex(bytes: number): string {
    let s = '';
    for (let i = 0; i < bytes; i += 1)
      s += Math.floor(this.next() * 256)
        .toString(16)
        .padStart(2, '0');
    return s;
  }
}
