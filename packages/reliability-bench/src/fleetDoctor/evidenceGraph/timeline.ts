/**
 * Observed revisions per connection and dimension (production-like mode,
 * OD-21). Watchdog numbers revisions itself from what it observes: lifecycle
 * records, MCP notifications, recorder gaps, and content that changed without
 * an announcement. MCP notifications are hints, not ordered revisions: each
 * connection is ordered only by its own recorder clock, and nothing compares
 * clocks across connections.
 *
 * Each change is an interval `(lo, hi]` in which the dimension changed. An
 * observation is after the change (its revision counts it) when it started at
 * or after `hi`, before it when it finished by `lo`, and otherwise in
 * transition: its revision is unknown, never Current. A notification is sent
 * after the change it announces, so it is the point `lo = hi = at`.
 *
 * Everything here is a pure function of the sets of events and observations,
 * so delivery order cannot change a result.
 *
 * Pure: no I/O, no `vscode`, no runtime dependency.
 */

import type { FleetObservation } from '../evidence';
import { DIMENSIONS, type Dimension } from '../vocabulary';
import { pidOf, type DimensionReader } from './dimensions';
import {
  DEFAULT_CHANNELS,
  type AttributionPolicy,
  type ChannelClass,
  type EngineMutant,
  type RuntimeEvent,
} from './types';

export type ChangeSource = 'notification' | 'spawn' | 'exit' | 'gap' | 'implicit';

export interface Change {
  readonly id: string;
  readonly source: ChangeSource;
  readonly lo: number;
  readonly hi: number;
  /** Spawns: generation of the new instance (1-based, in spawn order). */
  readonly generation?: number;
  /**
   * Implicit changes: the observation that revealed the new content. The
   * change fell somewhere between this observation's response and the
   * request of `confirmed_before`, so both straddle it and stay in transition.
   */
  readonly revealed_by?: string;
  /** Implicit changes: the last observation that still saw the old content. */
  readonly confirmed_before?: string;
}

export interface ConnectionTimeline {
  readonly connection_id: string;
  /** Instance ids in spawn order; generation `g` is `instances[g - 1]`. */
  readonly instances: readonly string[];
  readonly changes: Readonly<Record<Dimension, readonly Change[]>>;
  readonly channels: Readonly<Record<Dimension, ChannelClass>>;
  /**
   * Content-key readings per dimension in request order, from observations
   * with a response. Kept only under a sharing `barrier` policy.
   */
  readonly readings?: Readonly<Record<Dimension, readonly Reading[]>>;
}

export interface Reading {
  readonly observation_id: string;
  readonly at: number;
  readonly key: string;
}

export interface TimelineOptions {
  readonly reader: DimensionReader;
  readonly mutant?: EngineMutant;
  readonly attribution?: AttributionPolicy;
}

export function sharesBarrierVerification(policy: AttributionPolicy | undefined): boolean {
  return policy?.barrier === 'key_complete' || policy?.barrier === 'dimension_key';
}

function readingsOf(
  observations: readonly FleetObservation[],
  opts: TimelineOptions,
): Record<Dimension, Reading[]> {
  const out: Record<Dimension, Reading[]> = {
    process: [],
    handshake: [],
    catalog: [],
    boundary: [],
  };
  const sorted = observations
    .filter((o) => o.monotonic_time.response_ms !== null)
    .sort((a, b) => compareObs(a, b));
  for (const o of sorted) {
    for (const d of DIMENSIONS) {
      const key = opts.reader(o, d);
      if (key !== null) {
        out[d].push({ observation_id: o.observation_id, at: o.monotonic_time.request_ms, key });
      }
    }
  }
  return out;
}

export type Relation = 'after' | 'before' | 'overlap';

function sameInstance(a: string, b: string, mutant?: EngineMutant): boolean {
  return mutant === 'pid_only_identity' ? pidOf(a) === pidOf(b) : a === b;
}

