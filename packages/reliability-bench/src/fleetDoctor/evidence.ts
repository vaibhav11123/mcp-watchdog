/**
 * Fleet Doctor observation record, schema `fleet-evidence/v1` (signed protocol
 * `evidence`, OD-22).
 *
 * One record per diagnostic observation. `mcp-access-evidence/v1` stays
 * frozen: an access or tool-call observation built from a wire-tap log keeps
 * its v1 receipt under `access_receipt`, so x9 and A3 evidence stays
 * replayable. Fields no captured layer can establish are `unknown` with a
 * reason, never guessed. A digest proves consistency with the record, not
 * that the recorded claim is true.
 *
 * Pure: no I/O, no `vscode`, no runtime dependency.
 */

import { canonicalJson, sha256Hex } from '../effectiveAccess/evidence/digest';
import type {
  AccessEvidenceReceipt,
  EvidenceField,
  EvidenceQuality,
} from '../effectiveAccess/evidence/schema';
import {
  DIMENSIONS,
  DIMENSION_REVISION_KEY,
  OBSERVATION_KINDS,
  isOneOf,
  type Dimension,
  type DimensionRevisionKey,
  type ObservationKind,
} from './vocabulary';

export const FLEET_EVIDENCE_SCHEMA = 'fleet-evidence/v1' as const;

/** Revisions as observed (production-like mode), one counter per dimension. */
export type DimensionRevisions = Readonly<Record<DimensionRevisionKey, EvidenceField<number>>>;

/** A precondition: the observation is valid only while `dimension` on `connection_id` is at `revision`. */
export interface Precondition {
  readonly connection_id: string;
  readonly dimension: Dimension;
  /** `null` when the revision in force was not observed. */
  readonly revision: number | null;
}

export interface ObservationDependencies {
  /** False when the producer did not declare preconditions; see `effectivePreconditions`. */
  readonly declared: boolean;
  readonly preconditions: readonly Precondition[];
}

export interface MonotonicTime {
  /** Milliseconds since the episode clock started. */
  readonly request_ms: number;
  readonly response_ms: number | null;
}

export interface FleetObservation {
  readonly schema: typeof FLEET_EVIDENCE_SCHEMA;
  /** Unique within the episode: `<episode_id>/o<seq>`. */
  readonly observation_id: string;
  readonly episode_id: string;
  readonly connection_id: string;
  /** Process generation; a restart gets a new id even when the pid is reused. */
  readonly server_instance_id: EvidenceField<string>;
  readonly agent_id: EvidenceField<string>;
  /** Wire correlation id of the request this observation derives from, if any. */
  readonly request_id: EvidenceField<string | number>;
  readonly kind: ObservationKind;
  readonly dimension_revisions: DimensionRevisions;
  /** sha256 of the canonical sorted tool list, when the observation saw a catalog. */
  readonly catalog_fingerprint: EvidenceField<string>;
  readonly monotonic_time: MonotonicTime;
  /** sha256 of the canonical JSON of `detail`. */
  readonly response_digest: string;
  readonly evidence_quality: EvidenceQuality;
  readonly dependencies: ObservationDependencies;
  /** Kind-specific facts exactly as the diagnostic tool returned them. */
  readonly detail: Readonly<Record<string, unknown>>;
  /** The frozen v1 receipt, when this observation maps to one. */
  readonly access_receipt?: AccessEvidenceReceipt;
}

export function responseDigest(detail: unknown): string {
  return sha256Hex(canonicalJson(detail));
}

/** Fingerprint of a tool catalog: order-insensitive, over names plus canonical schemas. */
export function catalogFingerprint(
  tools: readonly { readonly name: string; readonly inputSchema?: unknown }[],
): string {
  const sorted = [...tools]
    .map((t) => ({ name: t.name, inputSchema: t.inputSchema ?? null }))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return sha256Hex(canonicalJson(sorted));
}

/**
 * Preconditions to use for invalidation. An observation without declared
 * dependencies depends conservatively on every dimension of its connection,
 * at whatever revision it observed (protocol edge case "incomplete dependency
 * declarations").
 */
export function effectivePreconditions(obs: FleetObservation): readonly Precondition[] {
  if (obs.dependencies.declared) return obs.dependencies.preconditions;
  return DIMENSIONS.map((dimension) => {
    const field = obs.dimension_revisions[DIMENSION_REVISION_KEY[dimension]];
    return {
      connection_id: obs.connection_id,
      dimension,
      revision: field.status === 'known' ? field.value : null,
    };
  });
}

export function validateFleetObservation(value: unknown): readonly string[] {
  const errors: string[] = [];
  if (value === null || typeof value !== 'object') return ['not an object'];
  const o = value as Partial<FleetObservation>;
  if (o.schema !== FLEET_EVIDENCE_SCHEMA) errors.push(`schema must be ${FLEET_EVIDENCE_SCHEMA}`);
  for (const k of ['observation_id', 'episode_id', 'connection_id'] as const)
    if (typeof o[k] !== 'string' || o[k] === '') errors.push(`${k} required`);
  if (!isOneOf(OBSERVATION_KINDS, o.kind)) errors.push('kind invalid');
  for (const k of Object.values(DIMENSION_REVISION_KEY))
    if (!o.dimension_revisions?.[k]) errors.push(`dimension_revisions.${k} required`);
  if (typeof o.monotonic_time?.request_ms !== 'number') errors.push('monotonic_time required');
  if (!o.dependencies || !Array.isArray(o.dependencies.preconditions))
    errors.push('dependencies required');
  for (const p of o.dependencies?.preconditions ?? [])
    if (!isOneOf(DIMENSIONS, p.dimension)) errors.push(`precondition dimension invalid`);
  if (o.detail === undefined || o.detail === null || typeof o.detail !== 'object')
    errors.push('detail required');
  else if (o.response_digest !== responseDigest(o.detail))
    errors.push('response_digest does not match detail');
  return errors;
}
