/**
 * Scores one candidate on one simulated fleet episode: a bundle of
 * consecutive FD-13 schedules with at least 12 connections, the signed
 * episode size. The scripted agent policy is fixed; only the candidate's
 * factor levels change what it does.
 *
 * Phases follow the barriers: P0 initial investigation (before B0), P1 the
 * calls and findings after B1, P2 recovery after B2. In each phase the agent
 * lists or reuses the inventory, issues its calls in one parallel batch
 * (bounded by the width), reads the evidence and submits. With delegation
 * the parent hands connection partitions to children that run concurrently
 * (at most `width` at a time) and synthesizes their reports.
 *
 * Every turn's prompt is the agent's whole context: base prompt plus all
 * evidence and its own visible output so far. Latency is the critical path,
 * split into model prompt time, model generation time, tool time, child
 * spawn and child imbalance (wait beyond a perfectly balanced split).
 *
 * Pure: no I/O, no `vscode`, no runtime dependency.
 */

import type { CandidateConfig } from './candidate';
import {
  CALL_KINDS,
  DEFAULT_CALIBRATION,
  listSchedule,
  partition,
  turnCost,
  type Calibration,
  type TurnCost,
} from './costModel';
import type { CallTuple, ScheduleWork } from './simTier';

export const PROFILE_CATEGORIES = [
  'model_prompt',
  'model_generation',
  'tool',
  'spawn',
  'child_imbalance',
] as const;
export type ProfileCategory = (typeof PROFILE_CATEGORIES)[number];
export type Profile = Record<ProfileCategory, number>;

export const PHASES = ['p0', 'p1', 'p2'] as const;
export type Phase = (typeof PHASES)[number];

/** Delegation is allowed only when predicted tokens stay within this factor of one agent. */
export const DELEGATION_TOKEN_BOUND = 1.5;
export const CHILD_OPTIONS = [2, 4, 8] as const;
/** Notice text per affected finding when the model drives recovery. */
const NOTICE_TOKENS = 40;

export interface BundleCost {
  readonly latency_ms: number;
  readonly recovery_ms: number;
  readonly prompt_tokens: number;
  readonly output_tokens: number;
  readonly tokens: number;
  readonly model_turns: number;
  readonly calls: number;
  /** Calls executed in recovery, duplicates included. */
  readonly recovery_work: number;
  readonly necessary: number;
  readonly localized: boolean;
  readonly children: number;
  readonly profile: Profile;
  readonly phases: Record<Phase, number>;
}

function emptyProfile(): Profile {
  return { model_prompt: 0, model_generation: 0, tool: 0, spawn: 0, child_imbalance: 0 };
}

function total(p: Profile): number {
  return PROFILE_CATEGORIES.reduce((s, k) => s + p[k], 0);
}

function addInto(into: Profile, from: Profile, scale = 1): void {
  for (const k of PROFILE_CATEGORIES) into[k] += from[k] * scale;
}

interface Usage {
  prompt: number;
  output: number;
  turns: number;
  calls: number;
}

class Agent {
  ctx: number;
  readonly path = emptyProfile();

  constructor(
    private readonly cal: Calibration,
    private readonly usage: Usage,
    base: number,
  ) {
    this.ctx = base;
  }

  turn(visible: number): TurnCost {
    const t = turnCost(this.cal, this.ctx, visible);
    this.usage.prompt += t.prompt_tokens;
    this.usage.output += t.output_tokens;
    this.usage.turns += 1;
    this.path.model_prompt += t.prompt_ms;
    this.path.model_generation += t.generation_ms;
    this.ctx += visible;
    return t;
  }

  tools(durations: readonly number[], width: number, order: 'fifo' | 'lpt'): void {
    this.usage.calls += durations.length;
    this.path.tool += listSchedule(durations, width, order).makespan;
  }

  read(tokens: number): void {
    this.ctx += tokens;
  }
}

interface Conn {
  readonly initial: readonly CallTuple[];
  readonly later: readonly CallTuple[];
  readonly findings: readonly [number, number];
}

interface Round {
  /** Calls per connection index. */
  readonly calls: readonly (readonly CallTuple[])[];
  readonly findings: readonly number[];
}

interface Env {
  readonly c: CandidateConfig;
  readonly cal: Calibration;
  readonly tok: (t: CallTuple) => number;
  readonly order: 'fifo' | 'lpt';
  readonly n: number;
}

