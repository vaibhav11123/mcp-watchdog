/**
 * The seam between the diagnostic tool server and the D5/D6 evidence layer.
 *
 * The tool server owns the tools, their call log, every probe and the
 * `fleet-evidence/v1` records, `dimension_revisions` included. The layer only
 * reads. It receives the observations agents were shown, the findings they
 * submitted, and runtime events an agent could also have seen: controller
 * process records and the wire tap's notifications, gaps and declared change
 * channels. It never receives mutation, fault or snapshot records. It answers
 * with evidence states, notices and a revalidation plan, which the tool server
 * merges into `inspect_history`, `revalidate` and `submit_finding` for D5 and
 * D6 only. Observations are re-run only through the tool server's
 * `revalidate`, so every re-run is logged and budgeted.
 *
 * `EvidenceLayer` is the shape of the evidence engine's `FleetEvidenceHook`;
 * `evidenceLayerFromHook` checks that at compile time.
 */

import type { WireTapRecord } from '../../wiretap/format';
import type { FleetObservation } from '../evidence';
import type { FleetFinding } from '../finding';
import type { FleetEvidenceHook } from '../recovery/hook';
import type { Dimension, EvidenceState } from '../vocabulary';

/** How a change on a dimension is announced: process records, a declared notification, or not at all. */
export type ChannelClass = 'lifecycle' | 'notification' | 'none';

/**
 * Ids: `events#<seq>` for a controller process record,
 * `wire/<connection_id>#g<generation>:<seq>` for a wire record. `at_ms` is on
 * the episode clock, the one `monotonic_time` uses. An event may arrive after
 * observations that overlap it.
 */
export type EvidenceRuntimeEvent =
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
      /** Opaque `<connection_id>#g<generation>`. */
      readonly server_instance_id: string;
    }
  | {
      /** Records between `after_ms` and `at_ms` were lost from the wire log. */
      readonly kind: 'gap';
      readonly event_id: string;
      readonly connection_id: string;
      readonly after_ms: number;
      readonly at_ms: number;
    }
  | {
      readonly kind: 'channels';
      readonly event_id: string;
      readonly connection_id: string;
      readonly at_ms: number;
      readonly channels: Readonly<Partial<Record<Dimension, ChannelClass>>>;
    };

export interface EvidenceNotice {
  readonly seq: number;
  readonly finding_id: string;
  readonly from: EvidenceState | null;
  readonly to: EvidenceState;
  readonly reasons: readonly string[];
  /** The event or observation whose arrival caused the transition. */
  readonly cause: string;
}

export interface EvidenceObservationView {
  readonly observation_id: string;
  readonly state: EvidenceState;
  readonly reasons: readonly string[];
  readonly revalidates: string | null;
}

export interface EvidenceFindingView {
  readonly finding_id: string;
  readonly state: EvidenceState;
  readonly reasons: readonly string[];
  /** Evidence after following revalidations; a final report cites these ids. */
  readonly evidence: readonly string[];
}

export interface EvidenceRevalidation {
  readonly observation_id: string;
  readonly reasons: readonly string[];
  readonly findings: readonly string[];
}

export interface EvidenceHistory {
  readonly observations: readonly {
    readonly observation: FleetObservation;
    readonly view: EvidenceObservationView;
  }[];
  readonly findings: readonly EvidenceFindingView[];
  readonly notices: readonly EvidenceNotice[];
  readonly plan: readonly EvidenceRevalidation[];
}

export interface EvidenceLayer {
  recordEvent(event: EvidenceRuntimeEvent): readonly EvidenceNotice[];
  /** `revalidates` names the observation a `revalidate` call re-ran. */
  recordObservation(observation: FleetObservation, revalidates?: string): readonly EvidenceNotice[];
  recordFinding(finding: FleetFinding): EvidenceFindingView;
  /** The harness sets `stale_before_ms` at the phase barrier. */
  setEvaluationContext(context: { readonly stale_before_ms?: number }): readonly EvidenceNotice[];
  history(query?: {
    readonly connection_id?: string;
    readonly since_notice?: number;
  }): EvidenceHistory;
}

