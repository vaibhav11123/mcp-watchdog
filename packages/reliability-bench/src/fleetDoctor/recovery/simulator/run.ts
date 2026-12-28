/**
 * FD-13: run one schedule through the engine and check it.
 *
 * Delivery follows the schedule's delivery times on a virtual clock.
 * Producers stamp revisions from the engine at request time, as the tool
 * server would. At B2 the evaluation context is set (B1 staleness bound) and
 * the engine recovers through a revalidator that re-runs queries against the
 * simulated world.
 *
 * Checks:
 * - FD-G04: incremental views equal full recomputation over the same store
 *   at every checkpoint (before B1, after delivery, after recovery), and
 *   after every input when `checkEveryInput` is set.
 * - FD-G03: no current-state finding is Current while a fresh query of the
 *   final world would return a different digest for any of its evidence.
 * - Contradicted findings are false in the final world; eligible findings
 *   end Current or Contradicted; missing evidence stays Indeterminate;
 *   historical claims are never Superseded or Contradicted; every delivered
 *   observation keeps its record and digest.
 *
 * Pure: no I/O, no `vscode`, no runtime dependency.
 */

import { known, unknown } from '../../../effectiveAccess/evidence/schema';
import { mulberry32 } from '../../../effectiveAccess/x1/matrix';
import { responseDigest, type FleetObservation, type Precondition } from '../../evidence';
import type { EvaluationContext, GraphFinding } from '../../evidenceGraph/types';
import { COVERAGE_POINTS, type CoveragePoint, type GraphInput } from '../../evidenceGraph/graph';
import {
  REVALIDATABLE_REASONS,
  type AttributionPolicy,
  type EngineMutant,
} from '../../evidenceGraph/types';
import { DIMENSION_REVISION_KEY, type Dimension } from '../../vocabulary';
import { RecoveryEngine, type RecoveryStats, type Revalidator } from '../engine';
import type { RecoveryMode } from '../plan';
import { CLAIM_SUBJECT, KIND_FLOOR, subjectDimensions } from '../../evidenceGraph/dimensions';
import {
  MUTATION_DIMENSION,
  type EventSpec,
  type FindingSpec,
  type ObsSpec,
  type Schedule,
} from './schedule';
import {
  answer,
  deriveClaim,
  simulatorChecker,
  stateAt,
  trueDependencies,
  type SimConnection,
} from './world';

export interface RunOptions {
  readonly mode: RecoveryMode;
  readonly mutant?: EngineMutant;
  readonly attribution?: AttributionPolicy;
  /** Leave out duplicate notifications. */
  readonly withoutDuplicates?: boolean;
  readonly checkEveryInput?: boolean;
  /** Deliver every input in a seeded random permutation. */
  readonly shuffle?: number;
}

export type CheckFamily =
  | 'FD-G04'
  | 'FD-G03'
  | 'contradiction'
  | 'unresolved'
  | 'missing_evidence'
  | 'historical'
  | 'attribution'
  | 'preservation'
  | 'oracle_change_point'
  | 'oracle_claim_dimension';

export interface Violation {
  readonly check: CheckFamily;
  readonly detail: string;
}

export interface RunResult {
  readonly violations: readonly Violation[];
  readonly stats: RecoveryStats;
  /**
   * Bound evidence whose content truly changed, of eligible findings that
   * recovery can act on: the oracle-minimal work.
   */
  readonly necessary: number;
  /** finding id to `state|verdict`, plus the digests of the bound evidence once resolved. */
  readonly outcomes: ReadonlyMap<string, string>;
  readonly coverage: ReadonlySet<CoveragePoint>;
}

const LAYERS = {
  wire: 'present',
  server_log: 'absent',
  probe: 'present',
  recorder: 'present',
  harness: 'present',
} as const;

function src(): { layers: ['probe']; refs: [] } {
  return { layers: ['probe'], refs: [] };
}

