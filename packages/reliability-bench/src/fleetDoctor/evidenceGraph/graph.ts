/**
 * Incremental evidence dependency graph (FD-11). Observations are leaves,
 * findings are derived nodes. Every input is appended to a log; the graph
 * keeps observation and finding views up to date by recomputing only the
 * reverse-dependency closure of what changed (Skyframe bottom-up
 * invalidation). `fullRecomputation()` recomputes everything from the same
 * store for FD-G04.
 *
 * Nothing is ever deleted or overwritten: a revalidation is a new
 * observation linked to the one it refreshes, and superseded observations
 * keep their records and digests.
 *
 * Pure: no I/O, no `vscode`, no runtime dependency.
 */

import type { FleetObservation } from '../evidence';
import { DIMENSIONS, type Dimension } from '../vocabulary';
import { defaultDimensionReader, depKey, graphPreconditions, pidOf } from './dimensions';
import { findingView, observationView, viewKey, type GraphOptions, type GraphView } from './state';
import { buildConnectionTimeline, timelineSignature, type ConnectionTimeline } from './timeline';
import {
  NO_RULE_CHECKER,
  type EvaluationContext,
  type FindingView,
  type GraphFinding,
  type InvalidationNotice,
  type ObservationView,
  type RuntimeEvent,
} from './types';

export type GraphInput =
  | { readonly type: 'event'; readonly event: RuntimeEvent }
  | {
      readonly type: 'observation';
      readonly observation: FleetObservation;
      /** The observation this one re-runs (the `revalidate` tool). */
      readonly revalidates?: string;
    }
  | { readonly type: 'finding'; readonly finding: GraphFinding }
  | { readonly type: 'context'; readonly context: EvaluationContext };

/**
 * Engine-observed coverage counters (FoundationDB style): incremented when the
 * code path for a protocol edge case actually runs.
 */
export const COVERAGE_POINTS = [
  'duplicate_event',
  'notification_no_new_work',
  'gap',
  'implicit_change',
  'unverified_since_barrier',
  'pid_reuse',
  'restart',
  'early_cutoff',
  'unrelated_change',
  'transition',
  'unknown_attribution',
  'undeclared_dependencies',
  'out_of_order',
] as const;
export type CoveragePoint = (typeof COVERAGE_POINTS)[number];

export interface GraphStats {
  inputs: number;
  observations_recomputed: number;
  findings_recomputed: number;
  /** Events and observations read while rebuilding connection timelines. */
  timeline_items: number;
}

/**
 * `incremental`: after each input, recompute only the reverse-dependency
 * closure of what changed. `full`: rebuild every timeline and recompute every
 * view after each input. `full` is the recomputation comparator for the
 * fleet-size ablation; it reaches the same views by construction.
 */
export type Maintenance = 'incremental' | 'full';

export type EvidenceGraphOptions = Partial<GraphOptions> & { readonly maintenance?: Maintenance };

export interface FullRecomputation {
  readonly observations: ReadonlyMap<string, ObservationView>;
  readonly findings: ReadonlyMap<string, FindingView>;
}

function push<K, V>(map: Map<K, V[]>, key: K, value: V): void {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}

function add<K, V>(map: Map<K, Set<V>>, key: K, value: V): void {
  const set = map.get(key);
  if (set) set.add(value);
  else map.set(key, new Set([value]));
}

export class EvidenceGraph implements GraphView {
  readonly options: GraphOptions;
  readonly maintenance: Maintenance;
  context: EvaluationContext = {};
  readonly stats: GraphStats = {
    inputs: 0,
    observations_recomputed: 0,
    findings_recomputed: 0,
    timeline_items: 0,
  };
  readonly coverage = new Map<CoveragePoint, number>();

  private readonly log: GraphInput[] = [];
  private readonly events = new Map<string, RuntimeEvent>();
  private readonly eventsByConn = new Map<string, RuntimeEvent[]>();
  private readonly store = new Map<string, FleetObservation>();
  private readonly obsByConn = new Map<string, FleetObservation[]>();
  private readonly revalidatesOf = new Map<string, string>();
  private readonly successors = new Map<string, string[]>();
  private readonly timelines = new Map<string, ConnectionTimeline>();
  private readonly dependents = new Map<string, Set<string>>();
  private readonly findingsByCited = new Map<string, Set<string>>();
  private readonly findingStore = new Map<string, GraphFinding>();
  private readonly obsViews = new Map<string, ObservationView>();
  private readonly findingViews = new Map<string, FindingView>();
  private readonly lastSeenMs = new Map<string, number>();
  private readonly noticeLog: InvalidationNotice[] = [];

