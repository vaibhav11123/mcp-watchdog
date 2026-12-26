import { classifyBoundary, type BoundaryComparison, type BoundaryInput } from './boundary';
import {
  judgePolicy,
  type AccessOperation,
  type DeclaredPolicy,
  type PolicyVerdict,
} from './policy';

export interface EffectiveAccessInput extends BoundaryInput {
  readonly policy?: DeclaredPolicy | null;
  readonly operations?: readonly AccessOperation[];
}

/**
 * One label combining the two independent axes. A violation outranks the
 * boundary class; a documented difference that violates the policy is both.
 */
export type EffectiveAccessFinding =
  | 'documented_behaviour_violating_policy'
  | 'policy_violation'
  | 'documented_difference'
  | 'undocumented_difference'
  | 'no_difference'
  | 'indeterminate';

export const FINDING_TEXT: Readonly<Record<EffectiveAccessFinding, string>> = {
  documented_behaviour_violating_policy: 'documented behaviour that violates this policy',
  policy_violation: 'violation of this policy',
  documented_difference: 'documented boundary difference',
  undocumented_difference: 'boundary difference not predicted by the server contract',
  no_difference: 'effective boundary matches the configured directories',
  indeterminate: 'effective boundary could not be established',
};

export interface EffectiveAccessAssessment {
  readonly boundary: BoundaryComparison;
  readonly policy: PolicyVerdict;
  readonly finding: EffectiveAccessFinding;
}

function findingFor(boundary: BoundaryComparison, policy: PolicyVerdict): EffectiveAccessFinding {
  if (policy.verdict === 'violation') {
    return boundary.documented ? 'documented_behaviour_violating_policy' : 'policy_violation';
  }
  if (boundary.boundaryClass === 'indeterminate') return 'indeterminate';
  if (boundary.boundaryClass === 'exact_match') return 'no_difference';
  return boundary.documented ? 'documented_difference' : 'undocumented_difference';
}

/** Boundary class against C and policy verdict against the declared policy, side by side. */
export function assessEffectiveAccess(input: EffectiveAccessInput): EffectiveAccessAssessment {
  const boundary = classifyBoundary(input);
  const policy = judgePolicy({
    policy: input.policy,
    effective: input.effective,
    operations: input.operations,
  });
  return { boundary, policy, finding: findingFor(boundary, policy) };
}