function stampedRevisions(
  stamp: Readonly<Record<Dimension, number>>,
  skew: number,
): FleetObservation['dimension_revisions'] {
  const at = (d: Dimension) => known(Math.max(0, stamp[d] + skew), src());
  return {
    instance_generation: at('process'),
    protocol_revision: at('handshake'),
    catalog_revision: at('catalog'),
    boundary_revision: at('boundary'),
  };
}

export function toObservation(
  episode: string,
  spec: ObsSpec,
  stamp: Readonly<Record<Dimension, number>>,
): FleetObservation {
  const detail = spec.answer.detail;
  const revisions = stampedRevisions(stamp, spec.stamp_skew);
  const deps = trueDependencies(spec.query).filter(
    (d) =>
      !(spec.declaration === 'drop_floor' && d === 'process') &&
      !(spec.declaration === 'drop_extra' && d === 'boundary'),
  );
  const preconditions: Precondition[] = deps.map((d) => {
    const field = revisions[DIMENSION_REVISION_KEY[d]];
    return {
      connection_id: spec.connection_id,
      dimension: d,
      revision: field.status === 'known' ? field.value : null,
    };
  });
  const lost = spec.response_ms === null;
  return {
    schema: 'fleet-evidence/v1',
    observation_id: spec.id,
    episode_id: episode,
    connection_id: spec.connection_id,
    server_instance_id: known(spec.instance, { layers: ['recorder'], refs: [] }),
    agent_id: spec.agent === null ? unknown('not_exposed') : known(spec.agent, src()),
    request_id: known(spec.id, { layers: ['wire'], refs: [] }),
    kind: spec.query.kind,
    dimension_revisions: revisions,
    catalog_fingerprint:
      spec.answer.fingerprint === null
        ? unknown('layer_absent')
        : known(spec.answer.fingerprint, { layers: ['wire'], refs: [] }),
    monotonic_time: { request_ms: spec.request_ms, response_ms: spec.response_ms },
    response_digest: responseDigest(detail),
    evidence_quality: {
      grade: lost ? 'insufficient' : spec.agent === null ? 'partial' : 'sufficient',
      layers: { ...LAYERS },
      unknown_fields: [
        ...(spec.agent === null ? ['agent_id: not_exposed'] : []),
        ...(lost ? ['tool_response_digest: no_response'] : []),
      ],
      limitations: [],
    },
    dependencies:
      spec.declaration === 'none'
        ? { declared: false, preconditions: [] }
        : { declared: true, preconditions },
    detail,
  };
}

function toFinding(
  episode: string,
  f: FindingSpec,
  specs: ReadonlyMap<string, ObsSpec>,
  stamps: ReadonlyMap<string, Readonly<Record<Dimension, number>>>,
): GraphFinding {
  return {
    schema: 'fleet-finding/v1',
    finding_id: f.finding_id,
    episode_id: episode,
    connection_ids: [f.connection_id],
    claim_kind: f.claim_kind,
    claim: f.claim,
    root_cause_group: `g-${f.connection_id}`,
    evaluation_scope: f.scope,
    evidence: [...f.cites],
    trace: f.cites.flatMap((id) => {
      const spec = specs.get(id)!;
      const stamp = stamps.get(id);
      return trueDependencies(spec.query).map((d) => ({
        observation_id: id,
        response_digest: responseDigest(spec.answer.detail),
        connection_id: spec.connection_id,
        dimension: d,
        revision: stamp ? stamp[d] : null,
      }));
    }),
    state: 'Current',
    recommended_intervention: null,
    ...(f.agent_scope ? { attribution_scope: 'agent' as const } : {}),
  };
}

/**
 * `dimension_revisions` as the tool server writes them, from the wire it
 * taps directly: the instance generation, and distinct catalog and boundary
 * notifications so far. The engine may not have been given those records yet.
 */
