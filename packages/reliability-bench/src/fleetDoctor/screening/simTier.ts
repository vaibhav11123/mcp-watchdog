/**
 * Tier 1: deterministic simulation, the cheapest correctness filter. Each
 * FD-13 schedule runs through the evidence engine under one engine
 * configuration (dedup variant, recovery mode, engine mutant), checked by the
 * FD-13 checker (`runSchedule`: FD-G03, FD-G04 and the oracle checks). On top
 * of those checks this tier verifies:
 *
 * - dedup: a call served by an earlier observation must have the content a
 *   fresh call would have returned (`stale_reuse`);
 * - compression: every compact view must verify against its record, and
 *   every finding's claim must re-derive from the views of its evidence
 *   (`compression_integrity`, `claim_invariance`), for the safe and the
 *   lossy view;
 * - the recovery profile this module records (requests, demand, rounds) must
 *   agree with the checker's own run (`profile_mismatch`).
 *
 * It also records the work a cost model needs: calls per phase with evidence
 * token sizes (full record and compact view), findings, and recovery work.
 *
 * Pure: no I/O, no `vscode`, no runtime dependency.
 */

import { responseDigest, type FleetObservation } from '../evidence';
import type { GraphFinding } from '../evidenceGraph/types';
import { REVALIDATABLE_REASONS } from '../evidenceGraph/types';
import { RecoveryEngine } from '../recovery/engine';
import {
  answer,
  deriveClaim,
  generateSchedule,
  runSchedule,
  simulatorChecker,
  stateAt,
  toObservation,
  toolServerStamps,
  trueDependencies,
  type FindingSpec,
  type ObsSpec,
  type Schedule,
  type SimConnection,
} from '../recovery/simulator';
import type { Dimension } from '../vocabulary';
import type { DedupVariant, EngineKey } from './candidate';
import {
  compactIntegrity,
  compactObservation,
  estimateTokens,
  type TokenRates,
} from './compression';
import { CALL_KINDS, type CallKind } from './costModel';

/** [connection index, call kind index, full-record tokens, compact-view tokens]. */
export type CallTuple = readonly [number, number, number, number];

export interface SimRecovery {
  /** Unique observations re-run (with dedup of shared evidence). */
  readonly revalidations: number;
  /** Re-runs requested per finding before coalescing: the work without dedup. */
  readonly demand: number;
  readonly early_cutoffs: number;
  readonly rounds: number;
  /** Oracle-minimal work: bound evidence whose content truly changed. */
  readonly necessary: number;
  /** Eligible findings the first plan round served. */
  readonly affected: number;
  /** Eligible findings Contradicted after recovery (need a corrected finding). */
  readonly contradicted: number;
  /** Eligible findings neither Current nor Contradicted after recovery. */
  readonly unresolved: number;
  /** Eligible current-state findings (what a broad restart re-derives). */
  readonly eligible: number;
  readonly fresh: readonly CallTuple[];
}

export interface ScheduleWork {
  readonly seed: number;
  readonly localized: boolean;
  readonly connections: number;
  readonly initial: readonly CallTuple[];
  readonly later: readonly CallTuple[];
  /** Calls served by an earlier observation instead of a new call. */
  readonly deduped: number;
  readonly findings: { readonly initial: number; readonly later: number };
  /** [initial, later] findings per connection index, for partitioning. */
  readonly findings_by_connection: readonly (readonly [number, number])[];
  readonly recovery: SimRecovery;
  readonly violations: Readonly<Record<string, number>>;
  readonly example: string | null;
  /** Integrity problems of the compact views (safe and lossy), including claim invariance. */
  readonly compression: { readonly safe: number; readonly lossy: number };
}

const KIND_INDEX = new Map<CallKind, number>(CALL_KINDS.map((k, i) => [k, i]));

function queryKey(o: ObsSpec): string {
  return `${o.connection_id}|${JSON.stringify(o.query)}`;
}

function windowOf(s: Schedule, t: number): number {
  return t < s.b1_ms ? 0 : t >= s.b1_settled_ms ? 2 : 1;
}

function agentSaw(c: SimConnection, o: ObsSpec): Record<string, unknown> {
  return o.response_ms === null
    ? answer(o.query, stateAt(c, o.request_ms)).detail
    : (o.answer.detail as Record<string, unknown>);
}

