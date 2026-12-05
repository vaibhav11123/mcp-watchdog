import { describe, expect, it } from 'vitest';
import { findBackwardCompatWitness } from '../../packages/probe-core/src/schema/witness';

describe('schema witnesses', () => {
  it('proves incompatible when numeric range shrinks', () => {
    const report = findBackwardCompatWitness(
      { type: 'number', minimum: 1000, maximum: 9000 },
      { type: 'number', minimum: 2000, maximum: 8000 },
    );
    expect(report.verdict).toBe('proven_incompatible');
    expect(report.witnesses.some((w) => w.oldAccepts && !w.newAccepts)).toBe(true);
  });

  it('does not treat missing witness as proven compatible', () => {
    const report = findBackwardCompatWitness({ type: 'string' }, { type: 'string' });
    expect(report.verdict).toBe('unknown');
    expect(report.note).toMatch(/not proof of compatibility/i);
  });

  it('honors const when proving incompatibility', () => {
    const report = findBackwardCompatWitness({ const: 5 }, { type: 'number', minimum: 10 });
    expect(report.verdict).toBe('proven_incompatible');
    expect(report.witnesses[0]?.value).toBe(5);
  });

  it('returns unknown for unsupported keywords instead of inventing proofs', () => {
    const report = findBackwardCompatWitness(
      { type: 'string', pattern: '^a' },
      { type: 'string', pattern: '^b' },
    );
    expect(report.verdict).toBe('unknown');
    expect(report.note).toMatch(/Unsupported keyword/i);
  });
});