  constructor(options: EvidenceGraphOptions = {}) {
    this.options = {
      reader: options.reader ?? defaultDimensionReader,
      checker: options.checker ?? NO_RULE_CHECKER,
      ...(options.mutant !== undefined ? { mutant: options.mutant } : {}),
      ...(options.attribution !== undefined ? { attribution: options.attribution } : {}),
    };
    this.maintenance = options.maintenance ?? 'incremental';
  }

  static fromLog(inputs: readonly GraphInput[], options: EvidenceGraphOptions = {}): EvidenceGraph {
    const g = new EvidenceGraph(options);
    for (const input of inputs) g.ingest(input);
    return g;
  }

  // --- GraphView ----------------------------------------------------------

  observation(id: string): FleetObservation | undefined {
    return this.store.get(id);
  }

  timeline(connectionId: string): ConnectionTimeline | undefined {
    return this.timelines.get(connectionId);
  }

  revalidated(id: string): string | null {
    return this.revalidatesOf.get(id) ?? null;
  }

  resolve(id: string): string {
    let current = id;
    const seen = new Set<string>([id]);
    for (;;) {
      const next = (this.successors.get(current) ?? [])
        .map((s) => this.store.get(s))
        .filter((o): o is FleetObservation => o !== undefined)
        .sort(
          (a, b) =>
            b.monotonic_time.request_ms - a.monotonic_time.request_ms ||
            (a.observation_id < b.observation_id ? 1 : -1),
        )[0];
      if (!next || seen.has(next.observation_id)) return current;
      seen.add(next.observation_id);
      current = next.observation_id;
    }
  }

  // --- reads --------------------------------------------------------------

  get inputs(): readonly GraphInput[] {
    return this.log;
  }

  get notices(): readonly InvalidationNotice[] {
    return this.noticeLog;
  }

  observations(): FleetObservation[] {
    return [...this.store.values()];
  }

  findings(): GraphFinding[] {
    return [...this.findingStore.values()];
  }

  finding(id: string): GraphFinding | undefined {
    return this.findingStore.get(id);
  }

  observationState(id: string): ObservationView | undefined {
    return this.obsViews.get(id);
  }

  findingState(id: string): FindingView | undefined {
    return this.findingViews.get(id);
  }

  /** The engine's own count of observed changes per dimension (diagnostics; not a producer stamp). */
  latestRevisions(connectionId: string): Record<Dimension, number> {
    const tl = this.timelines.get(connectionId);
    const out = { process: 0, handshake: 0, catalog: 0, boundary: 0 };
    for (const d of DIMENSIONS) out[d] = tl?.changes[d].length ?? 0;
    return out;
  }

  // --- ingestion ----------------------------------------------------------

