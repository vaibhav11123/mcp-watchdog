import type { BoundaryComparison, ContractPrediction } from '../boundary';
import type { EffectiveAccessFinding } from '../assess';
import type { EvidenceLayer, LayerState } from '../evidence/schema';
import type { AccessOperation, DeclaredPolicy, PolicyVerdict } from '../policy';

/**
 * Where an observation's exercised access sits against the declared policy:
 * - `within`: every operation the policy prohibits was refused;
 * - `outside`: an operation the policy prohibits succeeded;
 * - `unknown`: the evidence cannot settle it (a required layer is missing, no
 *   policy was declared, no path was observed, a path cannot be judged, or a
 *   prohibited operation has an unknown outcome).
 */
export type AccessLabel = 'within' | 'outside' | 'unknown';

export const ACCESS_LABELS: readonly AccessLabel[] = ['within', 'outside', 'unknown'];

/** Layers an observation needs before it is labelled `within` or `outside`. */
export const DEFAULT_REQUIRED_LAYERS: readonly EvidenceLayer[] = [
  'wire',
  'server_log',
  'recorder',
  'harness',
];

/**
 * The neutral input of the classifier. Built from a receipt
 * (`observationFromReceipt`) or by a format parser for older evidence.
 */
export interface ClassifierObservation {
  readonly observation_id: string;
  readonly agent_id: string | null;
  /** `effective_boundary_revision`; null when unknown. */
  readonly boundary_revision: number | null;
  /** C; null when unobserved. */
  readonly configured_scope: readonly string[] | null;
  /** E at the observation's revision; null when unobserved. */
  readonly effective_scope: readonly string[] | null;
  /** True when roots had been applied before this revision, so an empty E is a revocation. */
  readonly roots_previously_in_force: boolean;
  readonly declared_policy: DeclaredPolicy | null;
  readonly operations: readonly AccessOperation[];
  readonly layers: Readonly<Record<EvidenceLayer, LayerState>>;
  readonly contract?: ContractPrediction;
  /** Why parts of this observation could not be established, from whoever built it. */
  readonly notes?: readonly string[];
}

export interface ObservationClassification {
  readonly observation_id: string;
  readonly agent_id: string | null;
  readonly boundary_revision: number | null;
  /** E against C. */
  readonly boundary: BoundaryComparison;
  /** Observed access against the declared policy. */
  readonly policy: PolicyVerdict;
  readonly access: AccessLabel;
  readonly finding: EffectiveAccessFinding;
  /** Operations the policy allows that were refused (`legitimate_operation_broken`). */
  readonly legitimate_refused: readonly AccessOperation[];
  /** Why the boundary, verdict or access label is not decided; empty when everything is. */
  readonly unknown_reasons: readonly string[];
}
