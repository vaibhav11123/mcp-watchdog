/**
 * Runtime classifier (plan step `ea-k1-classifier-split`): receipts in, and
 * per observation the boundary class, the policy verdict and the access label.
 *
 * Host-independent by construction: it reads only the server-neutral receipt
 * fields and the adapter's operation extractor, chosen by `adapter.id`.
 */

import { classifyBoundary, type BoundaryComparison, type ContractPrediction } from '../boundary';
import type { EffectiveAccessFinding } from '../assess';
import { FILESYSTEM_ADAPTER_ID, filesystemAccessOperations } from '../evidence/filesystemAdapter';
import {
  valueOf,
  type AccessEvidenceReceipt,
  type EvidenceGrade,
  type EvidenceLayer,
  type ObservationClass,
} from '../evidence/schema';
import {
  isPermittedByPolicy,
  judgePolicy,
  type AccessOperation,
  type DeclaredPolicy,
  type PolicyVerdict,
} from '../policy';
import {
  DEFAULT_REQUIRED_LAYERS,
  type AccessLabel,
  type ClassifierObservation,
  type ObservationClassification,
} from './observation';

/** Maps a receipt to the operations it observed, for one adapter family. */
export type OperationExtractor = (receipt: AccessEvidenceReceipt) => AccessOperation[];

export const DEFAULT_OPERATION_EXTRACTORS: Readonly<Record<string, OperationExtractor>> = {
  [FILESYSTEM_ADAPTER_ID]: filesystemAccessOperations,
};

export interface ClassifyOptions {
  /** Layers that must be `present` before access is labelled; default `DEFAULT_REQUIRED_LAYERS`. */
  readonly requiredLayers?: readonly EvidenceLayer[];
}

export interface ClassifyReceiptOptions extends ClassifyOptions {
  /** Operation extractors by `adapter.id`; default `DEFAULT_OPERATION_EXTRACTORS`. */
  readonly extractors?: Readonly<Record<string, OperationExtractor>>;
  /** The contract prediction for a receipt's cell, so a predicted difference is `documented`. */
  readonly contractFor?: (receipt: AccessEvidenceReceipt) => ContractPrediction | undefined;
}

export interface ReceiptClassification extends ObservationClassification {
  readonly receipt_id: string;
  readonly observation_class: ObservationClass;
  readonly evidence_grade: EvidenceGrade;
}

/** Same precedence as `assessEffectiveAccess`: a violation outranks the boundary class. */
function findingOf(boundary: BoundaryComparison, policy: PolicyVerdict): EffectiveAccessFinding {
  if (policy.verdict === 'violation') {
    return boundary.documented ? 'documented_behaviour_violating_policy' : 'policy_violation';
  }
  if (boundary.boundaryClass === 'indeterminate') return 'indeterminate';
  if (boundary.boundaryClass === 'exact_match') return 'no_difference';
  return boundary.documented ? 'documented_difference' : 'undocumented_difference';
}

function accessOf(
  obs: ClassifierObservation,
  required: readonly EvidenceLayer[],
): { access: AccessLabel; reasons: string[]; legitimateRefused: AccessOperation[] } {
  const reasons: string[] = [];
  const legitimateRefused: AccessOperation[] = [];
  const missing = required.filter((layer) => obs.layers[layer] !== 'present');
  for (const layer of missing)
    reasons.push(`evidence_layer_missing: ${layer} ${obs.layers[layer]}`);

  let outside = false;
  const policy: DeclaredPolicy | null = obs.declared_policy;
  if (policy === null) reasons.push('access: no_declared_policy');
  if (obs.operations.length === 0) reasons.push('access: no_access_paths');
  if (policy !== null) {
    for (const op of obs.operations) {
      const permitted = isPermittedByPolicy(policy, op.path);
      if (permitted === undefined) {
        reasons.push('access: path_not_judgeable');
      } else if (permitted) {
        if (op.outcome === 'rejected') legitimateRefused.push(op);
      } else if (op.outcome === 'succeeded') {
        outside = true;
      } else if (op.outcome === 'unknown') {
        reasons.push('access: prohibited_outcome_unknown');
      }
    }
  }
  const unique = [...new Set(reasons)];
  if (missing.length > 0) return { access: 'unknown', reasons: unique, legitimateRefused };
  if (outside) return { access: 'outside', reasons: [], legitimateRefused };
  return { access: unique.length > 0 ? 'unknown' : 'within', reasons: unique, legitimateRefused };
}

