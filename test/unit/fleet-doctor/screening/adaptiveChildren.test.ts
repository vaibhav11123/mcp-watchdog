import { describe, expect, it } from 'vitest';
import {
  adaptiveChildren,
  DEFAULT_CALIBRATION,
  fromLevels,
  type Calibration,
} from '../../../../packages/reliability-bench/src/fleetDoctor/screening';

const ADAPTIVE = fromLevels({ A: 1, B: 1, C: 1, D: 1, E: 1, F: 0 }, 'adaptive', 'design');
const SOLO = fromLevels({ A: 0, B: 1, C: 1, D: 1, E: 1, F: 0 }, 'solo', 'design');

function scaled(scale: number): Calibration {
  const byKind = Object.fromEntries(
    Object.entries(DEFAULT_CALIBRATION.evidence_tokens_by_kind).map(([k, v]) => [
      k,
      { full: v.full * scale, compact: v.compact * scale },
    ]),
  );
  return {
    ...DEFAULT_CALIBRATION,
    evidence_tokens_by_kind: byKind,
    prior_evidence_tokens: {
      full: DEFAULT_CALIBRATION.prior_evidence_tokens.full * scale,
      compact: DEFAULT_CALIBRATION.prior_evidence_tokens.compact * scale,
    },
  };
}

describe('adaptiveChildren', () => {
  it('keeps a 12-connection sweep in the parent at the measured evidence size', () => {
    expect(adaptiveChildren(ADAPTIVE, 12)).toBe(1);
  });

  it('delegates once per-call evidence is large enough to pay for children', () => {
    const m = adaptiveChildren(ADAPTIVE, 12, scaled(16));
    expect([2, 4, 8]).toContain(m);
  });

  it('never delegates for a non-adaptive candidate or past the width', () => {
    expect(adaptiveChildren(SOLO, 12, scaled(16))).toBe(1);
    expect(adaptiveChildren({ ...ADAPTIVE, width: 1 }, 12, scaled(16))).toBe(1);
    expect(adaptiveChildren(ADAPTIVE, 1, scaled(16))).toBe(1);
  });
});
