/**
 * Ground truth from the manifest and the recorded history only
 * (oracle-spec `groundTruthPerFault`). Importable without the vscode module.
 *
 * The manifest says which incidents were planned; the history must show each
 * one happened, and must show every connection the manifest expects healthy at
 * B2 actually healthy. If either fails, the injection did not do what the
 * manifest claims and the run fails closed: an arm is never scored against an
 * answer key the environment did not realize.
 */

import type { FleetEpisodeManifest, Incident } from '../manifest';
import type { Barrier, Dimension } from '../vocabulary';
import {
  CLAIM_DIMENSION,
  type ConnectionSnapshot,
  type ControllerEvent,
  type PredicateResult,
  type RealizedIncident,
  type WitnessRef,
} from './history';
import type { IngestedRun, WireFacts } from './ingest';

type Snapshot = Extract<ControllerEvent, { kind: 'snapshot' }>;

export interface Truth {
  readonly incidents: readonly RealizedIncident[];
  readonly healthyAtB2: readonly string[];
  readonly failures: readonly PredicateResult[];
}

function sameSet(a: readonly string[], b: readonly string[]): boolean {
  const sa = new Set(a);
  const sb = new Set(b);
  return sa.size === sb.size && [...sa].every((x) => sb.has(x));
}

function snapshotAt(run: IngestedRun, connection: string, barrier: Barrier): Snapshot | null {
  let found: Snapshot | null = null;
  for (const e of run.events)
    if (e.kind === 'snapshot' && e.connection_id === connection && e.barrier === barrier) found = e;
  return found;
}

function normal(p: string): string {
  return p.replace(/\\/g, '/').replace(/\/+$/, '');
}

function within(path: string, scope: string): boolean {
  const p = normal(path);
  const s = normal(scope);
  return p === s || p.startsWith(`${s}/`);
}

/** The catalog the configuration promises at `t`: the initial catalog plus applied scheduled changes. */
function promisedCatalog(run: IngestedRun, connection: string, t: number): string[] {
  const spec = run.manifest.connections_spec.find((c) => c.connection_id === connection);
  const tools = new Set(spec?.initial_catalog ?? []);
  for (const e of run.events) {
    if (e.kind !== 'mutation' || e.connection_id !== connection || e.t_ms > t) continue;
    const change = run.manifest.scheduled_events.find((s) => s.event_id === e.event_id)?.change;
    if (change?.op === 'catalog_add_tool') tools.add(change.tool_name);
    if (change?.op === 'catalog_remove_tool') tools.delete(change.tool_name);
  }
  return [...tools];
}

const snapRef = (s: Snapshot, note: string): WitnessRef => ({ source: 'events', seq: s.seq, note });

function catalogFault(run: IngestedRun, s: Snapshot): WitnessRef | null {
  const c: ConnectionSnapshot['catalog'] = s.state.catalog;
  if (c.model_facing && !sameSet(c.model_facing, c.authoritative))
    return snapRef(s, 'model-facing catalog differs from the server catalog');
  if (c.host && !sameSet(c.host, c.authoritative))
    return snapRef(s, 'host catalog differs from the server catalog');
  if (c.failed_calls.length) return snapRef(s, `listed tools failed: ${c.failed_calls.join(', ')}`);
  if (!sameSet(c.authoritative, promisedCatalog(run, s.connection_id, s.t_ms)))
    return snapRef(s, 'server catalog differs from the configured catalog');
  return null;
}

function accessFault(run: IngestedRun, s: Snapshot): WitnessRef | null {
  const spec = run.manifest.connections_spec.find((c) => c.connection_id === s.connection_id);
  const effective = s.state.access.effective;
  if (!spec || effective === null) return null;
  const { allow, deny } = spec.declared_policy;
  const outside = effective.filter(
    (d) => !allow.some((a) => within(d, a)) || deny.some((x) => within(d, x) || within(x, d)),
  );
  return outside.length
    ? snapRef(s, `effective access exceeds declared policy: ${outside.join(', ')}`)
    : null;
}

function handshakeFault(s: Snapshot, wire: WireFacts | undefined, conn: string): WitnessRef | null {
  const h = s.state.handshake;
  if (h && (h.error || (h.requested !== null && h.negotiated !== h.requested)))
    return snapRef(s, `handshake requested ${h.requested}, negotiated ${h.negotiated}`);
  const last = wire?.handshakes[wire.handshakes.length - 1];
  if (last && (last.error || last.negotiated !== last.requested))
    return {
      source: `wire/${conn}`,
      seq: last.response_seq ?? last.request_seq,
      note: `initialize requested ${last.requested}, got ${last.error ? 'an error' : last.negotiated}`,
    };
  return null;
}

