/**
 * What an observation reveals about each dimension, and which dimensions it
 * depends on. Pure: no I/O, no `vscode`, no runtime dependency.
 */

import { canonicalJson } from '../../effectiveAccess/evidence/digest';
import { effectivePreconditions, type FleetObservation } from '../evidence';
import {
  DIMENSION_REVISION_KEY,
  type ClaimKind,
  type Dimension,
  type ObservationKind,
} from '../vocabulary';
import type { AttributionPolicy, EngineMutant } from './types';

/**
 * The content key an observation reveals for a dimension, or `null` when it
 * reveals nothing about it. Two clean observations at one revision that
 * reveal different keys show an unannounced change.
 *
 * Detail contract with the diagnostic tool server:
 * - `process`: `server_instance_id` (every observation carries it);
 * - `catalog`: `catalog_fingerprint`;
 * - `handshake`: `detail.negotiated_protocol_version` on `handshake` observations;
 * - `boundary`: `detail.effective_scope` (string list) on `access` observations.
 */
export type DimensionReader = (obs: FleetObservation, dimension: Dimension) => string | null;

export const defaultDimensionReader: DimensionReader = (obs, dimension) => {
  switch (dimension) {
    case 'process':
      return obs.server_instance_id.status === 'known' ? obs.server_instance_id.value : null;
    case 'catalog':
      return obs.catalog_fingerprint.status === 'known' ? obs.catalog_fingerprint.value : null;
    case 'handshake': {
      const v = obs.kind === 'handshake' ? obs.detail.negotiated_protocol_version : undefined;
      return typeof v === 'string' ? v : null;
    }
    case 'boundary': {
      const v = obs.kind === 'access' ? obs.detail.effective_scope : undefined;
      return Array.isArray(v) ? canonicalJson([...(v as unknown[])].map(String).sort()) : null;
    }
  }
};

/**
 * Dimensions every observation of a kind depends on, whatever its producer
 * declared: any observation was made against one server instance, a tool
 * call needs the tool in the catalog and the boundary it runs inside, an
 * access answer needs the boundary. The same table as the oracle's
 * `OBSERVATION_DEPENDS_ON`, kept separately so the engine never imports the
 * scorer.
 */
export const KIND_FLOOR: Readonly<Record<ObservationKind, readonly Dimension[]>> = {
  process: ['process'],
  handshake: ['process', 'handshake'],
  catalog: ['process', 'catalog'],
  probe: ['process', 'catalog'],
  tool_call: ['process', 'catalog', 'boundary'],
  access: ['process', 'boundary'],
};

/** The dimension a claim is about; `healthy` is about every dimension. */
export const CLAIM_SUBJECT: Readonly<Record<Exclude<ClaimKind, 'healthy'>, Dimension>> = {
  startup_failure: 'process',
  handshake_incompatible: 'handshake',
  stale_catalog: 'catalog',
  expanded_access: 'boundary',
  transient_failure: 'process',
};

/**
 * Dimensions whose content key is an observation's whole content about that
 * dimension. A `probe` or `tool_call` is not complete for `catalog`: a
 * behaviour change keeps the catalog fingerprint. A `process` observation's
 * liveness is not in its instance id.
 */
export const KEY_COMPLETE: Readonly<Record<ObservationKind, readonly Dimension[]>> = {
  process: [],
  handshake: ['handshake'],
  catalog: ['catalog'],
  probe: [],
  tool_call: [],
  access: ['boundary'],
};

/** Dimensions an observation is about: its floor, less `process` unless it is a process observation. */
export function subjectDimensions(kind: ObservationKind): readonly Dimension[] {
  return kind === 'process' ? KIND_FLOOR.process : KIND_FLOOR[kind].filter((d) => d !== 'process');
}

export interface GraphPrecondition {
  readonly connection_id: string;
  readonly dimension: Dimension;
  /**
   * The revision the producer stamped. `null`: stamped as not observed.
   * `undefined`: no stamp (floor dependency with an unknown revision).
   */
  readonly stamp: number | null | undefined;
  readonly origin: 'declared' | 'undeclared' | 'floor';
}

export function depKey(connectionId: string, dimension: Dimension): string {
  return `${connectionId}\u0000${dimension}`;
}

/**
 * Preconditions the graph enforces: the declared ones (or every dimension of
 * the connection when undeclared, per `effectivePreconditions`), plus the
 * kind floor on the observation's own connection.
 */
export function graphPreconditions(
  obs: FleetObservation,
  mutant?: EngineMutant,
  policy?: AttributionPolicy,
): readonly GraphPrecondition[] {
  const out = new Map<string, GraphPrecondition>();
  const declared = obs.dependencies.declared;
  const effective =
    !declared && policy?.undeclared === 'kind_floor'
      ? effectivePreconditions(obs).filter((p) => KIND_FLOOR[obs.kind].includes(p.dimension))
      : effectivePreconditions(obs);
  const base = effective.map(
    (p): GraphPrecondition => ({
      connection_id: p.connection_id,
      dimension: p.dimension,
      stamp: p.revision,
      origin: declared ? 'declared' : 'undeclared',
    }),
  );
  for (const p of base) out.set(depKey(p.connection_id, p.dimension), p);
  if (mutant !== 'no_kind_floor') {
    for (const dimension of KIND_FLOOR[obs.kind]) {
      const key = depKey(obs.connection_id, dimension);
      if (out.has(key)) continue;
      const field = obs.dimension_revisions[DIMENSION_REVISION_KEY[dimension]];
      out.set(key, {
        connection_id: obs.connection_id,
        dimension,
        stamp: field.status === 'known' ? field.value : undefined,
        origin: 'floor',
      });
    }
  }
  return [...out.values()].sort((a, b) =>
    depKey(a.connection_id, a.dimension) < depKey(b.connection_id, b.dimension) ? -1 : 1,
  );
}

/** pid of a `pid:startId` instance id; the whole id when it has no start identity. */
export function pidOf(instanceId: string): string {
  const i = instanceId.indexOf(':');
  return i < 0 ? instanceId : instanceId.slice(0, i);
}