  ingest(input: GraphInput): InvalidationNotice[] {
    this.log.push(input);
    this.stats.inputs += 1;
    const dirtyObs = new Set<string>();
    const dirtyFindings = new Set<string>();
    let cause: string;
    let changedDimensions = 0;
    switch (input.type) {
      case 'event': {
        const e = input.event;
        cause = e.event_id;
        if (this.events.has(e.event_id)) {
          this.hit('duplicate_event');
          return [];
        }
        this.events.set(e.event_id, e);
        push(this.eventsByConn, e.connection_id, e);
        this.noteTime(e.connection_id, e.at_ms);
        if (e.kind === 'gap') this.hit('gap');
        if (e.kind === 'spawn') this.notePidReuse(e);
        const changed = this.rebuild(e.connection_id);
        if (e.kind !== 'channels') changedDimensions = changed.length;
        for (const d of changed) this.dirtyDependents(e.connection_id, d, dirtyObs);
        if (e.kind === 'notification' && changed.length > 0) {
          const deps = [...(this.dependents.get(depKey(e.connection_id, e.dimension)) ?? [])];
          const alreadyStale = deps.every((id) => {
            const v = this.obsViews.get(id);
            return v !== undefined && v.state !== 'Current';
          });
          if (deps.length > 0 && alreadyStale) this.hit('notification_no_new_work');
        }
        break;
      }
      case 'observation': {
        const o = input.observation;
        cause = o.observation_id;
        if (this.store.has(o.observation_id)) {
          this.hit('duplicate_event');
          return [];
        }
        this.store.set(o.observation_id, o);
        push(this.obsByConn, o.connection_id, o);
        this.noteTime(o.connection_id, o.monotonic_time.request_ms);
        if (!o.dependencies.declared) this.hit('undeclared_dependencies');
        if (input.revalidates !== undefined) {
          this.revalidatesOf.set(o.observation_id, input.revalidates);
          push(this.successors, input.revalidates, o.observation_id);
        }
        for (const p of graphPreconditions(o, this.options.mutant, this.options.attribution)) {
          add(this.dependents, depKey(p.connection_id, p.dimension), o.observation_id);
        }
        dirtyObs.add(o.observation_id);
        for (const d of this.rebuild(o.connection_id)) {
          this.dirtyDependents(o.connection_id, d, dirtyObs);
        }
        this.dirtyFindingsOf(o.observation_id, dirtyFindings);
        break;
      }
      case 'finding': {
        const f = input.finding;
        cause = f.finding_id;
        this.findingStore.set(f.finding_id, f);
        for (const id of f.evidence) add(this.findingsByCited, id, f.finding_id);
        dirtyFindings.add(f.finding_id);
        break;
      }
      case 'context': {
        cause = 'context';
        this.context = input.context;
        for (const id of this.store.keys()) dirtyObs.add(id);
        break;
      }
    }
    if (this.maintenance === 'full') {
      for (const c of new Set([...this.eventsByConn.keys(), ...this.obsByConn.keys()])) {
        this.rebuild(c);
      }
      for (const id of this.store.keys()) dirtyObs.add(id);
      for (const id of this.findingStore.keys()) dirtyFindings.add(id);
    }
    const notices = this.recompute(dirtyObs, dirtyFindings, cause);
    if (changedDimensions > 0 && this.findingStore.size > 0 && dirtyFindings.size === 0) {
      this.hit('unrelated_change');
    }
    return notices;
  }

  private hit(point: CoveragePoint): void {
    this.coverage.set(point, (this.coverage.get(point) ?? 0) + 1);
  }

  private noteTime(connectionId: string, ms: number): void {
    const last = this.lastSeenMs.get(connectionId);
    if (last !== undefined && ms < last) this.hit('out_of_order');
    else this.lastSeenMs.set(connectionId, ms);
  }

  private notePidReuse(e: Extract<RuntimeEvent, { server_instance_id: string }>): void {
    this.hit('restart');
    const earlier = (this.eventsByConn.get(e.connection_id) ?? []).filter(
      (x) => x.kind === 'spawn' && x.event_id !== e.event_id,
    ) as Extract<RuntimeEvent, { server_instance_id: string }>[];
    if (
      earlier.some(
        (x) =>
          pidOf(x.server_instance_id) === pidOf(e.server_instance_id) &&
          x.server_instance_id !== e.server_instance_id,
      )
    ) {
      this.hit('pid_reuse');
    }
  }

  /** Rebuilds one connection's timeline; returns the dimensions whose signature changed. */
  private rebuild(connectionId: string): Dimension[] {
    const before = this.timelines.get(connectionId);
    const events = this.eventsByConn.get(connectionId) ?? [];
    const observations = this.obsByConn.get(connectionId) ?? [];
    this.stats.timeline_items += events.length + observations.length;
    const after = buildConnectionTimeline(connectionId, events, observations, this.options);
    this.timelines.set(connectionId, after);
    const implicitBefore = before
      ? DIMENSIONS.reduce(
          (n, d) => n + before.changes[d].filter((c) => c.source === 'implicit').length,
          0,
        )
      : 0;
    const implicitAfter = DIMENSIONS.reduce(
      (n, d) => n + after.changes[d].filter((c) => c.source === 'implicit').length,
      0,
    );
    if (implicitAfter > implicitBefore) this.hit('implicit_change');
    return DIMENSIONS.filter(
      (d) => !before || timelineSignature(before, d) !== timelineSignature(after, d),
    );
  }

  private dirtyDependents(connectionId: string, d: Dimension, out: Set<string>): void {
    for (const id of this.dependents.get(depKey(connectionId, d)) ?? []) out.add(id);
  }

