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
});
