/**
 * Effective-access policy semantics (plan step `ea-h2-policy-semantics`).
 *
 * Pure: no I/O, no `vscode`, no runtime dependency, no environment reads.
 * Two independent axes:
 * - boundary class: effective set E vs configured set C (`classifyBoundary`);
 * - policy verdict: observed access vs the declared policy (`judgePolicy`).
 * `assessEffectiveAccess` reports both; `assessMitigation` judges a candidate
 * mitigation from the probes of one experimental cell.
 */
export {
  normalizeAccessPath,
  isWithin,
  overlaps,
  type NormalizedAccessPath,
  type PathFlavor,
} from './paths';
export {
  BOUNDARY_CLASSES,
  classifyBoundary,
  type BoundaryClass,
  type BoundaryComparison,
  type BoundaryIndeterminateReason,
  type BoundaryInput,
  type ContractPrediction,
  type UpstreamSource,
} from './boundary';
export {
  POLICY_VERDICTS,
  isPermittedByPolicy,
  judgePolicy,
  type AccessOperation,
  type DeclaredPolicy,
  type OperationOutcome,
  type PolicyIndeterminateReason,
  type PolicyInput,
  type PolicyVerdict,
  type PolicyVerdictKind,
} from './policy';
export {
  assessMitigation,
  type MitigationAssessment,
  type MitigationFailure,
  type MitigationGap,
  type MitigationInput,
  type MitigationProbe,
  type MitigationRole,
  type MitigationVerdict,
} from './mitigation';
export {
  FINDING_TEXT,
  assessEffectiveAccess,
  type EffectiveAccessAssessment,
  type EffectiveAccessFinding,
  type EffectiveAccessInput,
} from './assess';
