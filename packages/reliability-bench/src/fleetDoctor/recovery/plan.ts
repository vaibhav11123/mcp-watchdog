/**
 * Which observations to re-run (signed protocol `invalidation` steps 4-6).
 *
 * - `selective`: for every current-state finding that is Superseded or
 *   Indeterminate only for reasons a fresh observation can clear, the cited
 *   observations that are themselves not Current. Shared observations are
 *   re-run once. Nothing else.
 * - `broad`: the ablation comparator. It fires on exactly the same signal
 *   (the selective plan is non-empty) and then re-runs every observation
 *   behind every current-state finding, as a restart of the investigation
 *   would. It is the strongest broad restart, not a deliberately slow one:
 *   it skips exploration observations no finding cites.
 *
 * Historical claims are never re-run: they stay Current as history. Claims
 * about a particular agent are not re-run either, because a fresh
 * observation by Watchdog cannot restore that agent's attribution.
 *
 * Pure: no I/O, no `vscode`, no runtime dependency.
 */

import type { EvidenceGraph } from '../evidenceGraph/graph';
import { REVALIDATABLE_REASONS, type GraphFinding, type StateReason } from '../evidenceGraph/types';

export type RecoveryMode = 'selective' | 'broad';

export interface RevalidationRequest {
  readonly observation_id: string;
  readonly reasons: readonly StateReason[];
  /** Findings this re-run serves. */
  readonly findings: readonly string[];
}

function eligible(f: GraphFinding): boolean {
  return f.evaluation_scope === 'current' && f.attribution_scope !== 'agent';
}

function toRequests(
  byObs: Map<string, { reasons: Set<StateReason>; findings: Set<string> }>,
): RevalidationRequest[] {
  return [...byObs.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([observation_id, v]) => ({
      observation_id,
      reasons: [...v.reasons].sort(),
      findings: [...v.findings].sort(),
    }));
}

function note(
  byObs: Map<string, { reasons: Set<StateReason>; findings: Set<string> }>,
  id: string,
  reasons: readonly StateReason[],
  finding: string,
): void {
  const entry = byObs.get(id) ?? { reasons: new Set<StateReason>(), findings: new Set<string>() };
  for (const r of reasons) entry.reasons.add(r);
  entry.findings.add(finding);
  byObs.set(id, entry);
}

export function selectivePlan(graph: EvidenceGraph): RevalidationRequest[] {
  const byObs = new Map<string, { reasons: Set<StateReason>; findings: Set<string> }>();
  for (const f of graph.findings()) {
    if (!eligible(f)) continue;
    const v = graph.findingState(f.finding_id);
    if (!v || v.state === 'Current' || v.state === 'Contradicted') continue;
    if (!v.reasons.every((r) => REVALIDATABLE_REASONS.has(r))) continue;
    for (const id of v.evidence) {
      const ov = graph.observationState(id);
      if (!ov) continue;
      const reasons = ov.reasons.filter((r) => REVALIDATABLE_REASONS.has(r));
      if (reasons.length > 0) note(byObs, id, reasons, f.finding_id);
    }
  }
  return toRequests(byObs);
}

export function broadPlan(graph: EvidenceGraph): RevalidationRequest[] {
  if (selectivePlan(graph).length === 0) return [];
  const byObs = new Map<string, { reasons: Set<StateReason>; findings: Set<string> }>();
  for (const f of graph.findings()) {
    if (!eligible(f)) continue;
    const v = graph.findingState(f.finding_id);
    if (!v) continue;
    for (const id of v.evidence) {
      if (graph.observation(id)) note(byObs, id, [], f.finding_id);
    }
  }
  return toRequests(byObs);
}

export function plan(graph: EvidenceGraph, mode: RecoveryMode): RevalidationRequest[] {
  return mode === 'selective' ? selectivePlan(graph) : broadPlan(graph);
}