function toolMs(cal: Calibration, t: CallTuple): number {
  return cal.tool_ms[CALL_KINDS[t[1]]];
}

function sum(xs: readonly number[]): number {
  return xs.reduce((a, b) => a + b, 0);
}

/** One agent works a round alone: issue the calls, read the evidence, submit. */
function soloRound(env: Env, a: Agent, calls: readonly CallTuple[], findings: number): void {
  const o = env.cal.output_tokens;
  a.turn(o.per_turn + o.per_call * calls.length);
  a.tools(
    calls.map((t) => toolMs(env.cal, t)),
    env.c.width,
    env.order,
  );
  a.read(sum(calls.map(env.tok)));
  a.turn(o.per_turn + o.per_finding * findings);
}

function listInventory(env: Env, a: Agent): void {
  const o = env.cal.output_tokens;
  a.turn(o.per_turn + o.per_call);
  a.tools([env.cal.tool_ms.list_connections], 1, 'fifo');
  a.read(env.cal.inventory_tokens_per_connection * env.n);
}

interface Team {
  readonly parent: Agent;
  readonly children: Agent[];
  readonly parts: number[][];
}

/**
 * The parent delegates one round to its children and synthesizes. Children
 * keep their contexts across rounds. Returns the critical path of the round.
 */
function delegatedRound(env: Env, team: Team, round: Round, first: boolean): Profile {
  const o = env.cal.output_tokens;
  const path = emptyProfile();
  const before = { ...team.parent.path };
  team.parent.turn(o.per_turn + env.cal.delegation_tokens_per_child * team.children.length);
  addInto(path, team.parent.path);
  addInto(path, before, -1);

  const chains: Profile[] = [];
  let reports = 0;
  team.children.forEach((child, i) => {
    const calls = team.parts[i].flatMap((ci) => round.calls[ci]);
    const findings = sum(team.parts[i].map((ci) => round.findings[ci]));
    if (calls.length === 0 && findings === 0) return;
    const start = { ...child.path };
    if (first && env.c.dedup === 'off') listInventory(env, child);
    soloRound(env, child, calls, findings);
    const chain = emptyProfile();
    addInto(chain, child.path);
    addInto(chain, start, -1);
    chain.spawn += env.cal.child_spawn_ms;
    chains.push(chain);
    reports += o.per_finding * findings;
  });
  if (chains.length > 0) {
    const durations = chains.map(total);
    const slots = Math.min(env.c.width, chains.length);
    const makespan = listSchedule(durations, slots, env.order).makespan;
    const ideal = sum(durations) / slots;
    const work = emptyProfile();
    for (const ch of chains) addInto(work, ch);
    addInto(path, work, ideal / sum(durations));
    path.child_imbalance += makespan - ideal;
  }
  team.parent.read(reports);
  const synth = { ...team.parent.path };
  team.parent.turn(o.per_turn + o.per_finding * sum(round.findings));
  addInto(path, team.parent.path);
  addInto(path, synth, -1);
  return path;
}

function roundOf(conns: readonly Conn[], phase: 'initial' | 'later'): Round {
  return {
    calls: conns.map((c) => (phase === 'initial' ? c.initial : c.later)),
    findings: conns.map((c) => c.findings[phase === 'initial' ? 0 : 1]),
  };
}

function makeTeam(env: Env, usage: Usage, parent: Agent, m: number, weights: number[]): Team {
  const parts = partition(weights, m, env.order).filter((p) => p.length > 0);
  const children = parts.map(
    (p) =>
      new Agent(
        env.cal,
        usage,
        env.cal.base_prompt_tokens.child +
          env.cal.delegation_tokens_per_child +
          env.cal.inventory_tokens_per_connection * p.length,
      ),
  );
  return { parent, children, parts };
}

/** Investigation of one round from scratch (P0, or a broad restart): returns path and usage. */
function investigate(
  env: Env,
  round: Round,
  m: number,
): { path: Profile; usage: Usage; team: Team | null; parent: Agent } {
  const usage: Usage = { prompt: 0, output: 0, turns: 0, calls: 0 };
  const parent = new Agent(env.cal, usage, env.cal.base_prompt_tokens.parent);
  listInventory(env, parent);
  if (m <= 1) {
    soloRound(
      env,
      parent,
      round.calls.flatMap((x) => x),
      sum(round.findings),
    );
    return { path: { ...parent.path }, usage, team: null, parent };
  }
  const listPath = { ...parent.path };
  const weights = round.calls.map((x) => sum(x.map(env.tok)) + 1);
  const team = makeTeam(env, usage, parent, m, weights);
  const path = delegatedRound(env, team, round, true);
  addInto(path, listPath);
  return { path, usage, team, parent };
}

