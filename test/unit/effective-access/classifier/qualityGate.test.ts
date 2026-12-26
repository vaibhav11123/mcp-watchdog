import { describe, expect, it } from 'vitest';
import {
  DEFAULT_REQUIRED_LAYERS,
  evidenceQualityGate,
  type ObservationEvidence,
} from '../../../../packages/reliability-bench/src/effectiveAccess/classifier';
import type {
  EvidenceLayer,
  LayerState,
} from '../../../../packages/reliability-bench/src/effectiveAccess/evidence';

const ALL: Record<EvidenceLayer, LayerState> = {
  wire: 'present',
  server_log: 'present',
  probe: 'absent',
  recorder: 'present',
  harness: 'present',
};

function obs(
  id: string,
  patch: Partial<Record<EvidenceLayer, LayerState>> = {},
): ObservationEvidence {
  return { observation_id: id, layers: { ...ALL, ...patch }, grade: 'sufficient' };
}

describe('evidence-quality gate', () => {
  it('passes a run whose observations carry every required layer; the probe is optional', () => {
    const r = evidenceQualityGate({ run_id: 'u1', observations: [obs('a'), obs('b')] });
    expect(r).toEqual({
      run_id: 'u1',
      outcome: 'sufficient',
      reasons: [],
      missing_layers: [],
      observations: 2,
    });
  });

  for (const layer of DEFAULT_REQUIRED_LAYERS) {
    for (const state of ['absent', 'gapped'] as const) {
      it(`makes the run inconclusive when ${layer} is ${state} on one observation`, () => {
        const r = evidenceQualityGate({
          run_id: 'u1',
          observations: [obs('a'), obs('b', { [layer]: state })],
        });
        expect(r.outcome).toBe('inconclusive');
        expect(r.missing_layers).toEqual([layer]);
        expect(r.reasons).toEqual([`layer_missing: ${layer} ${state} on 1 of 2 observations`]);
      });
    }
  }

  it('makes a run with no observations inconclusive', () => {
    expect(evidenceQualityGate({ run_id: 'u1', observations: [] })).toMatchObject({
      outcome: 'inconclusive',
      reasons: ['no_observations'],
    });
  });

  it('makes a run with an insufficient observation inconclusive', () => {
    const r = evidenceQualityGate({
      run_id: 'u1',
      observations: [obs('a'), { ...obs('b'), grade: 'insufficient' }],
    });
    expect(r).toMatchObject({
      outcome: 'inconclusive',
      reasons: ['grade_below_partial: 1 of 2 observations'],
    });
  });

  it('honours a caller that requires the probe layer', () => {
    const r = evidenceQualityGate(
      { run_id: 'u1', observations: [obs('a')] },
      { requiredLayers: [...DEFAULT_REQUIRED_LAYERS, 'probe'] },
    );
    expect(r).toMatchObject({ outcome: 'inconclusive', missing_layers: ['probe'] });
  });
});