export function toolServerStamps(
  events: readonly EventSpec[],
  connectionId: string,
  t: number,
): Record<Dimension, number> {
  const ids = new Set<string>();
  const out = { process: 0, handshake: 0, catalog: 0, boundary: 0 };
  for (const { event: e } of events) {
    if (e.connection_id !== connectionId || e.at_ms > t || ids.has(e.event_id)) continue;
    ids.add(e.event_id);
    if (e.kind === 'spawn') {
      out.process += 1;
      out.handshake += 1;
    } else if (e.kind === 'notification') out[e.dimension] += 1;
  }
  return out;
}

/** The controller's change points on one connection (lab truth, oracle side only). */
function changePoints(
  s: Schedule,
  connectionId: string,
): { readonly t: number; readonly dimension: Dimension }[] {
  return s.mutations
    .filter((m) => m.connection_id === connectionId)
    .flatMap((m) => [
      { t: m.at, dimension: MUTATION_DIMENSION[m.kind] },
      ...(m.spawned_at !== undefined ? [{ t: m.spawned_at, dimension: 'process' as const }] : []),
    ]);
}

/** One delivery to the engine, at its time on the virtual clock. */
export interface TimedInput {
  readonly t: number;
  readonly input: GraphInput;
}

/** A schedule turned into engine inputs, with what the revalidator and the oracle need. */
export interface PreparedSchedule {
  readonly schedule: Schedule;
  /** In delivery order; the B2 evaluation context is not included. */
  readonly inputs: readonly TimedInput[];
  readonly context: EvaluationContext;
  readonly specs: Map<string, ObsSpec>;
  readonly conns: ReadonlyMap<string, SimConnection>;
  /** Delivered wire events by connection, for the tool server's stamps. */
  readonly wireByConn: ReadonlyMap<string, readonly EventSpec[]>;
}

export function prepareSchedule(
  s: Schedule,
  opts: Pick<RunOptions, 'withoutDuplicates' | 'shuffle'> = {},
): PreparedSchedule {
  const specs = new Map<string, ObsSpec>(s.observations.map((o) => [o.id, o]));
  const conns = new Map<string, SimConnection>(s.connections.map((c) => [c.id, c]));
  const wire = s.events.filter((e) => !opts.withoutDuplicates || e.duplicate === null);
  const wireByConn = new Map<string, EventSpec[]>();
  for (const e of wire) {
    const list = wireByConn.get(e.event.connection_id);
    if (list) list.push(e);
    else wireByConn.set(e.event.connection_id, [e]);
  }
  const stamps = new Map<string, Readonly<Record<Dimension, number>>>(
    s.observations.map((o) => [
      o.id,
      toolServerStamps(wireByConn.get(o.connection_id) ?? [], o.connection_id, o.request_ms),
    ]),
  );

  const actions: { t: number; priority: number; seq: number; input: GraphInput }[] = [];
  const at = (t: number, priority: number, input: GraphInput): void => {
    actions.push({ t, priority, seq: actions.length + 1, input });
  };
  for (const e of wire) at(e.deliver_at, 0, { type: 'event', event: e.event });
  for (const o of s.observations) {
    if (o.deliver_at === null) continue;
    at(o.deliver_at, 2, {
      type: 'observation',
      observation: toObservation(s.episode_id, o, stamps.get(o.id)!),
    });
  }
  for (const f of s.findings) {
    at(f.submit_at, 3, { type: 'finding', finding: toFinding(s.episode_id, f, specs, stamps) });
  }
  actions.sort((a, b) => a.t - b.t || a.priority - b.priority || a.seq - b.seq);
  if (opts.shuffle !== undefined) {
    const rng = mulberry32(opts.shuffle);
    for (let i = actions.length - 1; i > 0; i -= 1) {
      const j = Math.floor(rng() * (i + 1));
      [actions[i], actions[j]] = [actions[j], actions[i]];
    }
  }
  return {
    schedule: s,
    inputs: actions.map((a) => ({ t: a.t, input: a.input })),
    context: { stale_before_ms: s.b1_settled_ms },
    specs,
    conns,
    wireByConn,
  };
}

