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

import { depKey } from '../evidenceGraph/dimensions';
import type { EvidenceGraph } from '../evidenceGraph/graph';
import { postBarrierKey } from '../evidenceGraph/state';
import { sharesBarrierVerification } from '../evidenceGraph/timeline';
import { REVALIDATABLE_REASONS, type GraphFinding, type StateReason } from '../evidenceGraph/types';
import type { Dimension } from '../vocabulary';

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
  if (sharesBarrierVerification(graph.options.attribution)) deferVerified(graph, byObs);
  return toRequests(byObs);
}

/**
 * Under a sharing `barrier` policy: per connection and dimension without a
 * post-barrier reading yet, re-run one observation that reads the dimension
 * and defer the planned observations whose only reason is that dependency,
 * until the next round shows whether the reading verifies them. The reading
 * comes from a planned observation when one reads the dimension; otherwise
 * the latest stored one is recruited, when it stands in for two or more.
 */
function deferVerified(
  graph: EvidenceGraph,
  byObs: Map<string, { reasons: Set<StateReason>; findings: Set<string> }>,
): void {
  const stale = graph.context.stale_before_ms;
  if (stale === undefined) return;
  const reads = (id: string, d: Dimension): boolean => {
    const obs = graph.observation(id);
    return (
      obs !== undefined &&
      obs.monotonic_time.response_ms !== null &&
      graph.options.reader(obs, d) !== null
    );
  };
  const candidates = new Map<string, string[]>();
  for (const id of [...byObs.keys()].sort()) {
    const entry = byObs.get(id)!;
    if (entry.reasons.size !== 1 || !entry.reasons.has('unverified_since_barrier')) continue;
    const pending =
      graph.observationState(id)?.preconditions.filter((p) => p.barrier_key !== undefined) ?? [];
    if (pending.length === 0) continue;
    if (pending.some((p) => p.barrier_key === null || postBarrierKey(graph, p, stale) !== null)) {
      continue;
    }
    candidates.set(
      id,
      pending.map((p) => depKey(p.connection_id, p.dimension)),
    );
  }
  const demand = new Map<string, number>();
  for (const keys of candidates.values()) {
    for (const k of keys) demand.set(k, (demand.get(k) ?? 0) + 1);
  }
  const verifier = new Map<string, string>();
  for (const k of [...demand.keys()].sort()) {
    const [connection, dimension] = k.split('\u0000') as [string, Dimension];
    const planned = [...byObs.keys()]
      .filter((id) => graph.observation(id)?.connection_id === connection && reads(id, dimension))
      .sort()[0];
    if (planned !== undefined) {
      verifier.set(k, planned);
      continue;
    }
    if ((demand.get(k) ?? 0) < 2) continue;
    const recruit = graph
      .observations()
      .filter((o) => o.connection_id === connection && reads(o.observation_id, dimension))
      .sort(
        (a, b) =>
          b.monotonic_time.request_ms - a.monotonic_time.request_ms ||
          (a.observation_id < b.observation_id ? -1 : 1),
      )[0];
    if (recruit === undefined) continue;
    verifier.set(k, recruit.observation_id);
    note(
      byObs,
      recruit.observation_id,
      ['unverified_since_barrier'],
      `verify:${connection}/${dimension}`,
    );
  }
  const kept = new Set(verifier.values());
  for (const [id, keys] of candidates) {
    if (kept.has(id)) continue;
    if (keys.every((k) => verifier.has(k))) byObs.delete(id);
  }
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
