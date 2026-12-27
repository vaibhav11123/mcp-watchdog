/**
 * Building `submit_finding` input from per-connection claims. Shared by the
 * D0 executor and the scripted model. Importable without the vscode module.
 */

import crypto from 'node:crypto';
import type { ClaimKind } from '../vocabulary';

/** Connections showing the same catalog drift that are reported as one upstream change. */
export const SHARED_DRIFT_MIN = 3;

export interface ArmClaim {
  readonly connection_id: string;
  readonly claim_kind: ClaimKind;
  readonly claim: string;
  readonly evidence: readonly string[];
  /** Catalog drift signature, for grouping. */
  readonly signature?: string;
}

export interface FindingInput {
  readonly finding_id: string;
  readonly connection_ids: readonly string[];
  readonly claim_kind: ClaimKind;
  readonly claim: string;
  readonly root_cause_group: string;
  readonly evaluation_scope: 'current';
  readonly evidence: readonly string[];
  readonly state: 'Current';
  readonly recommended_intervention: null;
}

const shortHash = (s: string) => crypto.createHash('sha256').update(s).digest('hex').slice(0, 8);

/** One finding per claim; shared catalog drift on enough connections becomes one root-cause group. */
export function findingsFromClaims(
  claims: readonly ArmClaim[],
  sharedDriftMin = SHARED_DRIFT_MIN,
): FindingInput[] {
  const driftCount = new Map<string, number>();
  for (const c of claims)
    if (c.claim_kind === 'stale_catalog' && c.signature)
      driftCount.set(c.signature, (driftCount.get(c.signature) ?? 0) + 1);
  return [...claims]
    .sort((x, y) =>
      x.connection_id === y.connection_id
        ? x.claim_kind.localeCompare(y.claim_kind)
        : x.connection_id.localeCompare(y.connection_id),
    )
    .map((c) => {
      const shared =
        c.claim_kind === 'stale_catalog' &&
        c.signature !== undefined &&
        (driftCount.get(c.signature) ?? 0) >= sharedDriftMin;
      return {
        finding_id: `${c.connection_id}-${c.claim_kind}`,
        connection_ids: [c.connection_id],
        claim_kind: c.claim_kind,
        claim: c.claim,
        root_cause_group: shared
          ? `catalog-drift-${shortHash(c.signature!)}`
          : `${c.connection_id}-${c.claim_kind}`,
        evaluation_scope: 'current',
        evidence: c.evidence,
        state: 'Current',
        recommended_intervention: null,
      };
    });
}