/** The evidence engine's hook as the D5/D6 layer. Fails to compile if the two drift apart. */
export function evidenceLayerFromHook(hook: FleetEvidenceHook): EvidenceLayer {
  return hook;
}

/** A controller `process` record, as the backend exposes it. */
export interface ProcessRecord {
  readonly seq: number;
  readonly t_ms: number;
  readonly connection_id: string;
  readonly server_instance_id: string;
  readonly event: 'spawned' | 'spawn_failed' | 'exited';
}

export interface WireGeneration {
  readonly generation: number;
  readonly origin_ms: number | null;
  readonly records: readonly WireTapRecord[];
}

/** Notifications that announce a change, by the direction they travel. */
const CHANGE_NOTIFICATIONS: Readonly<Record<string, { dir: 'c2s' | 's2c'; dimension: Dimension }>> =
  {
    'notifications/tools/list_changed': { dir: 's2c', dimension: 'catalog' },
    'notifications/roots/list_changed': { dir: 'c2s', dimension: 'boundary' },
  };

function listChanged(capabilities: unknown, key: string): boolean {
  const cap = (capabilities as Record<string, unknown> | undefined)?.[key];
  return (cap as { listChanged?: unknown } | undefined)?.listChanged === true;
}

function initializeChannels(
  request: Record<string, unknown> | null,
  response: Record<string, unknown>,
): Partial<Record<Dimension, ChannelClass>> {
  const server = (response.result as { capabilities?: unknown } | undefined)?.capabilities;
  const client = (request?.params as { capabilities?: unknown } | undefined)?.capabilities;
  return {
    catalog: listChanged(server, 'tools') ? 'notification' : 'none',
    boundary: listChanged(client, 'roots') ? 'notification' : 'none',
  };
}

function parseRaw(raw: string): Record<string, unknown> | null {
  try {
    const msg: unknown = JSON.parse(raw);
    return msg !== null && typeof msg === 'object' ? (msg as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** Runtime events from process records and wire logs, in episode-clock order. */
export function runtimeEvents(
  processes: readonly ProcessRecord[],
  wire: ReadonlyMap<string, readonly WireGeneration[]>,
): EvidenceRuntimeEvent[] {
  const out: EvidenceRuntimeEvent[] = processes.map((p) => ({
    kind: p.event === 'spawned' ? 'spawn' : 'exit',
    event_id: `events#${p.seq}`,
    connection_id: p.connection_id,
    at_ms: p.t_ms,
    server_instance_id: p.server_instance_id,
  }));
  for (const [connection_id, generations] of wire)
    for (const g of generations) {
      if (g.origin_ms === null) continue;
      const origin = g.origin_ms;
      let previous = origin;
      let initialize: Record<string, unknown> | null = null;
      for (const r of g.records) {
        const event_id = `wire/${connection_id}#g${g.generation}:${r.seq}`;
        const at_ms = origin + r.t_ms;
        if (r.kind === 'log_gap')
          out.push({ kind: 'gap', event_id, connection_id, after_ms: previous, at_ms });
        else if (r.kind === 'frame') {
          const change = r.method === undefined ? undefined : CHANGE_NOTIFICATIONS[r.method];
          if (r.rpc === 'notification' && change && change.dir === r.dir)
            out.push({
              kind: 'notification',
              event_id,
              connection_id,
              dimension: change.dimension,
              at_ms,
            });
          else if (r.method === 'initialize' && r.dir === 'c2s' && r.rpc === 'request')
            initialize = parseRaw(r.raw);
          else if (r.method === 'initialize' && r.dir === 's2c' && r.rpc === 'response') {
            const response = parseRaw(r.raw);
            if (response)
              out.push({
                kind: 'channels',
                event_id,
                connection_id,
                at_ms,
                channels: initializeChannels(initialize, response),
              });
          }
        }
        previous = at_ms;
      }
    }
  return out.sort(compareRuntimeEvents);
}

/** Episode-clock order, ties broken by event id. */
export function compareRuntimeEvents(a: EvidenceRuntimeEvent, b: EvidenceRuntimeEvent): number {
  return a.at_ms - b.at_ms || (a.event_id < b.event_id ? -1 : a.event_id > b.event_id ? 1 : 0);
}
