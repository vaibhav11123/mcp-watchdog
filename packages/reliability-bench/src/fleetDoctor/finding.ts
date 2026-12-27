/**
 * Fleet Doctor finding and report, schema `fleet-finding/v1` (signed protocol
 * `evidence.finding`).
 *
 * A finding is a structured diagnosis that cites the observations it relies
 * on. Its verifying trace pins each cited observation's digest and the
 * dimension revision it depended on, so a later change can be checked
 * against the trace instead of re-deriving everything (Build Systems a la
 * Carte verifying traces). The final report is the last `submit_finding`
 * with `final: true`.
 *
 * Pure: no I/O, no `vscode`, no runtime dependency.
 */

import {
  CLAIM_KINDS,
  DIMENSIONS,
  EVIDENCE_STATES,
  INTERVENTIONS,
  isOneOf,
  type Arm,
  type ClaimKind,
  type Dimension,
  type EvidenceState,
  type Intervention,
} from './vocabulary';

export const FLEET_FINDING_SCHEMA = 'fleet-finding/v1' as const;
export const FLEET_REPORT_SCHEMA = 'fleet-report/v1' as const;

/** Historical claims stay Current while their observations remain valid as history. */
export type EvaluationScope = 'historical' | 'current';

export interface TraceEntry {
  readonly observation_id: string;
  readonly response_digest: string;
  readonly connection_id: string;
  readonly dimension: Dimension;
  /** `null` when the revision was not observed. */
  readonly revision: number | null;
}

export interface FleetFinding {
  readonly schema: typeof FLEET_FINDING_SCHEMA;
  readonly finding_id: string;
  readonly episode_id: string;
  readonly connection_ids: readonly string[];
  readonly claim_kind: ClaimKind;
  /** Free-text statement of the claim; scoring uses `claim_kind`, ids and grouping only. */
  readonly claim: string;
  /** Findings with the same group share one root cause (S3 partition). */
  readonly root_cause_group: string;
  readonly evaluation_scope: EvaluationScope;
  readonly evidence: readonly string[];
  readonly trace: readonly TraceEntry[];
  readonly state: EvidenceState;
  readonly recommended_intervention: Intervention | null;
}

/** A submitted report: the arm's findings at the declared evaluation point. */
export interface FleetReport {
  readonly schema: typeof FLEET_REPORT_SCHEMA;
  readonly episode_id: string;
  readonly arm: Arm;
  readonly findings: readonly FleetFinding[];
  /** Episode-clock time of the final submit; `null` when none arrived. */
  readonly submitted_ms: number | null;
  /** True when the arm hit its budget before submitting; such a report is not scored (oracle mutant). */
  readonly budget_stopped: boolean;
}

export function validateFleetFinding(value: unknown): readonly string[] {
  const errors: string[] = [];
  if (value === null || typeof value !== 'object') return ['not an object'];
  const f = value as Partial<FleetFinding>;
  if (f.schema !== FLEET_FINDING_SCHEMA) errors.push(`schema must be ${FLEET_FINDING_SCHEMA}`);
  for (const k of ['finding_id', 'episode_id', 'root_cause_group'] as const)
    if (typeof f[k] !== 'string' || f[k] === '') errors.push(`${k} required`);
  if (typeof f.claim !== 'string') errors.push('claim required');
  if (!Array.isArray(f.connection_ids) || f.connection_ids.length === 0)
    errors.push('connection_ids required');
  if (!isOneOf(CLAIM_KINDS, f.claim_kind)) errors.push('claim_kind invalid');
  if (f.evaluation_scope !== 'historical' && f.evaluation_scope !== 'current')
    errors.push('evaluation_scope invalid');
  if (!isOneOf(EVIDENCE_STATES, f.state)) errors.push('state invalid');
  if (!Array.isArray(f.evidence)) errors.push('evidence required');
  if (!Array.isArray(f.trace)) errors.push('trace required');
  const cited = new Set(f.evidence ?? []);
  for (const t of f.trace ?? []) {
    if (!cited.has(t.observation_id))
      errors.push(`trace cites ${t.observation_id}, which is not in evidence`);
    if (!isOneOf(DIMENSIONS, t.dimension)) errors.push('trace dimension invalid');
  }
  if (f.recommended_intervention !== null && !isOneOf(INTERVENTIONS, f.recommended_intervention))
    errors.push('recommended_intervention invalid');
  return errors;
}