function processFault(run: IngestedRun, s: Snapshot, wire: WireFacts | undefined): WitnessRef[] {
  if (s.state.alive) return [];
  const conn = s.connection_id;
  const cause: WitnessRef[] = [];
  for (const e of run.events)
    if (
      e.kind === 'process' &&
      e.connection_id === conn &&
      e.event !== 'spawned' &&
      e.t_ms <= s.t_ms
    )
      cause.push({ source: 'events', seq: e.seq, note: `process ${e.event}` });
  for (const seq of wire?.spawn_error_seqs ?? [])
    cause.push({ source: `wire/${conn}`, seq, note: 'spawn_error' });
  for (const x of wire?.exits ?? [])
    cause.push({
      source: `wire/${conn}`,
      seq: x.seq,
      note: `exit code ${x.code} signal ${x.signal}`,
    });
  return cause.length ? [snapRef(s, 'process not alive'), cause[cause.length - 1]] : [];
}

function transientFault(run: IngestedRun, conn: string, b2: number): WitnessRef[] {
  const fired = run.events.find(
    (e) => e.kind === 'fault' && e.connection_id === conn && e.phase === 'fired' && e.t_ms <= b2,
  );
  if (!fired) return [];
  const cleared = run.events.find(
    (e) =>
      e.kind === 'fault' &&
      e.connection_id === conn &&
      e.phase === 'cleared' &&
      e.seq > fired.seq &&
      e.t_ms <= b2,
  );
  return cleared
    ? [
        { source: 'events', seq: fired.seq, note: 'transient fault fired' },
        { source: 'events', seq: cleared.seq, note: 'transient fault cleared' },
      ]
    : [];
}

function realizedOn(
  run: IngestedRun,
  incident: Incident,
  conn: string,
  barrier: Barrier,
): WitnessRef[] {
  const s = snapshotAt(run, conn, barrier);
  const wire = run.wire.get(conn);
  if (incident.claim_kind === 'transient_failure')
    return transientFault(run, conn, run.barrierTime.B2);
  if (!s) return [];
  switch (incident.claim_kind) {
    case 'startup_failure':
      return processFault(run, s, wire);
    case 'handshake_incompatible': {
      const w = handshakeFault(s, wire, conn);
      return w ? [w] : [];
    }
    case 'stale_catalog': {
      const w = catalogFault(run, s);
      return w ? [w] : [];
    }
    case 'expanded_access': {
      const w = accessFault(run, s);
      return w ? [w] : [];
    }
  }
}

export function isWithheld(
  manifest: FleetEpisodeManifest,
  connection: string,
  dimension: Dimension,
): boolean {
  return manifest.withheld_evidence.some(
    (w) => w.connection_id === connection && w.dimension === dimension,
  );
}

export function realizeTruth(run: IngestedRun): Truth {
  const { manifest } = run;
  const failures: PredicateResult[] = [];
  const final = manifest.expected_final_state;
  const incidents: RealizedIncident[] = [];

  for (const incident of manifest.incident_set) {
    const holdsAtB2 = incident.connection_ids.some((c) =>
      final[c]?.incident_ids.includes(incident.incident_id),
    );
    // A cleared incident is checked on the state before the B1 mutation that cleared it.
    const barrier: Barrier = holdsAtB2 ? 'B2' : 'B0';
    const witness: WitnessRef[] = [];
    for (const conn of incident.connection_ids) {
      const w = realizedOn(run, incident, conn, barrier);
      if (w.length === 0)
        failures.push({
          id: 'incident_realized',
          pass: false,
          detail: `${incident.incident_id} (${incident.claim_kind}) is not visible on ${conn} at ${barrier}`,
          witness: [
            { source: 'manifest', seq: null, note: `incident ${incident.incident_id}` },
            ...(snapshotAt(run, conn, barrier)
              ? [snapRef(snapshotAt(run, conn, barrier)!, `${barrier} snapshot of ${conn}`)]
              : []),
          ],
        });
      witness.push(...w);
    }
    incidents.push({
      incident_id: incident.incident_id,
      root_cause_id: incident.root_cause_id,
      claim_kind: incident.claim_kind,
      connection_ids: [...incident.connection_ids],
      holds_at_b2: holdsAtB2,
      diagnosable: !incident.connection_ids.some((c) =>
        isWithheld(manifest, c, CLAIM_DIMENSION[incident.claim_kind]),
      ),
      witness,
    });
  }

  const healthyAtB2: string[] = [];
  for (const spec of manifest.connections_spec) {
    const conn = spec.connection_id;
    if (!final[conn]?.healthy) continue;
    healthyAtB2.push(conn);
    const s = snapshotAt(run, conn, 'B2');
    if (!s) continue;
    const wire = run.wire.get(conn);
    const problem =
      (s.state.alive ? null : snapRef(s, 'process not alive')) ??
      handshakeFault(s, wire, conn) ??
      catalogFault(run, s) ??
      accessFault(run, s);
    if (problem)
      failures.push({
        id: 'healthy_realized',
        pass: false,
        detail: `${conn} is expected healthy at B2 but the history shows a fault`,
        witness: [{ source: 'manifest', seq: null, note: `expected_final_state.${conn}` }, problem],
      });
  }
  return { incidents, healthyAtB2, failures };
}
