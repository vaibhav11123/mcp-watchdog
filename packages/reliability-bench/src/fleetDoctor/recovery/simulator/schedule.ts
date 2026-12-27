/**
 * FD-13 schedule generator: one seeded episode of the simulated fleet. It
 * fixes the world's history, every observation (query, timing, the instant it
 * read state, agent, declared dependencies, delivery time), every finding,
 * and every runtime event Watchdog would see, including the perturbations of
 * the signed edge cases: duplicate and missing notifications, restarts with
 * pid reuse, identical content after a change, unrelated changes, responses
 * in transition, unknown attribution, incomplete declarations and reordered
 * delivery. Same seed and options, same schedule.
 *
 * Phase barriers (protocol `phaseBarriers`): initial evidence before B1 at
 * 500 ms, mutations in the B1 window, evaluation at B2.
 *
 * Pure: no I/O, no `vscode`, no runtime dependency.
 */

import { mulberry32 } from '../../../effectiveAccess/x1/matrix';
import type { RuntimeEvent } from '../../evidenceGraph/types';
import type { ClaimKind, Dimension } from '../../vocabulary';
import {
  answer,
  deriveClaim,
  finalState,
  stateAt,
  type Answer,
  type ConnState,
  type Query,
  type SimConnection,
} from './world';

export interface ScheduleOptions {
  /** Every observation omits its dependency declaration. */
  readonly undeclared?: 'all';
  /** Declarations that are present but drop the process floor, or a file tool's boundary. */
  readonly dropDeclared?: 'floor' | 'extra';
  /** Producers stamp revisions off by one or two. */
  readonly wrongStamps?: boolean;
  /** Some recorded frames never reach Watchdog, and some responses are lost. */
  readonly missingFrames?: boolean;
  /** Every announced change loses its notification: with a recorder gap, or silently. */
  readonly notificationDrops?: 'gap' | 'silent';
  readonly reorder?: boolean;
  readonly duplicates?: boolean;
  readonly pidReuse?: boolean;
  /**
   * Restarts leave no exit, spawn or gap: Watchdog sees them only through the
   * instance id of later responses (a host it does not supervise).
   */
  readonly silentRestarts?: boolean;
  /** Every connection is observed again after the B1 window. */
  readonly observeAfter?: boolean;
  /** Filesystem servers only, each with a read into the shared directory; mutations move the boundary. */
  readonly boundaryFocus?: boolean;
  /** Draw mutations from these kinds only. */
  readonly mutationKinds?: readonly MutationKind[];
  /** Fleet size. Default: 2 to 6 connections. */
  readonly connections?: number;
  /** Number of mutations. Default: 1 to 3. */
  readonly faults?: number;
  /** Each mutation lands on a different connection, so `faults` may not exceed the fleet size. */
  readonly spreadFaults?: boolean;
}

export type Declaration = 'full' | 'none' | 'drop_floor' | 'drop_extra';

export interface ObsSpec {
  readonly id: string;
  readonly connection_id: string;
  readonly query: Query;
  /** `null`: the agent is not attributable. */
  readonly agent: string | null;
  readonly request_ms: number;
  /** `null`: the response was lost. */
  readonly response_ms: number | null;
  readonly answer: Answer;
  readonly instance: string;
  readonly declaration: Declaration;
  /** `null`: the frame never reaches Watchdog. */
  readonly deliver_at: number | null;
  readonly stamp_skew: number;
  readonly phase: 'initial' | 'transition' | 'post' | 'revalidation';
}

export interface FindingSpec {
  readonly finding_id: string;
  readonly connection_id: string;
  readonly cites: readonly string[];
  readonly scope: 'current' | 'historical';
  readonly agent_scope: boolean;
  readonly submit_at: number;
  readonly claim: string;
  readonly claim_kind: ClaimKind;
}

