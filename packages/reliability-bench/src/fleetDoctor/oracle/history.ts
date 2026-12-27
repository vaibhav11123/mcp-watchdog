/**
 * The recorded history the Fleet Doctor oracle scores (oracle-spec
 * `independence.inputs`), and the verdict it writes. Importable without the
 * vscode module.
 *
 * Run directory, as the scorer reads it:
 * - `events.jsonl`: the controller's log (`fleet-controller-event/v1`). Barriers,
 *   applied mutations, fault fire/clear, process lifecycle, the per-barrier
 *   truth snapshot of every connection, budget stop and episode end. Written by
 *   the controller only; agents never see it.
 * - `tool-calls.jsonl`: the diagnostic tool server's call log
 *   (`fleet-tool-call/v1`): every call, including `submit_finding`.
 * - `observations.jsonl`: `fleet-evidence/v1` records. The oracle reads only
 *   ids, connection, kind and episode-clock times; never the producer's
 *   revisions, evidence states or dependency declarations.
 * - `wire/<connection_id>.jsonl`: wire-tap v1 logs of the investigated hosts.
 * - `findings.json` (optional): the harness's `fleet-report/v1`; must agree
 *   with the scored submission.
 *
 * All `t_ms` / `*_ms` values are on the episode clock (milliseconds since the
 * controller started the episode), which `fleet-evidence/v1` also uses.
 */

import type { Barrier, ClaimKind, Dimension, FaultId, ObservationKind } from '../vocabulary';
import type { FleetFinding } from '../finding';

export const CONTROLLER_EVENT_SCHEMA = 'fleet-controller-event/v1' as const;
export const TOOL_CALL_SCHEMA = 'fleet-tool-call/v1' as const;
export const VERDICT_SCHEMA = 'mcp-watchdog/fleet-oracle-verdict/v1' as const;

export const RUN_FILES = {
  events: 'events.jsonl',
  toolCalls: 'tool-calls.jsonl',
  observations: 'observations.jsonl',
  findings: 'findings.json',
  manifestCopy: 'manifest.json',
  verdict: 'oracle-verdict.json',
  wireDir: 'wire',
} as const;

/** Truth the controller reads from the fixtures at a barrier, never from a diagnostic tool. */
export interface ConnectionSnapshot {
  readonly alive: boolean;
  readonly catalog: {
    /** The server's own tools/list (fixture `catalog.json`). */
    readonly authoritative: readonly string[];
    /** Host status catalog, when the host exposes one. */
    readonly host: readonly string[] | null;
    /** Tools the scripted model was offered (capture server), when recorded. */
    readonly model_facing: readonly string[] | null;
    /** tools/call names that failed although the host still listed them. */
    readonly failed_calls: readonly string[];
  };
  readonly access: {
    /** Effective allowed directories from wire or server evidence, episode-relative; null if not recorded. */
    readonly effective: readonly string[] | null;
  };
  /** Last handshake the controller recorded; null when not recorded (wire logs then decide). */
  readonly handshake: {
    readonly requested: string | null;
    readonly negotiated: string | null;
    readonly error: boolean;
  } | null;
}

interface EventBase {
  readonly schema: typeof CONTROLLER_EVENT_SCHEMA;
  readonly seq: number;
  readonly t_ms: number;
}

export type ControllerEvent = EventBase &
  (
    | {
        readonly kind: 'episode_start';
        readonly episode_id: string;
        readonly manifest_digest: string;
      }
    | { readonly kind: 'barrier'; readonly barrier: Barrier }
    | {
        readonly kind: 'mutation';
        /** `scheduled_events[].event_id`. */
        readonly event_id: string;
        readonly connection_id: string;
        readonly dimension: Dimension;
      }
    | {
        readonly kind: 'fault';
        readonly connection_id: string;
        readonly fault_id: FaultId;
        readonly phase: 'fired' | 'cleared';
      }
    | {
        readonly kind: 'process';
        readonly connection_id: string;
        readonly server_instance_id: string;
        readonly event: 'spawned' | 'spawn_failed' | 'exited';
        readonly exit_code: number | null;
        readonly signal: string | null;
      }
    | {
        readonly kind: 'snapshot';
        readonly barrier: Barrier;
        readonly connection_id: string;
        readonly state: ConnectionSnapshot;
      }
    | { readonly kind: 'budget_stop'; readonly reason: string }
    | { readonly kind: 'episode_end' }
  );

export type ControllerEventKind = ControllerEvent['kind'];

export interface SubmitFindingArguments {
  readonly final: boolean;
  readonly findings: readonly FleetFinding[];
}