/** Generation of the instance an observation came from, when its spawn was recorded. */
export function generationOf(
  obs: FleetObservation,
  timeline: ConnectionTimeline | undefined,
  mutant?: EngineMutant,
): number | undefined {
  if (!timeline || obs.server_instance_id.status !== 'known') return undefined;
  const id = obs.server_instance_id.value;
  for (let g = timeline.instances.length; g >= 1; g -= 1) {
    if (sameInstance(timeline.instances[g - 1], id, mutant)) return g;
  }
  return undefined;
}

/**
 * Where an observation sits relative to a change. `generation` is the
 * observation's instance generation, used only for changes on its own
 * connection: an instance id places it exactly, whatever its timing.
 */
export function relation(
  change: Change,
  obs: FleetObservation,
  generation: number | undefined,
  mutant?: EngineMutant,
): Relation {
  if (change.generation !== undefined && generation !== undefined) {
    return generation >= change.generation ? 'after' : 'before';
  }
  const { request_ms, response_ms } = obs.monotonic_time;
  if (change.hi <= request_ms) return 'after';
  if (response_ms !== null && response_ms <= change.lo) return 'before';
  return mutant === 'ignore_transition' ? 'after' : 'overlap';
}

function compareChange(a: Change, b: Change): number {
  return a.hi - b.hi || a.lo - b.lo || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

function compareObs(a: FleetObservation, b: FleetObservation): number {
  return (
    a.monotonic_time.request_ms - b.monotonic_time.request_ms ||
    (a.observation_id < b.observation_id ? -1 : a.observation_id > b.observation_id ? 1 : 0)
  );
}

/**
 * Adds an implicit change wherever two clean observations that saw the same
 * set of changes reveal different content. Walks in request order and
 * restarts after each insertion; each observation can reveal at most once.
 */
function withImplicitChanges(
  dimension: Dimension,
  explicit: readonly Change[],
  observations: readonly FleetObservation[],
  timeline: ConnectionTimeline,
  opts: TimelineOptions,
): Change[] {
  const changes = [...explicit].sort(compareChange);
  const content = observations
    .filter((o) => o.monotonic_time.response_ms !== null)
    .map((o) => ({ o, key: opts.reader(o, dimension) }))
    .filter((x): x is { o: FleetObservation; key: string } => x.key !== null)
    .sort((a, b) => compareObs(a.o, b.o));
  const same = (a: string, b: string): boolean =>
    dimension === 'process' ? sameInstance(a, b, opts.mutant) : a === b;
  for (let pass = 0; pass <= content.length; pass += 1) {
    const buckets = new Map<string, { key: string; last: FleetObservation }>();
    let inserted = false;
    for (const { o, key } of content) {
      const gen = generationOf(o, timeline, opts.mutant);
      const rels = changes.map((c) => relation(c, o, gen, opts.mutant));
      if (rels.includes('overlap')) continue;
      const bucket = rels.map((r) => (r === 'after' ? '1' : '0')).join('');
      const seen = buckets.get(bucket);
      if (seen === undefined || same(seen.key, key)) {
        buckets.set(bucket, { key, last: o });
        continue;
      }
      const id = `implicit:${dimension}:${o.observation_id}`;
      if (changes.some((c) => c.id === id)) continue;
      changes.push({
        id,
        source: 'implicit',
        lo: seen.last.monotonic_time.request_ms,
        hi: o.monotonic_time.response_ms ?? o.monotonic_time.request_ms,
        revealed_by: o.observation_id,
        confirmed_before: seen.last.observation_id,
      });
      changes.sort(compareChange);
      inserted = true;
      break;
    }
    if (!inserted) break;
  }
  return changes;
}

function compareEvent(a: RuntimeEvent, b: RuntimeEvent): number {
  return a.at_ms - b.at_ms || (a.event_id < b.event_id ? -1 : a.event_id > b.event_id ? 1 : 0);
}

/**
 * The timeline of one connection from its events (already deduplicated by
 * `event_id`) and the observations made on it.
 */
export function buildConnectionTimeline(
  connectionId: string,
  events: readonly RuntimeEvent[],
  observations: readonly FleetObservation[],
  opts: TimelineOptions,
): ConnectionTimeline {
  const sorted = [...events].sort(compareEvent);
  const channels: Record<Dimension, ChannelClass> = { ...DEFAULT_CHANNELS };
  const instances: string[] = [];
  const spawns: Change[] = [];
  const exits: Change[] = [];
  const gaps: Change[] = [];
  const notes: Record<Dimension, Change[]> = {
    process: [],
    handshake: [],
    catalog: [],
    boundary: [],
  };
  for (const e of sorted) {
    switch (e.kind) {
      case 'channels':
        Object.assign(channels, e.channels);
        break;
      case 'spawn':
        if (instances.includes(e.server_instance_id)) break;
        instances.push(e.server_instance_id);
        spawns.push({
          id: e.event_id,
          source: 'spawn',
          lo: e.at_ms,
          hi: e.at_ms,
          generation: instances.length,
        });
        break;
      case 'exit':
        exits.push({ id: e.event_id, source: 'exit', lo: e.at_ms, hi: e.at_ms });
        break;
      case 'gap':
        if (opts.mutant !== 'ignore_gap') {
          gaps.push({ id: e.event_id, source: 'gap', lo: e.after_ms, hi: e.at_ms });
        }
        break;
      case 'notification':
        notes[e.dimension].push({
          id: e.event_id,
          source: 'notification',
          lo: e.at_ms,
          hi: e.at_ms,
        });
        break;
    }
  }
  const partial: ConnectionTimeline = {
    connection_id: connectionId,
    instances,
    changes: { process: [], handshake: [], catalog: [], boundary: [] },
    channels,
  };
  const processChanges = withImplicitChanges(
    'process',
    [...spawns, ...exits, ...gaps, ...notes.process],
    observations,
    partial,
    opts,
  );
  const restarts = processChanges.filter((c) => c.source === 'spawn' || c.source === 'implicit');
  const changes: Record<Dimension, readonly Change[]> = {
    process: processChanges,
    handshake: [],
    catalog: [],
    boundary: [],
  };
  for (const dimension of DIMENSIONS) {
    if (dimension === 'process') continue;
    changes[dimension] = withImplicitChanges(
      dimension,
      [...restarts, ...gaps, ...notes[dimension]],
      observations,
      partial,
      opts,
    );
  }
  if (opts.mutant === 'fingerprint_cutoff') {
    changes.catalog = dropUnchangedFingerprints(changes.catalog, observations, partial, opts);
  }
  return {
    connection_id: connectionId,
    instances,
    changes,
    channels,
    ...(sharesBarrierVerification(opts.attribution)
      ? { readings: readingsOf(observations, opts) }
      : {}),
  };
}

/**
 * The `fingerprint_cutoff` defect: a catalog notification is ignored when the
 * fingerprints seen on either side of it match, as if a matching fingerprint
 * proved the server unchanged.
 */
function dropUnchangedFingerprints(
  changes: readonly Change[],
  observations: readonly FleetObservation[],
  timeline: ConnectionTimeline,
  opts: TimelineOptions,
): Change[] {
  return changes.filter((c) => {
    if (c.source !== 'notification') return true;
    let before: { t: number; key: string } | undefined;
    let after: { t: number; key: string } | undefined;
    for (const o of observations) {
      const key = opts.reader(o, 'catalog');
      if (key === null || o.monotonic_time.response_ms === null) continue;
      const rel = relation(c, o, generationOf(o, timeline, opts.mutant));
      const t = o.monotonic_time.request_ms;
      if (rel === 'before' && (!before || t > before.t)) before = { t, key };
      if (rel === 'after' && (!after || t < after.t)) after = { t, key };
    }
    return !(before && after && before.key === after.key);
  });
}

/** Stable text of what dependents of one dimension can see; equal text means no dirtying. */
export function timelineSignature(timeline: ConnectionTimeline, dimension: Dimension): string {
  return JSON.stringify([
    timeline.instances,
    timeline.channels[dimension],
    timeline.changes[dimension],
    ...(timeline.readings ? [timeline.readings[dimension]] : []),
  ]);
}
