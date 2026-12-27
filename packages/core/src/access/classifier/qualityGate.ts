/**
 * Evidence-quality gate (plan step `ea-k1-classifier-split`): a run whose
 * observations miss a required evidence layer is `inconclusive`, with the
 * reason, and supports no claim. The gate never decides the measurement
 * itself; a run that passes is only `sufficient` to be judged.
 */

import type {
  AccessEvidenceReceipt,
  EvidenceGrade,
  EvidenceLayer,
  LayerState,
} from '../evidence/schema';
import { DEFAULT_REQUIRED_LAYERS } from './observation';

export type EvidenceGateOutcome = 'sufficient' | 'inconclusive';

export interface ObservationEvidence {
  readonly observation_id: string;
  readonly layers: Readonly<Record<EvidenceLayer, LayerState>>;
  readonly grade?: EvidenceGrade;
}

export interface RunEvidence {
  readonly run_id: string;
  readonly observations: readonly ObservationEvidence[];
}

export interface EvidenceGateOptions {
  /** Default `DEFAULT_REQUIRED_LAYERS`. */
  readonly requiredLayers?: readonly EvidenceLayer[];
  /** Observations graded below this make the run inconclusive; default `partial`. */
  readonly minimumGrade?: EvidenceGrade;
}

export interface EvidenceGateResult {
  readonly run_id: string;
  readonly outcome: EvidenceGateOutcome;
  /** Empty when sufficient. */
  readonly reasons: readonly string[];
  /** Required layers absent or gapped on at least one observation. */
  readonly missing_layers: readonly EvidenceLayer[];
  readonly observations: number;
}

const GRADE_RANK: Readonly<Record<EvidenceGrade, number>> = {
  insufficient: 0,
  partial: 1,
  sufficient: 2,
};

export function evidenceQualityGate(
  run: RunEvidence,
  options: EvidenceGateOptions = {},
): EvidenceGateResult {
  const required = options.requiredLayers ?? DEFAULT_REQUIRED_LAYERS;
  const minimum = options.minimumGrade ?? 'partial';
  const reasons: string[] = [];
  const missing = new Set<EvidenceLayer>();
  if (run.observations.length === 0) reasons.push('no_observations');
  for (const layer of required) {
    const affected = run.observations.filter((o) => o.layers[layer] !== 'present');
    if (affected.length === 0) continue;
    missing.add(layer);
    const states = [...new Set(affected.map((o) => o.layers[layer]))].sort().join('/');
    reasons.push(
      `layer_missing: ${layer} ${states} on ${affected.length} of ${run.observations.length} observations`,
    );
  }
  const low = run.observations.filter(
    (o) => o.grade !== undefined && GRADE_RANK[o.grade] < GRADE_RANK[minimum],
  );
  if (low.length > 0) {
    reasons.push(
      `grade_below_${minimum}: ${low.length} of ${run.observations.length} observations`,
    );
  }
  return {
    run_id: run.run_id,
    outcome: reasons.length === 0 ? 'sufficient' : 'inconclusive',
    reasons,
    missing_layers: required.filter((l) => missing.has(l)),
    observations: run.observations.length,
  };
}

export function receiptEvidence(receipts: readonly AccessEvidenceReceipt[]): ObservationEvidence[] {
  return receipts.map((r) => ({
    observation_id: r.receipt_id,
    layers: r.evidence_quality.layers,
    grade: r.evidence_quality.grade,
  }));
}

/** Gate one run from its receipts. */
export function gateReceipts(
  runId: string,
  receipts: readonly AccessEvidenceReceipt[],
  options: EvidenceGateOptions = {},
): EvidenceGateResult {
  return evidenceQualityGate({ run_id: runId, observations: receiptEvidence(receipts) }, options);
}
