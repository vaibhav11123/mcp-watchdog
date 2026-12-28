/**
 * The evidence-aware scripted model (D5 and D6 at the scripted tier).
 *
 * The initial phase is D2's: list the connections, observe each one with the
 * four producers concurrently, and submit findings, including a `healthy`
 * finding for every connection whose four observations show no fault, so the
 * evidence layer tracks every connection the report speaks for.
 *
 * The final phase uses Watchdog's evidence-aware recovery instead of a fresh
 * sweep: read `inspect_history`, re-run exactly the observations in its
 * revalidation plan with `revalidate`, repeat until the plan is empty (or a
 * round limit), then re-derive the claims from the latest observation of each
 * kind and submit them. A finding whose cited evidence the layer still does not
 * call Current is submitted as Indeterminate rather than asserted.
 *
 * Like the D1/D2 scripted model it decides each turn from its own transcript
 * only; the evidence states it reads are the ones the tools returned to it.
 *
 * Importable without the vscode module.
 */

import { SEQUENTIAL_REFUSAL } from './agentLoop';
import type { AgentMessage, ModelPort, ModelTurn, ToolCallRequest } from './agentLoop';
import { findingsFromClaims, type ArmClaim, type FindingInput } from './findings';
import {
  PRODUCER_TOOLS,
  connectionIdsOf,
  groupByConnection,
  observationOf,
  type ConnectionObservations,
  type ObservationView,
} from './observations';
import { SCRIPTED_MODEL_ID, scriptedClaims, singleAgentDriver } from './scripted';
import type { ArmDriver } from './types';

export const EVIDENCE_AWARE_MODEL_ID = `${SCRIPTED_MODEL_ID}:evidence-aware`;

/** Plan-execute rounds in the final phase; a quiescent episode needs one. */
export const DEFAULT_RECOVERY_ROUNDS = 4;

export interface EvidenceAwareModelOptions {
  readonly maxRecoveryRounds?: number;
  /** Only these connections (a D6 child's assignment); default every listed connection. */
  readonly connections?: readonly string[];
}

const estimateTokens = (value: unknown) => Math.ceil(JSON.stringify(value).length / 4);

export interface HistoryResult {
  readonly states: ReadonlyMap<string, string | null>;
  readonly plan: readonly string[];
  /** Observation id to connection id, for every observation the history lists. */
  readonly connectionOf: ReadonlyMap<string, string>;
  /** A submitted finding the layer re-derived as Contradicted. */
  readonly contradicted: boolean;
}

export function mergeHistories(a: HistoryResult, b: HistoryResult): HistoryResult {
  return {
    states: new Map([...a.states, ...b.states]),
    plan: [...new Set([...a.plan, ...b.plan])],
    connectionOf: new Map([...a.connectionOf, ...b.connectionOf]),
    contradicted: a.contradicted || b.contradicted,
  };
}

export function historyOf(text: string): HistoryResult | null {
  try {
    const parsed = JSON.parse(text) as {
      observations?: {
        observation_id?: unknown;
        connection_id?: unknown;
        evidence_state?: unknown;
      }[];
      findings?: { state?: unknown }[];
      revalidation_plan?: { observation_id?: unknown }[];
    };
    if (!Array.isArray(parsed.observations)) return null;
    const states = new Map<string, string | null>();
    const connectionOf = new Map<string, string>();
    for (const o of parsed.observations) {
      if (typeof o.observation_id === 'string' && typeof o.connection_id === 'string')
        connectionOf.set(o.observation_id, o.connection_id);
      if (typeof o.observation_id === 'string')
        states.set(
          o.observation_id,
          typeof o.evidence_state === 'string' ? o.evidence_state : null,
        );
    }
    const plan = (parsed.revalidation_plan ?? [])
      .map((p) => p.observation_id)
      .filter((id): id is string => typeof id === 'string');
    const contradicted = (parsed.findings ?? []).some((f) => f.state === 'Contradicted');
    return { states, plan, connectionOf, contradicted };
  } catch {
    return null;
  }
}

export interface Transcript {
  readonly final: boolean;
  readonly connections: readonly string[] | null;
  /** Producer calls made in this phase, `tool:connection`. */
  readonly done: ReadonlySet<string>;
  /** Every observation the agent has received, oldest first, across phases. */
  readonly views: readonly ObservationView[];
  /** The latest `inspect_history` of this phase, and whether a revalidation followed it. */
  readonly history: HistoryResult | null;
  /** The latest unfiltered `inspect_history` did not parse (a host truncated it); query per connection. */
  readonly historyTruncated: boolean;
  readonly revalidatedSinceHistory: boolean;
  /** Observation ids re-run in this phase, and the plan-execute rounds so far. */
  readonly revalidated: ReadonlySet<string>;
  readonly rounds: number;
  readonly submitted: boolean;
  readonly stopped: boolean;
}

