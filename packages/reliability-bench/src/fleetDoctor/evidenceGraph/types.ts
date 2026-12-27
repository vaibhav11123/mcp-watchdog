/**
 * Evidence dependency graph types (FD-11; signed protocol `evidence` and
 * `invalidation`). Observations are leaves, findings are derived nodes, the
 * submitted report is the root (Skyframe). These types extend the shared
 * `fleet-evidence/v1` and `fleet-finding/v1` schemas; they do not redefine them.
 *
 * Pure: no I/O, no `vscode`, no runtime dependency.
 */

import type { FleetObservation } from '../evidence';
import type { EvaluationScope, FleetFinding, TraceEntry } from '../finding';
import type { Dimension, EvidenceState } from '../vocabulary';

/**
 * How Watchdog learns that a dimension changed.
 * - `lifecycle`: Watchdog's own process records (spawn, exit). A new instance
 *   renegotiates the handshake, so `handshake` rides on this channel too.
 * - `notification`: an MCP `list_changed` notification the peer declared it
 *   sends. A notification is a hint that something changed, not a revision.
 * - `none`: nothing announces a change. Dependencies on such a dimension carry
 *   a max staleness (protocol edge case "missing notifications").
 */
export type ChannelClass = 'lifecycle' | 'notification' | 'none';

export const DEFAULT_CHANNELS: Readonly<Record<Dimension, ChannelClass>> = {
  process: 'lifecycle',
  handshake: 'lifecycle',
  catalog: 'none',
  boundary: 'none',
};

/**
 * Attribution policies under evaluation in the simulator (development
 * evidence for the FD-16 preregistration). Leaving a field out keeps the
 * signed protocol's rule.
 *
 * - `undeclared: 'kind_floor'`: an observation without a dependency
 *   declaration depends on its kind floor, not every dimension of its
 *   connection.
 * - `barrier`: how a dependency on a dimension without a change channel is
 *   verified after the staleness barrier. `per_observation` (protocol): only
 *   by re-running that observation. `key_complete`: also by a post-barrier
 *   reading of the dimension's content key equal to the observation's own,
 *   where that key is the observation's whole content about the dimension.
 *   `dimension_key`: also by a post-barrier reading equal to the last
 *   reading at or before the observation, whatever its kind.
 */
export interface AttributionPolicy {
  readonly undeclared?: 'connection' | 'kind_floor';
  readonly barrier?: 'per_observation' | 'key_complete' | 'dimension_key';
}

/**
 * Runtime events Watchdog can observe in production-like mode (OD-21), and
 * nothing else: controller `mutation`, `fault` and `snapshot` records are lab
 * truth and never reach the engine.
 *
 * - `spawn` / `exit`: controller `process` records (`fromProcessRecord`),
 *   `event_id` `events#<seq>`.
 * - `notification`, `gap`, `channels`: the wire tap, `event_id`
 *   `wire/<connection_id>#g<generation>:<seq>`.
 *
 * `event_id` is the record's identity: a redelivered record is a no-op.
 * `at_ms` is on the episode clock, the `t_ms` of the run history and the
 * clock of `fleet-evidence/v1` `monotonic_time`. Events may arrive after
 * observations that overlap them (a late drain); results do not depend on
 * arrival order.
 */
export type RuntimeEvent =
  | {
      readonly kind: 'notification';
      readonly event_id: string;
      readonly connection_id: string;
      readonly dimension: Dimension;
      readonly at_ms: number;
    }
  | {
      readonly kind: 'spawn' | 'exit';
      readonly event_id: string;
      readonly connection_id: string;
      readonly at_ms: number;
      /** Opaque (`<connection_id>#g<generation>`); compared only for equality. */
      readonly server_instance_id: string;
    }
  | {
      /**
       * A discontinuity in the recorder's sequence numbers between `after_ms`
       * and `at_ms`: frames, notifications included, may have been lost.
       */
      readonly kind: 'gap';
      readonly event_id: string;
      readonly connection_id: string;
      readonly after_ms: number;
      readonly at_ms: number;
    }
  | {
      /** Change channels the connection declared, e.g. from negotiated capabilities. */
      readonly kind: 'channels';
      readonly event_id: string;
      readonly connection_id: string;
      readonly at_ms: number;
      readonly channels: Readonly<Partial<Record<Dimension, ChannelClass>>>;
    };

/** The controller's `fleet-controller-event/v1` `process` record, as far as the engine reads it. */
export interface ProcessRecord {
  readonly seq: number;
  readonly t_ms: number;
  readonly connection_id: string;
  readonly server_instance_id: string;
  readonly event: 'spawned' | 'spawn_failed' | 'exited';
}