  /** Findings that cite this observation or any observation it revalidates, transitively. */
  private dirtyFindingsOf(id: string, out: Set<string>): void {
    let current: string | undefined = id;
    const seen = new Set<string>();
    while (current !== undefined && !seen.has(current)) {
      seen.add(current);
      for (const f of this.findingsByCited.get(current) ?? []) out.add(f);
      current = this.revalidatesOf.get(current);
    }
  }

  private recompute(
    dirtyObs: Set<string>,
    dirtyFindings: Set<string>,
    cause: string,
  ): InvalidationNotice[] {
    for (const id of dirtyObs) {
      const o = this.store.get(id);
      if (!o) continue;
      this.stats.observations_recomputed += 1;
      const prev = this.obsViews.get(id);
      const next = observationView(this, o);
      this.obsViews.set(id, next);
      if (next.reasons.includes('transition')) this.hit('transition');
      if (next.reasons.includes('unverified_since_barrier')) this.hit('unverified_since_barrier');
      if (prev === undefined || viewKey(prev) !== viewKey(next)) {
        if (this.options.mutant !== 'skip_dirty_findings' || prev === undefined) {
          this.dirtyFindingsOf(id, dirtyFindings);
        }
      }
    }
    const notices: InvalidationNotice[] = [];
    for (const id of [...dirtyFindings].sort()) {
      const f = this.findingStore.get(id);
      if (!f) continue;
      this.stats.findings_recomputed += 1;
      const prev = this.findingViews.get(id);
      const next = findingView(this, f, (o) => this.cachedObsView(o));
      this.findingViews.set(id, next);
      if (next.early_cutoff) this.hit('early_cutoff');
      if (next.reasons.includes('unknown_attribution')) this.hit('unknown_attribution');
      if (prev === undefined || prev.state !== next.state) {
        const notice: InvalidationNotice = {
          seq: this.noticeLog.length + 1,
          finding_id: id,
          from: prev?.state ?? null,
          to: next.state,
          reasons: next.reasons,
          cause,
        };
        this.noticeLog.push(notice);
        if (prev !== undefined) notices.push(notice);
      }
    }
    return notices;
  }

  private cachedObsView(o: FleetObservation): ObservationView {
    const cached = this.obsViews.get(o.observation_id);
    if (cached) return cached;
    const v = observationView(this, o);
    this.obsViews.set(o.observation_id, v);
    return v;
  }

  // --- FD-G04 ---------------------------------------------------------------

  /** Every view recomputed from scratch over the same store, with no cache. */
  fullRecomputation(): FullRecomputation {
    const timelines = new Map<string, ConnectionTimeline>();
    const connections = new Set([...this.eventsByConn.keys(), ...this.obsByConn.keys()]);
    for (const c of connections) {
      timelines.set(
        c,
        buildConnectionTimeline(
          c,
          this.eventsByConn.get(c) ?? [],
          this.obsByConn.get(c) ?? [],
          this.options,
        ),
      );
    }
    const fresh: GraphView = {
      observation: (id) => this.store.get(id),
      timeline: (c) => timelines.get(c),
      resolve: (id) => this.resolve(id),
      revalidated: (id) => this.revalidated(id),
      context: this.context,
      options: this.options,
    };
    const observations = new Map<string, ObservationView>();
    for (const o of this.store.values()) {
      observations.set(o.observation_id, observationView(fresh, o));
    }
    const findings = new Map<string, FindingView>();
    for (const f of this.findingStore.values()) {
      findings.set(
        f.finding_id,
        findingView(fresh, f, (o) => observations.get(o.observation_id)!),
      );
    }
    return { observations, findings };
  }

  /** Differences between the incrementally maintained views and full recomputation. */
  differencesFromFullRecomputation(): string[] {
    const full = this.fullRecomputation();
    const diffs: string[] = [];
    for (const [id, v] of full.observations) {
      const mine = this.obsViews.get(id);
      if (!mine || viewKey(mine) !== viewKey(v)) diffs.push(`observation ${id}`);
    }
    for (const [id, v] of full.findings) {
      const mine = this.findingViews.get(id);
      if (!mine || viewKey(mine) !== viewKey(v)) diffs.push(`finding ${id}`);
    }
    return diffs;
  }
}