/** The listed connection ids; `null` when the result is unreadable (a host masked it). */
function listed(text: string): string[] | null {
  const ids = connectionIdsOf(text);
  return ids.length > 0 ? ids : null;
}

export function readTranscript(messages: readonly AgentMessage[]): Transcript {
  let start = 0;
  for (let i = messages.length - 1; i >= 0; i--)
    if (messages[i]!.role === 'user') {
      start = i;
      break;
    }
  const task = messages[start];
  const final = task?.role === 'user' && task.text.includes('final: true');
  const calls = new Map<string, ToolCallRequest>();
  const views: ObservationView[] = [];
  let connections: string[] | null = null;
  const done = new Set<string>();
  let history: HistoryResult | null = null;
  let historyTruncated = false;
  let historyFiltered = false;
  let revalidatedSinceHistory = false;
  const revalidated = new Set<string>();
  let rounds = 0;
  let submitted = false;
  let stopped = false;
  messages.forEach((m, i) => {
    const inPhase = i > start;
    if (m.role === 'model') {
      for (const c of m.tool_calls) calls.set(c.id, c);
      if (inPhase && m.tool_calls.some((c) => c.name === 'revalidate')) rounds += 1;
      return;
    }
    if (m.role !== 'tool') return;
    const call = calls.get(m.call_id);
    if (!call || m.text === SEQUENTIAL_REFUSAL) return;
    if (
      !m.is_error &&
      (PRODUCER_TOOLS.includes(call.name as never) || call.name === 'revalidate')
    ) {
      const v = observationOf(m.text);
      if (v) views.push(v);
    }
    if (!inPhase) return;
    if (m.is_error && m.text.includes('budget_stop')) stopped = true;
    if (call.name === 'list_connections' && !m.is_error)
      connections = listed(m.text) ?? connections;
    if (call.name === 'submit_finding' && !m.is_error) submitted = true;
    if (PRODUCER_TOOLS.includes(call.name as never))
      done.add(`${call.name}:${String(call.args.connection_id)}`);
    if (call.name === 'inspect_history' && !m.is_error) {
      const parsed = historyOf(m.text);
      if (typeof call.args.connection_id === 'string') {
        // One batch of per-connection queries reads as one history.
        history =
          historyFiltered && !revalidatedSinceHistory && history && parsed
            ? mergeHistories(history, parsed)
            : parsed;
        historyFiltered = true;
        historyTruncated = false;
      } else {
        history = parsed;
        historyFiltered = false;
        historyTruncated = parsed === null;
      }
      revalidatedSinceHistory = false;
    }
    if (call.name === 'revalidate') {
      revalidatedSinceHistory = true;
      if (typeof call.args.observation_id === 'string') revalidated.add(call.args.observation_id);
    }
  });
  // The final phase works from the connections the initial phase listed.
  if (connections === null && final)
    for (const m of messages.slice(0, start))
      if (m.role === 'tool' && calls.get(m.call_id)?.name === 'list_connections' && !m.is_error)
        connections = listed(m.text) ?? connections;
  return {
    final,
    connections,
    done,
    views,
    history,
    historyTruncated,
    revalidatedSinceHistory,
    revalidated,
    rounds,
    submitted,
    stopped,
  };
}

/** A `healthy` claim when all four producers answered and none shows a fault. */
export function healthyClaim(
  c: ConnectionObservations,
  faults: readonly ArmClaim[],
): ArmClaim | null {
  if (faults.length > 0 || !c.process || !c.handshake || !c.catalog || !c.access) return null;
  return {
    connection_id: c.connection_id,
    claim_kind: 'healthy',
    claim: `${c.connection_id}: process, handshake, catalog and access show no fault.`,
    evidence: [
      c.process.observation_id,
      c.handshake.observation_id,
      c.catalog.observation_id,
      c.access.observation_id,
    ],
  };
}

