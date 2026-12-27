import {
  DIMENSIONS,
  DIMENSION_REVISION_KEY,
  catalogFingerprint,
  responseDigest,
  type Dimension,
  type FleetObservation,
  type ObservationKind,
} from '../../../../packages/reliability-bench/src/fleetDoctor';
import {
  EvidenceGraph,
  type GraphFinding,
  type RuntimeEvent,
} from '../../../../packages/reliability-bench/src/fleetDoctor/evidenceGraph';
import {
  known,
  unknown,
} from '../../../../packages/reliability-bench/src/effectiveAccess/evidence';

const src = { layers: ['probe' as const], refs: [] };

export interface ObsInput {
  readonly id: string;
  readonly conn?: string;
  readonly kind?: ObservationKind;
  readonly req: number;
  /** `null`: the response was lost. */
  readonly res?: number | null;
  readonly instance?: string;
  /** `null`: agent unknown. */
  readonly agent?: string | null;
  readonly detail?: Record<string, unknown>;
  /** Tool names; sets `catalog_fingerprint`. */
  readonly tools?: readonly string[];
  /** Omitted: declared on the kind's natural dimensions. `null`: undeclared. */
  readonly deps?: readonly Dimension[] | null;
  readonly stamps?: Partial<Record<Dimension, number>>;
}

export function observation(i: ObsInput): FleetObservation {
  const conn = i.conn ?? 'c01';
  const kind = i.kind ?? 'catalog';
  const detail = i.detail ?? (i.tools ? { tools: [...i.tools] } : { ok: true });
  const stamps = { process: 1, handshake: 1, catalog: 0, boundary: 0, ...i.stamps };
  const revisions = Object.fromEntries(
    DIMENSIONS.map((d) => [DIMENSION_REVISION_KEY[d], known(stamps[d], src)]),
  ) as unknown as FleetObservation['dimension_revisions'];
  const deps =
    i.deps === undefined
      ? (['process', kind === 'access' ? 'boundary' : 'catalog'] as const)
      : i.deps;
  const response = i.res === undefined ? i.req + 5 : i.res;
  return {
    schema: 'fleet-evidence/v1',
    observation_id: i.id,
    episode_id: 'ep',
    connection_id: conn,
    server_instance_id: known(i.instance ?? `${conn}#g1`, src),
    agent_id: i.agent === null ? unknown('not_exposed') : known(i.agent ?? 'a1', src),
    request_id: known(i.id, src),
    kind,
    dimension_revisions: revisions,
    catalog_fingerprint: i.tools
      ? known(catalogFingerprint(i.tools.map((name) => ({ name }))), src)
      : unknown('layer_absent'),
    monotonic_time: { request_ms: i.req, response_ms: response },
    response_digest: responseDigest(detail),
    evidence_quality: {
      grade: response === null ? 'insufficient' : 'sufficient',
      layers: {
        wire: 'present',
        server_log: 'absent',
        probe: 'present',
        recorder: 'present',
        harness: 'present',
      },
      unknown_fields: [],
      limitations: [],
    },
    dependencies:
      deps === null
        ? { declared: false, preconditions: [] }
        : {
            declared: true,
            preconditions: deps.map((d) => ({
              connection_id: conn,
              dimension: d,
              revision: stamps[d],
            })),
          },
    detail,
  };
}

export function finding(
  id: string,
  cites: readonly FleetObservation[],
  extra: Partial<GraphFinding> = {},
): GraphFinding {
  return {
    schema: 'fleet-finding/v1',
    finding_id: id,
    episode_id: 'ep',
    connection_ids: [...new Set(cites.map((o) => o.connection_id))],
    claim_kind: 'healthy',
    claim: 'healthy',
    root_cause_group: 'g1',
    evaluation_scope: 'current',
    evidence: cites.map((o) => o.observation_id),
    trace: cites.map((o) => ({
      observation_id: o.observation_id,
      response_digest: o.response_digest,
      connection_id: o.connection_id,
      dimension: 'catalog' as const,
      revision: 0,
    })),
    state: 'Current',
    recommended_intervention: null,
    ...extra,
  };
}

let n = 0;
export function spawn(conn: string, at: number, instance = `${conn}#g1`): RuntimeEvent {
  n += 1;
  return {
    kind: 'spawn',
    event_id: `events#${n}`,
    connection_id: conn,
    at_ms: at,
    server_instance_id: instance,
  };
}

export function notify(conn: string, dimension: Dimension, at: number, id?: string): RuntimeEvent {
  n += 1;
  return {
    kind: 'notification',
    event_id: id ?? `wire/${conn}#g1:${n}`,
    connection_id: conn,
    dimension,
    at_ms: at,
  };
}

export function channels(
  conn: string,
  c: Partial<Record<Dimension, 'notification' | 'none'>>,
): RuntimeEvent {
  n += 1;
  return {
    kind: 'channels',
    event_id: `wire/${conn}#g1:${n}`,
    connection_id: conn,
    at_ms: 1,
    channels: c,
  };
}

/** A graph with connection `c01` spawned at 0 and declaring catalog and boundary notifications. */
export function fleet(...conns: string[]): EvidenceGraph {
  const g = new EvidenceGraph();
  for (const c of conns.length > 0 ? conns : ['c01']) {
    g.ingest({ type: 'event', event: spawn(c, 0) });
    g.ingest({
      type: 'event',
      event: channels(c, { catalog: 'notification', boundary: 'notification' }),
    });
  }
  return g;
}