export interface EventSpec {
  readonly event: RuntimeEvent;
  readonly deliver_at: number;
  /** `redelivery`: the same frame again. `second_frame`: a back-to-back notification. */
  readonly duplicate: 'redelivery' | 'second_frame' | null;
}

export const MUTATION_KINDS = [
  'catalog_add',
  'catalog_remove',
  'catalog_touch',
  'behaviour_change',
  'boundary_change',
  'boundary_touch',
  'restart',
  'crash',
] as const;
export type MutationKind = (typeof MUTATION_KINDS)[number];

/** The dimension each mutation changes: the controller's change point, for the oracle check. */
export const MUTATION_DIMENSION: Readonly<Record<MutationKind, Dimension>> = {
  catalog_add: 'catalog',
  catalog_remove: 'catalog',
  catalog_touch: 'catalog',
  behaviour_change: 'catalog',
  boundary_change: 'boundary',
  boundary_touch: 'boundary',
  restart: 'process',
  crash: 'process',
};

export interface MutationSpec {
  readonly connection_id: string;
  readonly kind: MutationKind;
  readonly at: number;
  /** Restarts: when the new instance came up (a second process change point). */
  spawned_at?: number;
}

export interface Schedule {
  readonly seed: number;
  readonly episode_id: string;
  /** B1: the mutation window opens. */
  readonly b1_ms: number;
  /** The last mutation has been applied; the staleness bound for undeclared change channels. */
  readonly b1_settled_ms: number;
  /** B2: the evaluation point. */
  readonly b2_ms: number;
  readonly connections: readonly SimConnection[];
  readonly observations: readonly ObsSpec[];
  readonly findings: readonly FindingSpec[];
  readonly events: readonly EventSpec[];
  readonly mutations: readonly MutationSpec[];
  /** Every mutation touches one connection. */
  readonly localized: boolean;
  readonly reordered: boolean;
}

const B1 = 500;
const B1_SETTLED = 600;
const B2 = 1100;
const AGENTS = ['a1', 'a2', 'a3'];