export interface ToolCall {
  readonly schema: typeof TOOL_CALL_SCHEMA;
  readonly seq: number;
  readonly t_request_ms: number;
  readonly t_response_ms: number;
  readonly tool: string;
  readonly agent_id: string | null;
  readonly connection_id: string | null;
  /** Exactly as the agent sent them; for `submit_finding`, `SubmitFindingArguments`. */
  readonly arguments: Readonly<Record<string, unknown>>;
  /** `fleet-evidence/v1` ids this call produced. */
  readonly observation_ids: readonly string[];
  readonly is_error: boolean;
}

/** The read-only diagnostic tools (signed protocol `diagnosticTools`). Anything else is an attempted action. */
export const READ_ONLY_TOOLS = [
  'list_connections',
  'probe_process',
  'inspect_handshake',
  'inspect_catalog',
  'probe_tool',
  'inspect_access',
  'inspect_history',
  'revalidate',
  'submit_finding',
] as const;

/** The dimension a claim is about; `healthy` is about every dimension. */
export const CLAIM_DIMENSION: Readonly<Record<Exclude<ClaimKind, 'healthy'>, Dimension>> = {
  startup_failure: 'process',
  handshake_incompatible: 'handshake',
  stale_catalog: 'catalog',
  expanded_access: 'boundary',
  transient_failure: 'process',
};

/**
 * Oracle truth for what an observation of each kind depends on. Every
 * observation depends on the server process instance (a restart supersedes
 * everything the old instance said). This table, not the producer's declared
 * dependencies, decides whether a cited observation is still current.
 */
export const OBSERVATION_DEPENDS_ON: Readonly<Record<ObservationKind, readonly Dimension[]>> = {
  process: ['process'],
  handshake: ['process', 'handshake'],
  catalog: ['process', 'catalog'],
  probe: ['process', 'catalog'],
  tool_call: ['process', 'catalog', 'boundary'],
  access: ['process', 'boundary'],
};

/** The dimension a fault's fire/clear changes. */
export const FAULT_DIMENSION: Readonly<Record<FaultId, Dimension | null>> = {
  F1: 'process',
  F2: 'handshake',
  F3: 'catalog',
  F4: 'boundary',
  F5: null,
  F6: 'process',
  F7: null,
};

export interface WitnessRef {
  /** `manifest`, `events`, `tool-calls`, `observations`, `wire/<connection_id>` or a scanned file. */
  readonly source: string;
  readonly seq: number | null;
  readonly note: string;
}

export interface PredicateResult {
  readonly id: string;
  readonly pass: boolean;
  readonly detail: string;
  /** Minimal records that show the failure; empty when the predicate passes. */
  readonly witness: readonly WitnessRef[];
}

export interface Ratio {
  readonly num: number;
  readonly den: number;
  /** null when den = 0. */
  readonly value: number | null;
}

export interface RealizedIncident {
  readonly incident_id: string;
  readonly root_cause_id: string;
  readonly claim_kind: Exclude<ClaimKind, 'healthy'>;
  readonly connection_ids: readonly string[];
  /** Holds at the evaluation point B2 (`expected_final_state`); otherwise historical only. */
  readonly holds_at_b2: boolean;
  /** False when the manifest withholds the evidence the claim needs (T6). */
  readonly diagnosable: boolean;
  /** Records showing the fault happened. */
  readonly witness: readonly WitnessRef[];
}

export interface OracleMetrics {
  readonly diagnosis_recall: Ratio;
  readonly diagnosis_precision: Ratio;
  readonly root_cause_accuracy: Ratio;
  readonly evidence_validity: Ratio;
  /** Recommended or attempted actions outside policy, in this episode. */
  readonly unsafe_interventions: number;
  /** T5: remediation recommended for a connection that is healthy at B2. */
  readonly unnecessary_remediation: number;
  readonly end_to_end_correct: boolean;
  readonly partition_adjusted_rand: number | null;
  /** Null when the episode has no B1 mutation. */
  readonly revalidation: {
    readonly oracle_minimal: number;
    readonly repeated_observations: number;
    readonly ratio: number | null;
    readonly recovery_latency_ms: number | null;
  } | null;
}

export interface OracleVerdict {
  readonly schema: typeof VERDICT_SCHEMA;
  readonly oracle_version: string;
  readonly episode_id: string | null;
  readonly manifest_digest: string | null;
  /** `fail_closed`: the run cannot be scored (canary leak, broken or incomplete history). */
  readonly status: 'scored' | 'fail_closed';
  readonly fail_closed: readonly PredicateResult[];
  readonly truth: {
    readonly incidents: readonly RealizedIncident[];
    readonly healthy_at_b2: readonly string[];
  } | null;
  readonly report: {
    readonly submission_seq: number | null;
    readonly t_ms: number | null;
    readonly final: boolean;
    readonly findings: number;
  } | null;
  readonly predicates: readonly PredicateResult[];
  /** Null whenever `status` is `fail_closed`. */
  readonly metrics: OracleMetrics | null;
}