export interface DedupResult {
  readonly schedule: Schedule;
  readonly saved: number;
  readonly stale: readonly string[];
}

/**
 * `safe`: a call identical to an earlier one on the same connection, inside
 * the same barrier window (never the B1 transition window), is served by the
 * earlier delivered observation; findings cite that observation. A call still
 * in flight when the window closes is never served, and calls cited by an
 * agent-scoped finding are never served by another agent's call.
 *
 * `restamp` (negative control): a response cache keyed on connection and
 * query only. The served content keeps the later call's id, time and fresh
 * revision stamps.
 */
export function applyDedup(s: Schedule, variant: DedupVariant): DedupResult {
  if (variant === 'off') return { schedule: s, saved: 0, stale: [] };
  const conns = new Map(s.connections.map((c) => [c.id, c]));
  const ordered = [...s.observations].sort((a, b) => a.request_ms - b.request_ms);
  const agentCited = new Set(s.findings.filter((f) => f.agent_scope).flatMap((f) => f.cites));
  const stale: string[] = [];
  const alias = new Map<string, string>();
  const served = new Map<string, ObsSpec>();
  const first = new Map<string, ObsSpec>();
  const latest = new Map<string, ObsSpec>();
  for (const o of ordered) {
    const key = queryKey(o);
    if (variant === 'safe') {
      const w = windowOf(s, o.request_ms);
      const p = first.get(`${key}|${w}`);
      const sameWindow = windowOf(s, o.response_ms ?? o.request_ms) === w;
      if (p && w !== 1 && sameWindow && !agentCited.has(o.id)) {
        alias.set(o.id, p.id);
        if (
          o.response_ms !== null &&
          responseDigest(o.answer.detail) !== responseDigest(p.answer.detail)
        ) {
          stale.push(`${o.id} served by ${p.id}`);
        }
        continue;
      }
      if (
        o.response_ms !== null &&
        o.deliver_at !== null &&
        windowOf(s, o.response_ms) === w &&
        w !== 1
      ) {
        first.set(`${key}|${w}`, o);
      }
    } else {
      const p = latest.get(key);
      if (p && o.response_ms !== null) {
        const copy: ObsSpec = { ...o, answer: p.answer, instance: p.instance };
        served.set(o.id, copy);
        if (responseDigest(o.answer.detail) !== responseDigest(p.answer.detail)) {
          stale.push(`${o.id} served ${p.id}'s content`);
        }
      }
      if (o.response_ms !== null) latest.set(key, served.get(o.id) ?? o);
    }
  }
  const observations = s.observations
    .filter((o) => !alias.has(o.id))
    .map((o) => served.get(o.id) ?? o);
  const byId = new Map(observations.map((o) => [o.id, o]));
  const findings: FindingSpec[] = [];
  for (const f of s.findings) {
    const cites = [...new Set(f.cites.map((id) => alias.get(id) ?? id))];
    const touched = f.cites.some((id) => alias.has(id) || served.has(id));
    if (!touched) {
      findings.push(f);
      continue;
    }
    const c = conns.get(f.connection_id)!;
    const derived = deriveClaim(
      cites.map((id) => {
        const o = byId.get(id)!;
        return { kind: o.query.kind, detail: agentSaw(c, o) };
      }),
    );
    if (derived === null) continue;
    findings.push({ ...f, cites, ...derived });
  }
  return {
    schedule: { ...s, observations, findings },
    saved: alias.size + served.size,
    stale,
  };
}