/** The planner's prediction for a round: each call at the calibrated mean evidence size. */
function predicted(env: Env, round: Round): Round {
  const prior =
    env.c.compression === 'off'
      ? env.cal.prior_evidence_tokens.full
      : env.cal.prior_evidence_tokens.compact;
  return {
    calls: round.calls.map((x) => x.map((t) => [t[0], t[1], prior, prior] as const)),
    findings: round.findings,
  };
}

/** Adaptive delegation: fewest-latency child count within the token bound; 1 = no delegation. */
function chooseChildren(env: Env, round: Round): number {
  if (env.c.delegation !== 'adaptive') return 1;
  const guess = predicted(env, round);
  const penv: Env = { ...env, tok: (t) => t[2] };
  const solo = investigate(penv, guess, 1);
  const soloTokens = solo.usage.prompt + solo.usage.output;
  let best = 1;
  let bestMs = total(solo.path);
  for (const m of CHILD_OPTIONS) {
    if (m > Math.min(env.c.width, env.n)) continue;
    const r = investigate(penv, guess, m);
    const ms = total(r.path);
    if (r.usage.prompt + r.usage.output > soloTokens * DELEGATION_TOKEN_BOUND) continue;
    if (ms < bestMs) {
      best = m;
      bestMs = ms;
    }
  }
  return best;
}

const SWEEP_CALLS = (['process', 'handshake', 'catalog', 'access'] as const).map((k) =>
  CALL_KINDS.indexOf(k),
);

/**
 * The adaptive-delegation choice for a planned sweep of `connections`
 * (process, handshake, catalog and access on each, no findings yet). A D6
 * driver running a candidate delegates to this many children; 1 means the
 * parent works alone, and non-adaptive candidates always get 1.
 */
export function adaptiveChildren(
  c: CandidateConfig,
  connections: number,
  cal: Calibration = DEFAULT_CALIBRATION,
): number {
  const round: Round = {
    calls: Array.from({ length: connections }, (_, i) =>
      SWEEP_CALLS.map((k) => [i, k, 0, 0] as const),
    ),
    findings: new Array<number>(connections).fill(0),
  };
  return chooseChildren(
    {
      c,
      cal,
      tok: (t) => t[2],
      order: c.scheduling === 'critical_path' ? 'lpt' : 'fifo',
      n: connections,
    },
    round,
  );
}

