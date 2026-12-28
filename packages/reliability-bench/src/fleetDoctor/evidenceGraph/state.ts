/**
 * Evidence states (signed protocol `evidence.states`), as pure functions of a
 * graph view. The incremental graph and full recomputation both call these,
 * so FD-G04 compares what each one chose to recompute, not two formulas.
 *
 * - Current: every dependency's attributed revision is the latest observed,
 *   and the evidence is sufficient for the claim.
 * - Superseded: valid for its time; a later observed change on a dependency
 *   means it no longer supports a current-state claim. Never labelled false.
 * - Indeterminate: insufficient evidence (missing frames, unknown
 *   attribution, a revision in transition or unobserved, an unverified
 *   dependency without a change channel).
 * - Contradicted: re-derivation from newer evidence conflicts with the claim.
 *
 * Historical claims stay Current while their own observations remain valid
 * as history; only current-state claims are invalidated by later change.
 * Neither a historical claim nor a claim about what one agent saw is rebound
 * to a revalidation: Watchdog's fresh observation is not that agent's.
 *
 * A current-state claim other than `healthy` must cite an observation about
 * the dimension it is about (the oracle's `current_claims_supported`);
 * otherwise it is Indeterminate, and re-running its evidence cannot help.
 *
 * Pure: no I/O, no `vscode`, no runtime dependency.
 */

import type { FleetObservation } from '../evidence';
import type { TraceEntry } from '../finding';
import type { EvidenceState } from '../vocabulary';
import {
  CLAIM_SUBJECT,
  KEY_COMPLETE,
  graphPreconditions,
  subjectDimensions,
  type DimensionReader,
  type GraphPrecondition,
} from './dimensions';
import {
  generationOf,
  relation,
  sharesBarrierVerification,
  type ConnectionTimeline,
} from './timeline';
import type {
  AttributedPrecondition,
  AttributionPolicy,
  ClaimChecker,
  EngineMutant,
  EvaluationContext,
  FindingView,
  GraphFinding,
  ObservationState,
  ObservationView,
  StateReason,
  Verdict,
} from './types';

export interface GraphOptions {
  readonly reader: DimensionReader;
  readonly checker: ClaimChecker;
  readonly mutant?: EngineMutant;
  readonly attribution?: AttributionPolicy;
}

/** What a state function may read. */
export interface GraphView {
  observation(id: string): FleetObservation | undefined;
  timeline(connectionId: string): ConnectionTimeline | undefined;
  /** The latest revalidation of an observation, following the chain; itself when none. */
  resolve(id: string): string;
  /** The observation an observation revalidated, or null. */
  revalidated(id: string): string | null;
  readonly context: EvaluationContext;
  readonly options: GraphOptions;
}

function uniq(reasons: readonly StateReason[]): StateReason[] {
  return [...new Set(reasons)].sort();
}

type DependencyRef = Pick<GraphPrecondition, 'connection_id' | 'dimension'>;

/**
 * Under a sharing `barrier` policy, the content key a post-barrier reading of
 * `p` must show to verify `obs`'s dependency on it; `null` when none can.
 */
export function barrierKey(
  view: GraphView,
  obs: FleetObservation,
  p: DependencyRef,
): string | null {
  const policy = view.options.attribution?.barrier;
  if (policy === 'key_complete') {
    if (p.connection_id !== obs.connection_id) return null;
    if (!KEY_COMPLETE[obs.kind].includes(p.dimension)) return null;
    if (obs.monotonic_time.response_ms === null) return null;
    return view.options.reader(obs, p.dimension);
  }
  if (policy === 'dimension_key') {
    const readings = view.timeline(p.connection_id)?.readings?.[p.dimension] ?? [];
    let prior: string | null = null;
    for (const r of readings) {
      if (r.at > obs.monotonic_time.request_ms) break;
      prior = r.key;
    }
    return prior;
  }
  return null;
}

/** The latest reading of `p`'s dimension that started at or after `stale`, if any. */
export function postBarrierKey(view: GraphView, p: DependencyRef, stale: number): string | null {
  const readings = view.timeline(p.connection_id)?.readings?.[p.dimension] ?? [];
  const last = readings[readings.length - 1];
  return last !== undefined && last.at >= stale ? last.key : null;
}