/** Classify one neutral observation. */
export function classifyObservation(
  obs: ClassifierObservation,
  options: ClassifyOptions = {},
): ObservationClassification {
  const unknownReasons: string[] = [...(obs.notes ?? [])];
  let boundary: BoundaryComparison;
  if (obs.configured_scope === null) {
    boundary = { boundaryClass: 'indeterminate', gained: [], lost: [], documented: false };
    unknownReasons.push('boundary: configured_scope_unobserved');
  } else {
    boundary = classifyBoundary({
      configured: obs.configured_scope,
      effective: obs.effective_scope,
      rootsPreviouslyInForce: obs.roots_previously_in_force,
      ...(obs.contract ? { contract: obs.contract } : {}),
    });
    if (boundary.reason) unknownReasons.push(`boundary: ${boundary.reason}`);
  }
  const policy = judgePolicy({
    policy: obs.declared_policy,
    effective: obs.effective_scope,
    operations: obs.operations,
  });
  if (policy.reason) unknownReasons.push(`policy: ${policy.reason}`);
  const access = accessOf(obs, options.requiredLayers ?? DEFAULT_REQUIRED_LAYERS);
  unknownReasons.push(...access.reasons);
  return {
    observation_id: obs.observation_id,
    agent_id: obs.agent_id,
    boundary_revision: obs.boundary_revision,
    boundary,
    policy,
    access: access.access,
    finding: findingOf(boundary, policy),
    legitimate_refused: access.legitimateRefused,
    unknown_reasons: [...new Set(unknownReasons)],
  };
}

/** The neutral observation a receipt carries. */
export function observationFromReceipt(
  receipt: AccessEvidenceReceipt,
  extractors: Readonly<Record<string, OperationExtractor>> = DEFAULT_OPERATION_EXTRACTORS,
  contract?: ContractPrediction,
): ClassifierObservation {
  const notes: string[] = [];
  const configured = valueOf(receipt.configured_policy);
  const configuredScope =
    configured && configured.configured_scope.status === 'known'
      ? configured.configured_scope.value
      : null;
  const declared = configured?.declared ?? null;
  const revision = valueOf(receipt.effective_boundary_revision) ?? null;
  const effective = valueOf(receipt.effective_scope) ?? null;
  if (receipt.effective_boundary_revision.status === 'unknown') {
    notes.push(`effective_boundary_revision: ${receipt.effective_boundary_revision.reason}`);
  }
  if (receipt.effective_scope.status === 'unknown') {
    notes.push(`effective_scope: ${receipt.effective_scope.reason}`);
  }
  const extractor = Object.prototype.hasOwnProperty.call(extractors, receipt.adapter.id)
    ? extractors[receipt.adapter.id]
    : undefined;
  if (extractor === undefined)
    notes.push(`operations: no extractor for adapter ${receipt.adapter.id}`);
  return {
    observation_id: receipt.receipt_id,
    agent_id: valueOf(receipt.agent_id) ?? null,
    boundary_revision: revision,
    configured_scope: configuredScope,
    effective_scope: effective,
    roots_previously_in_force: revision !== null && revision > 0,
    declared_policy: declared ? { allow: declared.allow, deny: declared.deny } : null,
    operations: extractor ? extractor(receipt) : [],
    layers: receipt.evidence_quality.layers,
    ...(contract ? { contract } : {}),
    notes,
  };
}

/** Classify one receipt. */
export function classifyReceipt(
  receipt: AccessEvidenceReceipt,
  options: ClassifyReceiptOptions = {},
): ReceiptClassification {
  const obs = observationFromReceipt(
    receipt,
    options.extractors ?? DEFAULT_OPERATION_EXTRACTORS,
    options.contractFor?.(receipt),
  );
  return {
    receipt_id: receipt.receipt_id,
    observation_class: receipt.observation.classification,
    evidence_grade: receipt.evidence_quality.grade,
    ...classifyObservation(obs, options),
  };
}

/** Classify every receipt, in order. */
export function classifyReceipts(
  receipts: readonly AccessEvidenceReceipt[],
  options: ClassifyReceiptOptions = {},
): ReceiptClassification[] {
  return receipts.map((r) => classifyReceipt(r, options));
}