export function evaluateBundle(
  works: readonly ScheduleWork[],
  c: CandidateConfig,
  cal: Calibration,
): BundleCost {
  const conns: Conn[] = [];
  const offsets: number[] = [];
  for (const w of works) {
    offsets.push(conns.length);
    for (let i = 0; i < w.connections; i += 1) {
      conns.push({
        initial: w.initial.filter((t) => t[0] === i),
        later: w.later.filter((t) => t[0] === i),
        findings: w.findings_by_connection[i],
      });
    }
  }
  const remap = (w: number, t: CallTuple): CallTuple => [offsets[w] + t[0], t[1], t[2], t[3]];
  const env: Env = {
    c,
    cal,
    tok: (t) => {
      const kind = CALL_KINDS[t[1]];
      const real = cal.evidence_tokens_by_kind[kind === 'tool_call' ? 'probe' : kind];
      if (!real) return c.compression === 'off' ? t[2] : t[3];
      return c.compression === 'off' ? real.full : real.compact;
    },
    order: c.scheduling === 'critical_path' ? 'lpt' : 'fifo',
    n: conns.length,
  };
  const o = cal.output_tokens;

  // P0
  const r0 = roundOf(conns, 'initial');
  const m = chooseChildren(env, r0);
  const p0 = investigate(env, r0, m);
  const usage = p0.usage;
  const path = { ...p0.path };
  const phases: Record<Phase, number> = { p0: total(p0.path), p1: 0, p2: 0 };

  // P1
  const r1 = roundOf(conns, 'later');
  if (r1.calls.some((x) => x.length > 0) || sum(r1.findings) > 0) {
    let p1: Profile;
    if (p0.team) {
      p1 = delegatedRound(env, p0.team, r1, false);
    } else {
      const before = { ...p0.parent.path };
      soloRound(
        env,
        p0.parent,
        r1.calls.flatMap((x) => x),
        sum(r1.findings),
      );
      p1 = emptyProfile();
      addInto(p1, p0.parent.path);
      addInto(p1, before, -1);
    }
    addInto(path, p1);
    phases.p1 = total(p1);
  }

  // P2: recovery
  const fresh: CallTuple[] = works.flatMap((w, wi) => w.recovery.fresh.map((t) => remap(wi, t)));
  const revalidations = sum(works.map((w) => w.recovery.revalidations));
  const demand = sum(works.map((w) => w.recovery.demand));
  const executed = c.dedup === 'off' ? demand : revalidations;
  // Without dedup, re-runs shared by several findings repeat: spread the extra re-runs evenly.
  const calls: CallTuple[] = [];
  for (let i = 0; i < executed; i += 1) if (fresh.length > 0) calls.push(fresh[i % fresh.length]);
  const affected = sum(works.map((w) => w.recovery.affected));
  const needsModel = sum(works.map((w) => w.recovery.contradicted + w.recovery.unresolved));
  const eligible = sum(works.map((w) => w.recovery.eligible));
  const p2 = emptyProfile();
  if (calls.length > 0 || needsModel > 0) {
    const durations = calls.map((t) => toolMs(cal, t));
    const freshTokens = sum(calls.map(env.tok));
    if (c.verification !== 'model') {
      usage.calls += calls.length;
      p2.tool += listSchedule(durations, c.width, env.order).makespan;
      if (needsModel > 0) {
        const ctx =
          c.recovery === 'selective'
            ? cal.base_prompt_tokens.parent + freshTokens
            : p0.parent.ctx + freshTokens;
        const t = turnCost(cal, ctx, o.per_turn + o.per_finding * needsModel);
        usage.prompt += t.prompt_tokens;
        usage.output += t.output_tokens;
        usage.turns += 1;
        p2.model_prompt += t.prompt_ms;
        p2.model_generation += t.generation_ms;
      }
    } else if (c.recovery === 'selective') {
      const a = p0.parent;
      const before = { ...a.path };
      a.read(NOTICE_TOKENS * affected);
      a.turn(o.per_turn + o.per_call * calls.length);
      a.tools(durations, c.width, env.order);
      a.read(freshTokens);
      a.turn(o.per_turn + o.per_finding * affected);
      addInto(p2, a.path);
      addInto(p2, before, -1);
    } else {
      const byConn: CallTuple[][] = conns.map(() => []);
      for (const t of calls) byConn[t[0]].push(t);
      // A restart re-derives every eligible finding, on the connections it re-ran.
      const busy = byConn.map((x, i) => (x.length > 0 ? i : -1)).filter((i) => i >= 0);
      const findings = conns.map(() => 0);
      for (let k = 0; k < eligible && busy.length > 0; k += 1) findings[busy[k % busy.length]] += 1;
      const restart = investigate(env, { calls: byConn, findings }, m);
      usage.prompt += restart.usage.prompt;
      usage.output += restart.usage.output;
      usage.turns += restart.usage.turns;
      usage.calls += restart.usage.calls;
      addInto(p2, restart.path);
    }
  }
  addInto(path, p2);
  phases.p2 = total(p2);

  return {
    latency_ms: total(path),
    recovery_ms: phases.p2,
    prompt_tokens: usage.prompt,
    output_tokens: usage.output,
    tokens: usage.prompt + usage.output,
    model_turns: usage.turns,
    calls: usage.calls,
    recovery_work: executed,
    necessary: sum(works.map((w) => w.recovery.necessary)),
    localized: works.every((w) => w.localized),
    children: m,
    profile: path,
    phases,
  };
}

/** Groups consecutive schedules into episodes of at least `size` connections. */
export function bundleIndices(connections: readonly number[], size = 12): number[][] {
  const out: number[][] = [];
  let cur: number[] = [];
  let n = 0;
  connections.forEach((k, i) => {
    cur.push(i);
    n += k;
    if (n >= size) {
      out.push(cur);
      cur = [];
      n = 0;
    }
  });
  return out;
}