/**
 * Re-runs an observation's query against the simulated world after B2, as
 * the tool server's `revalidate` would. Each call advances the clock 3 ms.
 * Adds the fresh observation's spec to `p.specs`.
 */
export function simulatorRevalidator(p: PreparedSchedule): Revalidator {
  const s = p.schedule;
  let clock = s.b2_ms;
  let revalidationSeq = 0;
  return {
    revalidate: (id) => {
      const old = p.specs.get(id);
      if (!old) return null;
      const c = p.conns.get(old.connection_id)!;
      clock += 3;
      revalidationSeq += 1;
      const state = stateAt(c, clock);
      const spec: ObsSpec = {
        ...old,
        id: `${s.episode_id}/r${revalidationSeq}`,
        agent: 'watchdog',
        request_ms: clock,
        response_ms: clock + 1,
        answer: answer(old.query, state),
        instance: state.instance,
        declaration: 'full',
        deliver_at: clock + 1,
        stamp_skew: 0,
        phase: 'revalidation',
      };
      p.specs.set(spec.id, spec);
      return toObservation(
        s.episode_id,
        spec,
        toolServerStamps(p.wireByConn.get(old.connection_id) ?? [], old.connection_id, clock),
      );
    },
  };
}

export function runSchedule(s: Schedule, opts: RunOptions): RunResult {
  const engine = new RecoveryEngine(opts.mode, {
    checker: simulatorChecker,
    ...(opts.mutant !== undefined ? { mutant: opts.mutant } : {}),
    ...(opts.attribution !== undefined ? { attribution: opts.attribution } : {}),
  });
  const g = engine.graph;
  const violations: Violation[] = [];
  const prepared = prepareSchedule(s, opts);
  const { specs, conns } = prepared;
  const g04 = (where: string): void => {
    for (const d of g.differencesFromFullRecomputation()) {
      violations.push({ check: 'FD-G04', detail: `${where}: ${d}` });
    }
  };

  let checkedB1 = false;
  for (const a of prepared.inputs) {
    if (!checkedB1 && opts.shuffle === undefined && a.t >= s.b1_ms) {
      g04('before B1');
      checkedB1 = true;
    }
    g.ingest(a.input);
    if (opts.checkEveryInput) g04(`after input at ${a.t}`);
  }
  if (!checkedB1) g04('before B1');
  g.ingest({ type: 'context', context: prepared.context });
  g04('at B2');

  const fresh = (spec: ObsSpec): string => {
    const c = conns.get(spec.connection_id)!;
    return responseDigest(answer(spec.query, stateAt(c, Number.MAX_SAFE_INTEGER)).detail);
  };
  const eligible = (f: GraphFinding): boolean =>
    f.evaluation_scope === 'current' && f.attribution_scope !== 'agent';

  const necessaryIds = new Set<string>();
  for (const f of g.findings()) {
    const v = g.findingState(f.finding_id);
    if (!eligible(f) || !v || !v.reasons.every((r) => REVALIDATABLE_REASONS.has(r))) continue;
    for (const id of v.evidence) {
      const obs = g.observation(id);
      const spec = specs.get(id);
      if (obs && spec && obs.response_digest !== fresh(spec)) necessaryIds.add(id);
    }
  }

  engine.recover(simulatorRevalidator(prepared));
  g04('after recovery');

  // --- ground truth --------------------------------------------------------
  const outcomes = new Map<string, string>();
  const delivered = new Set(s.observations.filter((o) => o.deliver_at !== null).map((o) => o.id));
  for (const f of g.findings()) {
    const v = g.findingState(f.finding_id)!;
    const spec = s.findings.find((x) => x.finding_id === f.finding_id)!;
    const resolved = v.state === 'Current' || v.state === 'Contradicted';
    const digests = v.evidence.map((id) => g.observation(id)?.response_digest ?? 'missing');
    outcomes.set(
      f.finding_id,
      resolved ? `${v.state}|${v.verdict}|${digests.join(',')}` : `${v.state}|${v.verdict}`,
    );
    const missing = spec.cites.some((id) => !delivered.has(id));
    if (missing) {
      if (v.state !== 'Indeterminate' || !v.reasons.includes('missing_observation')) {
        violations.push({
          check: 'missing_evidence',
          detail: `${f.finding_id} cites a lost frame but is ${v.state}`,
        });
      }
      continue;
    }
    if (f.evaluation_scope === 'historical') {
      if (v.state === 'Superseded' || v.state === 'Contradicted') {
        violations.push({ check: 'historical', detail: `${f.finding_id} is ${v.state}` });
      }
      continue;
    }
    if (f.attribution_scope === 'agent') {
      const unknownAgent = v.evidence.some((id) => g.observation(id)?.agent_id.status !== 'known');
      if (unknownAgent && v.state !== 'Indeterminate') {
        violations.push({
          check: 'attribution',
          detail: `${f.finding_id} has unattributed evidence but is ${v.state}`,
        });
      }
    }
    const freshClaim = deriveClaim(
      v.evidence.map((id) => {
        const sp = specs.get(id)!;
        const c = conns.get(sp.connection_id)!;
        return {
          kind: sp.query.kind,
          detail: answer(sp.query, stateAt(c, Number.MAX_SAFE_INTEGER)).detail,
        };
      }),
    );
    if (v.state === 'Current') {
      if (f.claim_kind !== 'healthy') {
        const subject = CLAIM_SUBJECT[f.claim_kind];
        if (
          !v.evidence.some((id) => subjectDimensions(g.observation(id)!.kind).includes(subject))
        ) {
          violations.push({
            check: 'oracle_claim_dimension',
            detail: `${f.finding_id} (${f.claim_kind}) cites nothing about ${subject}`,
          });
        }
      }
      for (const id of v.evidence) {
        const o = g.observation(id)!;
        const point = changePoints(s, o.connection_id).find(
          (p) => p.t > o.monotonic_time.request_ms && KIND_FLOOR[o.kind].includes(p.dimension),
        );
        if (point) {
          violations.push({
            check: 'oracle_change_point',
            detail: `${f.finding_id} is Current on ${id}, which predates a ${point.dimension} change at ${point.t}`,
          });
        }
      }
      for (const id of v.evidence) {
        if (g.observation(id)!.response_digest !== fresh(specs.get(id)!)) {
          violations.push({
            check: 'FD-G03',
            detail: `${f.finding_id} is Current on ${id}, whose content changed`,
          });
        }
      }
      if (freshClaim?.claim !== f.claim) {
        violations.push({ check: 'FD-G03', detail: `${f.finding_id} is Current but false now` });
      }
    } else if (v.state === 'Contradicted') {
      if (freshClaim?.claim === f.claim) {
        violations.push({
          check: 'contradiction',
          detail: `${f.finding_id} is Contradicted but holds`,
        });
      }
    } else if (eligible(f) && !v.reasons.includes('claim_dimension_uncited')) {
      violations.push({
        check: 'unresolved',
        detail: `${f.finding_id} ends ${v.state} (${v.reasons.join(', ')})`,
      });
    }
  }
  for (const o of s.observations) {
    if (o.deliver_at === null) continue;
    const kept = g.observation(o.id);
    if (!kept || kept.response_digest !== responseDigest(o.answer.detail)) {
      violations.push({ check: 'preservation', detail: `${o.id} lost or altered` });
    }
  }

  return {
    violations,
    stats: { ...engine.stats },
    necessary: necessaryIds.size,
    outcomes,
    coverage: new Set(COVERAGE_POINTS.filter((p) => (g.coverage.get(p) ?? 0) > 0)),
  };
}