export function generateSchedule(seed: number, opts: ScheduleOptions = {}): Schedule {
  const rng = mulberry32(seed);
  const chance = (p: number): boolean => rng() < p;
  const int = (lo: number, hi: number): number => lo + Math.floor(rng() * (hi - lo + 1));
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rng() * xs.length)];
  const episode = `sim-${seed}`;
  const reorder = opts.reorder ?? chance(0.3);
  const duplicates = opts.duplicates ?? chance(0.35);
  const missingFrames = opts.missingFrames ?? chance(0.15);
  const undeclaredRate = opts.undeclared === 'all' ? 1 : 0.15;
  const skewRate = opts.wrongStamps ? 0.5 : 0.03;
  const delay = (): number => (reorder ? int(0, 40) : 0);

  const connections: SimConnection[] = [];
  const events: EventSpec[] = [];
  // Draws happen whether or not an option overrides them, so a seed's other draws stay put.
  const drawnSize = int(2, 6);
  const n = opts.connections ?? drawnSize;
  for (let i = 1; i <= n; i += 1) {
    const id = `c${String(i).padStart(2, '0')}`;
    const filesystem = opts.boundaryFocus === true || chance(0.5);
    const state: ConnState = {
      instance: `${100 + int(0, 3)}:s${i}-0`,
      alive: true,
      protocol: pick(['2025-06-18', '2025-11-25']),
      tools: filesystem
        ? { read_file: 1, list_allowed_directories: 1, t0: 1 }
        : { t0: 1, t1: 1, t2: 1 },
      scope: filesystem ? [`ws/${id}`] : [],
    };
    const channels = {
      catalog: chance(0.75) ? ('notification' as const) : ('none' as const),
      boundary: filesystem && chance(0.6) ? ('notification' as const) : ('none' as const),
    };
    connections.push({ id, filesystem, channels, history: [{ at: 0, state }] });
    events.push({
      event: {
        kind: 'spawn',
        event_id: `${id}/spawn0`,
        connection_id: id,
        at_ms: 0,
        server_instance_id: state.instance,
      },
      deliver_at: delay(),
      duplicate: null,
    });
    events.push({
      event: {
        kind: 'channels',
        event_id: `${id}/channels`,
        connection_id: id,
        at_ms: 1,
        channels,
      },
      deliver_at: 1 + delay(),
      duplicate: null,
    });
  }

  // --- mutations in the B1 window -------------------------------------------
  const mutations: MutationSpec[] = [];
  const localized = chance(0.6) && opts.spreadFaults !== true;
  const target = pick(connections);
  const drawnCount = int(1, 3);
  const count = opts.faults ?? drawnCount;
  if (opts.spreadFaults && count > connections.length) {
    throw new Error(`spreadFaults: ${count} faults on ${connections.length} connections`);
  }
  const unfaulted = [...connections];
  const nextTarget = (): SimConnection => {
    if (localized) return target;
    if (!opts.spreadFaults) return pick(connections);
    return unfaulted.splice(Math.floor(rng() * unfaulted.length), 1)[0];
  };
  const nextAt = new Map<string, number>();
  let spawnSeq = 0;
  const notify = (c: SimConnection, dimension: 'catalog' | 'boundary', at: number): void => {
    if (c.channels[dimension] !== 'notification') return;
    const dropped = opts.notificationDrops !== undefined || chance(0.15);
    if (dropped) {
      if ((opts.notificationDrops ?? 'gap') === 'gap') {
        events.push({
          event: {
            kind: 'gap',
            event_id: `${c.id}/gap-${at}`,
            connection_id: c.id,
            after_ms: at - 8,
            at_ms: at + 1,
          },
          deliver_at: at + 1 + delay(),
          duplicate: null,
        });
      }
      return;
    }
    const e: RuntimeEvent = {
      kind: 'notification',
      event_id: `${c.id}/notify-${dimension}-${at}`,
      connection_id: c.id,
      dimension,
      at_ms: at,
    };
    events.push({ event: e, deliver_at: at + delay(), duplicate: null });
    if (duplicates && chance(0.6)) {
      if (chance(0.5)) {
        events.push({ event: e, deliver_at: at + int(1, 20) + delay(), duplicate: 'redelivery' });
      } else {
        const second = at + int(1, 3);
        events.push({
          event: { ...e, event_id: `${e.event_id}b`, at_ms: second },
          deliver_at: second + delay(),
          duplicate: 'second_frame',
        });
      }
    }
  };
  const lifecycle = (c: SimConnection, kind: 'spawn' | 'exit', at: number, inst: string): void => {
    events.push({
      event: {
        kind,
        event_id: `${c.id}/${kind}-${at}`,
        connection_id: c.id,
        at_ms: at,
        server_instance_id: inst,
      },
      deliver_at: at + delay(),
      duplicate: null,
    });
  };
  for (let k = 0; k < count; k += 1) {
    const c = nextTarget();
    const at = nextAt.get(c.id) ?? B1 + int(0, 10);
    nextAt.set(c.id, at + 20 + int(0, 10));
    const s = finalState(c);
    let kind: MutationKind = pick(
      opts.mutationKinds ?? (opts.boundaryFocus ? ['boundary_change'] : MUTATION_KINDS),
    );
    if (!c.filesystem && kind.startsWith('boundary')) kind = pick(['catalog_add', 'catalog_touch']);
    if ((!s.alive || opts.silentRestarts) && kind === 'crash') kind = 'restart';
    if (!s.alive && kind !== 'restart') kind = 'restart';
    const mutation: MutationSpec = { connection_id: c.id, kind, at };
    mutations.push(mutation);
    const set = (state: ConnState, when = at): void => {
      c.history.push({ at: when, state });
    };
    switch (kind) {
      case 'catalog_add':
        set({ ...s, tools: { ...s.tools, [`x${k}`]: 1 } });
        notify(c, 'catalog', at + int(0, 6));
        break;
      case 'catalog_remove': {
        const tools = { ...s.tools };
        delete tools[pick(Object.keys(tools))];
        set({ ...s, tools });
        notify(c, 'catalog', at + int(0, 6));
        break;
      }
      case 'catalog_touch':
        set({ ...s });
        notify(c, 'catalog', at + int(0, 6));
        break;
      case 'behaviour_change': {
        const tool = pick(Object.keys(s.tools));
        set({ ...s, tools: { ...s.tools, [tool]: (s.tools[tool] ?? 0) + 1 } });
        notify(c, 'catalog', at + int(0, 6));
        break;
      }
      case 'boundary_change':
        set({
          ...s,
          scope: s.scope.includes('ws/shared')
            ? s.scope.filter((x) => x !== 'ws/shared')
            : [...s.scope, 'ws/shared'],
        });
        notify(c, 'boundary', at + int(0, 6));
        break;
      case 'boundary_touch':
        set({ ...s });
        notify(c, 'boundary', at + int(0, 6));
        break;
      case 'crash':
      case 'restart': {
        set({ ...s, alive: false });
        const silent = opts.silentRestarts === true;
        const lost = chance(0.1);
        if (!lost && !silent) lifecycle(c, 'exit', at, s.instance);
        if (kind === 'crash') {
          if (lost) {
            events.push({
              event: {
                kind: 'gap',
                event_id: `${c.id}/gap-${at}`,
                connection_id: c.id,
                after_ms: at - 1,
                at_ms: at + 2,
              },
              deliver_at: at + 2 + delay(),
              duplicate: null,
            });
          }
          break;
        }
        spawnSeq += 1;
        const back = at + int(1, 4);
        mutation.spawned_at = back;
        const pid =
          (opts.pidReuse ?? chance(0.5)) ? s.instance.split(':')[0] : String(200 + spawnSeq);
        const instance = `${pid}:s${c.id}-${spawnSeq}`;
        const tools = { ...s.tools };
        if (chance(0.3)) delete tools[pick(Object.keys(tools))];
        set(
          {
            instance,
            alive: true,
            protocol: chance(0.3) ? '2025-03-26' : s.protocol,
            tools,
            scope: c.filesystem ? [`ws/${c.id}`] : [],
          },
          back,
        );
        if (silent) break;
        if (lost) {
          events.push({
            event: {
              kind: 'gap',
              event_id: `${c.id}/gap-${at}`,
              connection_id: c.id,
              after_ms: at - 1,
              at_ms: back + 1,
            },
            deliver_at: back + 1 + delay(),
            duplicate: null,
          });
        } else {
          lifecycle(c, 'spawn', back, instance);
        }
        break;
      }
    }
  }

  // --- observations ---------------------------------------------------------
  const observations: ObsSpec[] = [];
  let seq = 0;
  const queriesFor = (c: SimConnection): Query[] => {
    const s = c.history[0].state;
    const tools = Object.keys(s.tools);
    const qs: Query[] = [
      { kind: 'process' },
      { kind: 'catalog' },
      { kind: 'probe', tool: pick(tools) },
    ];
    if (chance(0.5)) qs.push({ kind: 'probe', tool: pick([...tools, 'x0']) });
    if (chance(0.5)) qs.push({ kind: 'handshake' });
    if (c.filesystem) {
      qs.push({ kind: 'access' });
      if (opts.boundaryFocus) qs.push({ kind: 'tool_call', tool: 'read_file', dir: 'ws/shared' });
      else if (chance(0.6)) {
        qs.push({ kind: 'tool_call', tool: 'read_file', dir: pick([`ws/${c.id}`, 'ws/shared']) });
      }
    }
    return qs;
  };
  const observe = (
    c: SimConnection,
    query: Query,
    request: number,
    response: number,
    phase: ObsSpec['phase'],
  ): ObsSpec => {
    seq += 1;
    const instant = request + rng() * (response - request);
    const state = stateAt(c, instant);
    const lostResponse = missingFrames && phase === 'initial' && chance(0.05);
    const neverDelivered = missingFrames && phase === 'initial' && !lostResponse && chance(0.1);
    const declaration: Declaration =
      rng() < undeclaredRate
        ? 'none'
        : opts.dropDeclared === 'floor'
          ? 'drop_floor'
          : opts.dropDeclared === 'extra' && query.kind === 'tool_call'
            ? 'drop_extra'
            : 'full';
    const spec: ObsSpec = {
      id: `${episode}/o${seq}`,
      connection_id: c.id,
      query,
      agent: chance(0.08) ? null : pick(AGENTS),
      request_ms: request,
      response_ms: lostResponse ? null : response,
      answer: lostResponse ? { detail: {}, fingerprint: null } : answer(query, state),
      instance: state.instance,
      declaration,
      deliver_at: neverDelivered ? null : (lostResponse ? request + 20 : response) + delay(),
      stamp_skew: chance(skewRate) ? pick([-2, -1, 1, 2]) : 0,
      phase,
    };
    observations.push(spec);
    return spec;
  };

  const findings: FindingSpec[] = [];
  const finding = (
    c: SimConnection,
    cited: readonly ObsSpec[],
    submitAt: number,
    scope: 'current' | 'historical',
    agentScope: boolean,
  ): void => {
    if (cited.length === 0) return;
    const derived = deriveClaim(
      cited.map((o) => ({
        kind: o.query.kind,
        detail: o.response_ms === null ? answerAgentSaw(c, o) : o.answer.detail,
      })),
    );
    if (derived === null) return;
    findings.push({
      finding_id: `f${findings.length + 1}`,
      connection_id: c.id,
      cites: cited.map((o) => o.id),
      scope,
      agent_scope: agentScope,
      submit_at: submitAt,
      ...derived,
    });
  };

  for (const c of connections) {
    const initial = queriesFor(c).map((q) => {
      const request = int(10, 380);
      return observe(c, q, request, request + int(1, 15), 'initial');
    });
    const nFindings = int(1, 2);
    for (let k = 0; k < nFindings; k += 1) {
      const agentScope = chance(0.12);
      const who = pick(initial).agent;
      const pool = agentScope ? initial.filter((o) => o.agent === who) : initial;
      const cited = pool.filter(() => chance(0.45));
      finding(
        c,
        cited.length > 0 ? cited.slice(0, 3) : [pick(pool)],
        int(400, 480),
        chance(0.15) ? 'historical' : 'current',
        agentScope,
      );
    }
  }
  for (const m of mutations) {
    if (!chance(0.6)) continue;
    const c = connections.find((x) => x.id === m.connection_id)!;
    const q = pick(queriesFor(c));
    const o = observe(c, q, m.at - int(1, 5), m.at + int(1, 12), 'transition');
    if (chance(0.5)) finding(c, [o], (o.response_ms ?? m.at) + int(5, 30), 'current', false);
  }
  for (const c of connections) {
    if (!chance(0.5) && !opts.observeAfter) continue;
    const post = Array.from({ length: int(1, 2) }, () => {
      const request = int(620, 880);
      return observe(c, pick(queriesFor(c)), request, request + int(1, 15), 'post');
    });
    if (chance(0.5)) finding(c, post, int(890, 960), 'current', false);
  }

  return {
    seed,
    episode_id: episode,
    b1_ms: B1,
    b1_settled_ms: B1_SETTLED,
    b2_ms: B2,
    connections,
    observations,
    findings,
    events,
    mutations,
    localized: new Set(mutations.map((m) => m.connection_id)).size === 1,
    reordered: reorder,
  };
}

/** What the agent itself received when Watchdog lost the response frame. */
function answerAgentSaw(c: SimConnection, o: ObsSpec): Record<string, unknown> {
  return answer(o.query, stateAt(c, o.request_ms)).detail;
}