/** A failed spawn leaves no new instance: for the engine it ends the old one, like an exit. */
export function fromProcessRecord(r: ProcessRecord): RuntimeEvent {
  return {
    kind: r.event === 'spawned' ? 'spawn' : 'exit',
    event_id: `events#${r.seq}`,
    connection_id: r.connection_id,
    at_ms: r.t_ms,
    server_instance_id: r.server_instance_id,
  };
}

/** A finding as the graph tracks it: the shared schema plus the claim's attribution scope. */
export interface GraphFinding extends FleetFinding {
  /**
   * `agent`: the claim is about what a particular agent saw or did, so every
   * cited observation needs a known agent. Defaults to `connection`.
   */
  readonly attribution_scope?: 'connection' | 'agent';
}

/** Why an observation or finding is not Current. */
export const STATE_REASONS = [
  'missing_observation',
  'trace_digest_mismatch',
  'unknown_attribution',
  'claim_dimension_uncited',
  'insufficient_evidence',
  'superseded',
  'transition',
  'unverified_since_barrier',
  'conflicting_revision',
  'unobserved_revision',
  'rederivation_required',
  'contradicted',
] as const;
export type StateReason = (typeof STATE_REASONS)[number];

/** Reasons a fresh observation of the same query can clear. */
export const REVALIDATABLE_REASONS: ReadonlySet<StateReason> = new Set<StateReason>([
  'superseded',
  'transition',
  'unverified_since_barrier',
  'conflicting_revision',
  'unobserved_revision',
  'insufficient_evidence',
]);

/** Observations are records: they are Current, Superseded or Indeterminate, never false. */
export type ObservationState = Exclude<EvidenceState, 'Contradicted'>;

export interface AttributedPrecondition {
  readonly connection_id: string;
  readonly dimension: Dimension;
  /** Revision the graph attributes the observation to; `null` inside a transition. */
  readonly revision: number | null;
  readonly latest: number;
  readonly origin: 'declared' | 'undeclared' | 'floor';
  /**
   * Set only under a sharing `barrier` policy: the content key a post-barrier
   * reading must show to verify this unverified dependency, or `null` when
   * no reading can.
   */
  readonly barrier_key?: string | null;
}

export interface ObservationView {
  readonly observation_id: string;
  readonly connection_id: string;
  readonly state: ObservationState;
  readonly reasons: readonly StateReason[];
  readonly preconditions: readonly AttributedPrecondition[];
  /** The observation this one revalidated, if any. */
  readonly revalidates: string | null;
}

export type Verdict = 'supported' | 'contradicted' | 'insufficient';

export interface FindingView {
  readonly finding_id: string;
  readonly evaluation_scope: EvaluationScope;
  readonly state: EvidenceState;
  readonly reasons: readonly StateReason[];
  /** Evidence after following revalidations; the cited evidence for historical and per-agent claims. */
  readonly evidence: readonly string[];
  readonly original_evidence: readonly string[];
  /** Verifying trace over `evidence`, with the revisions the graph attributes. */
  readonly trace: readonly TraceEntry[];
  readonly verdict: Verdict | null;
  /** Rebound evidence whose digests all equal the originals: re-derived without new investigation. */
  readonly early_cutoff: boolean;
}

/**
 * Re-derives a claim from fresh observations (deterministic verification).
 * Called only when a revalidated observation's digest differs from the one
 * the claim was derived from.
 */
export type ClaimChecker = (
  finding: GraphFinding,
  observations: readonly FleetObservation[],
) => Verdict;

/** With no rule for a claim, changed evidence leaves it for the agent to re-derive. */
export const NO_RULE_CHECKER: ClaimChecker = () => 'insufficient';

export interface EvaluationContext {
  /**
   * Phase barrier B1 time. At the evaluation point, a dependency on a
   * dimension without a change channel whose observation started before it
   * is unverified. Absent: no staleness bound applies.
   */
  readonly stale_before_ms?: number;
}

/**
 * Deliberate engine defects for the FD-13 mutation suite. Each one must be
 * caught by the property checks; none is used outside tests.
 */
export const ENGINE_MUTANTS = [
  'pid_only_identity',
  'no_kind_floor',
  'ignore_claim_dimension',
  'ignore_transition',
  'no_staleness',
  'ignore_gap',
  'fingerprint_cutoff',
  'skip_dirty_findings',
] as const;
export type EngineMutant = (typeof ENGINE_MUTANTS)[number];

/** A state transition of a finding, for D5/D6 invalidation notices and the console. */
export interface InvalidationNotice {
  readonly seq: number;
  readonly finding_id: string;
  readonly from: EvidenceState | null;
  readonly to: EvidenceState;
  readonly reasons: readonly StateReason[];
  /** The event or observation whose arrival caused the transition. */
  readonly cause: string;
}