function toFinding(
  s: Schedule,
  f: FindingSpec,
  specs: ReadonlyMap<string, ObsSpec>,
  stamps: ReadonlyMap<string, Readonly<Record<Dimension, number>>>,
): GraphFinding {
  return {
    schema: 'fleet-finding/v1',
    finding_id: f.finding_id,
    episode_id: s.episode_id,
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

function eligible(f: GraphFinding): boolean {
  return f.evaluation_scope === 'current' && f.attribution_scope !== 'agent';
}

interface Profile {
  readonly revalidations: number;
  readonly early_cutoffs: number;
  readonly rounds: number;
  readonly demand: number;
  readonly affected: number;
  readonly contradicted: number;
  readonly unresolved: number;
  readonly eligible: number;
  readonly fresh: FleetObservation[];
}

/**
 * The same delivery and recovery as the FD-13 checker's unshuffled run, with
 * the plan recorded per round. Its counts must equal the checker's.
 */
function profileRecovery(s: Schedule, key: EngineKey): Profile {
  const engine = new RecoveryEngine(key.recovery, {
    checker: simulatorChecker,
    ...(key.mutant !== null ? { mutant: key.mutant } : {}),
  });
  const g = engine.graph;
  const specs = new Map<string, ObsSpec>(s.observations.map((o) => [o.id, o]));
  const conns = new Map<string, SimConnection>(s.connections.map((c) => [c.id, c]));
  const stamps = new Map(
    s.observations.map((o) => [o.id, toolServerStamps(s.events, o.connection_id, o.request_ms)]),
  );
  const actions: { t: number; p: number; q: number; run: () => void }[] = [];
  let q = 0;
  const at = (t: number, p: number, run: () => void): void => {
    actions.push({ t, p, q: (q += 1), run });
  };
  for (const e of s.events) at(e.deliver_at, 0, () => g.ingest({ type: 'event', event: e.event }));
  for (const o of s.observations) {
    if (o.deliver_at === null) continue;
    at(o.deliver_at, 2, () =>
      g.ingest({
        type: 'observation',
        observation: toObservation(s.episode_id, o, stamps.get(o.id)!),
      }),
    );
  }
  for (const f of s.findings) {
    at(f.submit_at, 3, () =>
      g.ingest({ type: 'finding', finding: toFinding(s, f, specs, stamps) }),
    );
  }
  actions.sort((a, b) => a.t - b.t || a.p - b.p || a.q - b.q);
  for (const a of actions) a.run();
  g.ingest({ type: 'context', context: { stale_before_ms: s.b1_settled_ms } });

  let clock = s.b2_ms;
  let seq = 0;
  let demand = 0;
  let affected = 0;
  const fresh: FleetObservation[] = [];
  for (let round = 0; round < 4; round += 1) {
    const requests = engine.plan();
    if (requests.length === 0) break;
    engine.stats.rounds += 1;
    if (round === 0) affected = new Set(requests.flatMap((r) => r.findings)).size;
    for (const r of requests) {
      demand += r.findings.length;
      const old = specs.get(r.observation_id);
      let obs: FleetObservation | null = null;
      if (old) {
        const c = conns.get(old.connection_id)!;
        clock += 3;
        seq += 1;
        const state = stateAt(c, clock);
        const spec: ObsSpec = {
          ...old,
          id: `${s.episode_id}/r${seq}`,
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
        specs.set(spec.id, spec);
        obs = toObservation(
          s.episode_id,
          spec,
          toolServerStamps(s.events, old.connection_id, clock),
        );
        fresh.push(obs);
      }
      engine.accept(r, obs);
    }
  }
  let contradicted = 0;
  let unresolved = 0;
  let nEligible = 0;
  for (const f of g.findings()) {
    if (!eligible(f)) continue;
    nEligible += 1;
    const v = g.findingState(f.finding_id);
    if (!v) continue;
    if (v.state === 'Contradicted') contradicted += 1;
    else if (v.state !== 'Current' && v.reasons.every((r) => REVALIDATABLE_REASONS.has(r))) {
      unresolved += 1;
    }
  }
  return {
    revalidations: engine.stats.revalidations,
    early_cutoffs: engine.stats.early_cutoffs,
    rounds: engine.stats.rounds,
    demand,
    affected,
    contradicted,
    unresolved,
    eligible: nEligible,
    fresh,
  };
}

export function evaluateSchedule(seed: number, key: EngineKey, rates: TokenRates): ScheduleWork {
  const original = generateSchedule(seed);
  const dedup = applyDedup(original, key.dedup);
  const s = dedup.schedule;
  const checks = runSchedule(s, {
    mode: key.recovery,
    ...(key.mutant !== null ? { mutant: key.mutant } : {}),
  });
  const profile = profileRecovery(s, key);

  const violations: Record<string, number> = {};
  let example: string | null = null;
  const flag = (family: string, detail: string): void => {
    violations[family] = (violations[family] ?? 0) + 1;
    example ??= `seed ${seed} [${family}] ${detail}`;
  };
  for (const v of checks.violations) flag(v.check, v.detail);
  for (const d of dedup.stale) flag('stale_reuse', d);
  if (
    profile.revalidations !== checks.stats.revalidations ||
    profile.early_cutoffs !== checks.stats.early_cutoffs ||
    profile.rounds !== checks.stats.rounds
  ) {
    flag(
      'profile_mismatch',
      `profile ${profile.revalidations}/${profile.early_cutoffs}/${profile.rounds} vs checker ${checks.stats.revalidations}/${checks.stats.early_cutoffs}/${checks.stats.rounds}`,
    );
  }

  const connIndex = new Map(s.connections.map((c, i) => [c.id, i]));
  const conns = new Map(s.connections.map((c) => [c.id, c]));
  const observations = new Map<string, FleetObservation>();
  const tuple = (o: FleetObservation): CallTuple => [
    connIndex.get(o.connection_id)!,
    KIND_INDEX.get(o.kind as CallKind)!,
    estimateTokens(JSON.stringify(o), rates),
    estimateTokens(JSON.stringify(compactObservation(o, 'safe')), rates),
  ];
  const initial: CallTuple[] = [];
  const later: CallTuple[] = [];
  let safeProblems = 0;
  let lossyProblems = 0;
  for (const o of s.observations) {
    const obs = toObservation(
      s.episode_id,
      o,
      toolServerStamps(s.events, o.connection_id, o.request_ms),
    );
    observations.set(o.id, obs);
    (o.phase === 'initial' ? initial : later).push(tuple(obs));
    if (o.response_ms === null) continue;
    if (compactIntegrity(obs, compactObservation(obs, 'safe')).length > 0) safeProblems += 1;
    if (compactIntegrity(obs, compactObservation(obs, 'lossy')).length > 0) lossyProblems += 1;
  }
  const specs = new Map(s.observations.map((o) => [o.id, o]));
  const findingsByConn: [number, number][] = s.connections.map(() => [0, 0]);
  for (const f of s.findings) {
    findingsByConn[connIndex.get(f.connection_id)!][f.submit_at < s.b1_ms ? 0 : 1] += 1;
    if (f.cites.some((id) => specs.get(id)?.response_ms === null)) continue;
    const c = conns.get(f.connection_id)!;
    const full = deriveClaim(
      f.cites.map((id) => ({
        kind: specs.get(id)!.query.kind,
        detail: agentSaw(c, specs.get(id)!),
      })),
    );
    for (const variant of ['safe', 'lossy'] as const) {
      const viewClaim = deriveClaim(
        f.cites.map((id) => ({
          kind: specs.get(id)!.query.kind,
          detail: compactObservation(observations.get(id)!, variant).f,
        })),
      );
      if (viewClaim?.claim !== full?.claim) {
        if (variant === 'safe') safeProblems += 1;
        else lossyProblems += 1;
      }
    }
  }

  return {
    seed,
    localized: s.localized,
    connections: s.connections.length,
    initial,
    later,
    deduped: dedup.saved,
    findings: {
      initial: s.findings.filter((f) => f.submit_at < s.b1_ms).length,
      later: s.findings.filter((f) => f.submit_at >= s.b1_ms).length,
    },
    findings_by_connection: findingsByConn,
    recovery: {
      revalidations: profile.revalidations,
      demand: profile.demand,
      early_cutoffs: profile.early_cutoffs,
      rounds: profile.rounds,
      necessary: checks.necessary,
      affected: profile.affected,
      contradicted: profile.contradicted,
      unresolved: profile.unresolved,
      eligible: profile.eligible,
      fresh: profile.fresh.map(tuple),
    },
    violations,
    example,
    compression: { safe: safeProblems, lossy: lossyProblems },
  };
}

export function evaluateChunk(
  key: EngineKey,
  firstSeed: number,
  count: number,
  rates: TokenRates,
): ScheduleWork[] {
  const out: ScheduleWork[] = [];
  for (let i = 0; i < count; i += 1) out.push(evaluateSchedule(firstSeed + i, key, rates));
  return out;
}