/** Fault claims, plus a `healthy` claim where all four producers show none, for the given connections. */
export function evidenceAwareClaims(
  connections: readonly string[],
  views: readonly ObservationView[],
): ArmClaim[] {
  const byConnection = groupByConnection(views);
  return connections.flatMap((id) => {
    const c = byConnection.get(id) ?? { connection_id: id };
    const faults = scriptedClaims(c);
    const healthy = healthyClaim(c, faults);
    return healthy ? [...faults, healthy] : faults;
  });
}

export type EvidenceAwareFinding = Omit<FindingInput, 'state'> & {
  state: 'Current' | 'Indeterminate';
};

/** Each finding's state: Indeterminate when the layer does not call all its cited evidence Current. */
export function withStates(
  findings: readonly FindingInput[],
  states: ReadonlyMap<string, string | null> | null,
): EvidenceAwareFinding[] {
  return findings.map((f) => ({
    ...f,
    state:
      states === null || f.evidence.every((id) => (states.get(id) ?? 'Current') === 'Current')
        ? 'Current'
        : 'Indeterminate',
  }));
}

/** Findings for the given connections; evidence the layer does not call Current makes a finding Indeterminate. */
export function evidenceAwareFindings(
  connections: readonly string[],
  views: readonly ObservationView[],
  states: ReadonlyMap<string, string | null> | null,
): EvidenceAwareFinding[] {
  return withStates(findingsFromClaims(evidenceAwareClaims(connections, views)), states);
}

/** The connections an agent works on: its assignment, or every listed connection. */
export function assigned(t: Transcript, connections?: readonly string[]): string[] {
  const all = t.connections ?? [];
  return connections ? all.filter((c) => connections.includes(c)) : [...all];
}

/**
 * Final phase: the observations still to re-run, or `null` when recovery is
 * not at a decision point (no fresh `inspect_history` since the last re-run).
 */
export function pendingRevalidations(
  t: Transcript,
  mine: readonly string[],
  maxRounds = DEFAULT_RECOVERY_ROUNDS,
): string[] | null {
  if (t.history === null || t.revalidatedSinceHistory) return null;
  if (t.rounds >= maxRounds) return [];
  const byId = new Map(t.views.map((v) => [v.observation_id, v.connection_id]));
  return t.history.plan.filter((id) => {
    const connection = t.history!.connectionOf.get(id) ?? byId.get(id);
    return !t.revalidated.has(id) && connection !== undefined && mine.includes(connection);
  });
}

export function evidenceAwareModel(opts: EvidenceAwareModelOptions = {}): ModelPort {
  const maxRounds = opts.maxRecoveryRounds ?? DEFAULT_RECOVERY_ROUNDS;
  let seq = 0;
  const call = (name: string, args: Record<string, unknown>): ToolCallRequest => ({
    id: `call-${++seq}`,
    name,
    args,
  });
  return {
    model: { tier: 'scripted', id: EVIDENCE_AWARE_MODEL_ID },
    async turn({ messages }): Promise<ModelTurn> {
      const t = readTranscript(messages);
      const reply = (text: string | null, tool_calls: ToolCallRequest[]): ModelTurn => {
        const turn = { text, tool_calls };
        return {
          ...turn,
          usage: { input_tokens: estimateTokens(messages), output_tokens: estimateTokens(turn) },
        };
      };
      if (t.submitted || t.stopped) return reply('Submitted.', []);
      if (t.connections === null) return reply(null, [call('list_connections', {})]);
      const mine = assigned(t, opts.connections);
      const submit = (states: ReadonlyMap<string, string | null> | null) =>
        reply(null, [
          call('submit_finding', {
            final: t.final,
            findings: evidenceAwareFindings(mine, t.views, states),
          }),
        ]);

      if (!t.final) {
        const pending = mine.flatMap((connection_id) =>
          PRODUCER_TOOLS.filter((tool) => !t.done.has(`${tool}:${connection_id}`)).map((tool) =>
            call(tool, { connection_id }),
          ),
        );
        if (pending.length > 0) return reply(null, pending);
        return submit(null);
      }

      const plan = pendingRevalidations(t, mine, maxRounds);
      if (plan === null) return reply(null, [call('inspect_history', {})]);
      if (plan.length > 0)
        return reply(
          null,
          plan.map((observation_id) => call('revalidate', { observation_id })),
        );
      return submit(t.history!.states);
    },
  };
}

/** D5 at the scripted tier: one concurrent agent with evidence-aware recovery. */
export function scriptedEvidenceAwareAgent(opts: EvidenceAwareModelOptions = {}): ArmDriver {
  return singleAgentDriver({ arm: 'D5', model: evidenceAwareModel(opts) });
}