export function observationView(view: GraphView, obs: FleetObservation): ObservationView {
  const { mutant, attribution } = view.options;
  const sharing = sharesBarrierVerification(attribution);
  const reasons: StateReason[] = [];
  const preconditions: AttributedPrecondition[] = [];
  if (obs.evidence_quality.grade === 'insufficient' || obs.monotonic_time.response_ms === null) {
    reasons.push('insufficient_evidence');
  }
  const ownTimeline = view.timeline(obs.connection_id);
  const generation = generationOf(obs, ownTimeline, mutant);
  for (const p of graphPreconditions(obs, mutant, attribution)) {
    const tl = view.timeline(p.connection_id);
    const changes = tl?.changes[p.dimension] ?? [];
    let after = 0;
    let overlap = false;
    for (const c of changes) {
      const rel = relation(
        c,
        obs,
        p.connection_id === obs.connection_id ? generation : undefined,
        mutant,
      );
      if (rel === 'after') after += 1;
      else if (rel === 'overlap') overlap = true;
    }
    const revision = overlap ? null : after;
    if (overlap) reasons.push('transition');
    else if (after < changes.length) reasons.push('superseded');
    if (p.stamp === null) reasons.push('unobserved_revision');
    else if (p.stamp !== undefined && revision !== null && p.stamp > revision) {
      reasons.push('conflicting_revision');
    }
    const stale = view.context.stale_before_ms;
    let unverifiedKey: { barrier_key: string | null } | undefined;
    if (
      stale !== undefined &&
      mutant !== 'no_staleness' &&
      (tl?.channels[p.dimension] ?? 'none') === 'none' &&
      obs.monotonic_time.request_ms < stale
    ) {
      const needed = sharing ? barrierKey(view, obs, p) : null;
      if (needed === null || postBarrierKey(view, p, stale) !== needed) {
        reasons.push('unverified_since_barrier');
        if (sharing) unverifiedKey = { barrier_key: needed };
      }
    }
    preconditions.push({
      connection_id: p.connection_id,
      dimension: p.dimension,
      revision,
      latest: changes.length,
      origin: p.origin,
      ...unverifiedKey,
    });
  }
  const unique = uniq(reasons);
  const state: ObservationState =
    unique.length === 0
      ? 'Current'
      : unique.includes('superseded') && !unique.includes('insufficient_evidence')
        ? 'Superseded'
        : 'Indeterminate';
  return {
    observation_id: obs.observation_id,
    connection_id: obs.connection_id,
    state,
    reasons: unique,
    preconditions,
    revalidates: view.revalidated(obs.observation_id),
  };
}

function traceOf(obs: FleetObservation, ov: ObservationView): TraceEntry[] {
  return ov.preconditions.map((p) => ({
    observation_id: obs.observation_id,
    response_digest: obs.response_digest,
    connection_id: p.connection_id,
    dimension: p.dimension,
    revision: p.revision,
  }));
}

/**
 * The state of a finding. `obsView` returns the (possibly cached) view of an
 * observation in the store, so the incremental graph can reuse its cache.
 */
export function findingView(
  view: GraphView,
  finding: GraphFinding,
  obsView: (obs: FleetObservation) => ObservationView,
): FindingView {
  const historical = finding.evaluation_scope === 'historical';
  const perAgent = finding.attribution_scope === 'agent';
  const original = [...finding.evidence];
  const bound = historical || perAgent ? original : original.map((id) => view.resolve(id));
  const base = {
    finding_id: finding.finding_id,
    evaluation_scope: finding.evaluation_scope,
    evidence: bound,
    original_evidence: original,
  };
  const done = (
    state: EvidenceState,
    reasons: StateReason[],
    verdict: Verdict | null,
    trace: TraceEntry[] = [],
    early = false,
  ): FindingView => ({
    ...base,
    state,
    reasons: uniq(reasons),
    trace,
    verdict,
    early_cutoff: early,
  });

  const originals: FleetObservation[] = [];
  const current: FleetObservation[] = [];
  for (let i = 0; i < original.length; i += 1) {
    const o = view.observation(original[i]);
    const b = view.observation(bound[i]);
    if (!o || !b) return done('Indeterminate', ['missing_observation'], null);
    originals.push(o);
    current.push(b);
  }
  for (const t of finding.trace) {
    const o = view.observation(t.observation_id);
    if (!o) return done('Indeterminate', ['missing_observation'], null);
    if (o.response_digest !== t.response_digest) {
      return done('Indeterminate', ['trace_digest_mismatch'], null);
    }
  }

  const pre: StateReason[] = [];
  if (perAgent && current.some((b) => b.agent_id.status !== 'known')) {
    pre.push('unknown_attribution');
  }
  if (
    !historical &&
    finding.claim_kind !== 'healthy' &&
    view.options.mutant !== 'ignore_claim_dimension'
  ) {
    const subject = CLAIM_SUBJECT[finding.claim_kind];
    if (!current.some((b) => subjectDimensions(b.kind).includes(subject))) {
      pre.push('claim_dimension_uncited');
    }
  }
  const views = current.map((b) => obsView(b));
  const trace = current.flatMap((b, i) => traceOf(b, views[i]));
  views.forEach((v) => {
    if (v.reasons.includes('insufficient_evidence')) pre.push('insufficient_evidence');
  });
  if (pre.length > 0) return done('Indeterminate', pre, null, trace);

  if (!historical) {
    const reasons = views.flatMap((v) => v.reasons);
    if (reasons.includes('superseded')) return done('Superseded', reasons, null, trace);
    if (reasons.length > 0) return done('Indeterminate', reasons, null, trace);
  }

  const rebound = bound.some((id, i) => id !== original[i]);
  if (!rebound) return done('Current', [], 'supported', trace);
  const unchanged = current.every((b, i) => b.response_digest === originals[i].response_digest);
  if (unchanged) return done('Current', [], 'supported', trace, true);
  const verdict = view.options.checker(finding, current);
  if (verdict === 'supported') return done('Current', [], verdict, trace);
  if (verdict === 'contradicted') return done('Contradicted', ['contradicted'], verdict, trace);
  return done('Indeterminate', ['rederivation_required'], verdict, trace);
}

/** Text that is equal exactly when two views are equal. */
export function viewKey(v: ObservationView | FindingView): string {
  return JSON.stringify(v);
}
