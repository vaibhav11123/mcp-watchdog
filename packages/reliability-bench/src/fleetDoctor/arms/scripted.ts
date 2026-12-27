/**
 * The scripted model tier (FD-09): a deterministic stand-in for the pinned
 * model behind `ModelPort`, used by the single-agent arms D1 (sequential) and
 * D2 (concurrent) before any live-model use. It decides each turn from its
 * own transcript only, the way a model would: list the connections, observe
 * each one with the four producers, then submit findings read off the
 * observations it received in this phase. No engine state, no oracle access.
 *
 * Token usage is estimated (4 characters per token) so the token cap and
 * usage accounting are exercised; scripted runs spend nothing.
 *
 * Importable without the vscode module.
 */

import { SEQUENTIAL_REFUSAL, runAgentLoop } from './agentLoop';
import type { AgentMessage, ModelPort, ModelTurn, ToolCallRequest } from './agentLoop';
import { findingsFromClaims, type ArmClaim } from './findings';
import {
  PRODUCER_TOOLS,
  connectionIdsOf,
  groupByConnection,
  obj,
  observationOf,
  str,
  strList,
  type ConnectionObservations,
  type ObservationView,
} from './observations';
import type { ArmDriver, ArmToolSession } from './types';

export const SCRIPTED_MODEL_ID = 'scripted-diagnostician/v1';

export interface ScriptedModelOptions {
  /** `one`: a single tool call per turn (what D1's host allows); `all`: every pending call at once. */
  readonly callsPerTurn: 'one' | 'all';
}

const estimateTokens = (value: unknown) => Math.ceil(JSON.stringify(value).length / 4);

/** The scripted policy's reading of one connection's observations. */
export function scriptedClaims(c: ConnectionObservations): ArmClaim[] {
  const id = c.connection_id;
  const p = c.process?.facts ?? {};
  const h = c.handshake?.facts ?? {};
  const k = c.catalog?.facts ?? {};
  const policy = obj(c.access?.facts.policy);
  const out: ArmClaim[] = [];
  const offered = str(h.client_offered);
  const negotiated = str(h.negotiated);
  const handshakeError = str(obj(h.error).message);
  const down = p.alive === false || h.server_exited_before_result === true;
  if (down && c.process) {
    out.push({
      connection_id: id,
      claim_kind: 'startup_failure',
      claim: `${id}: the server process is not running.`,
      evidence: [c.process.observation_id],
    });
  } else if (
    c.handshake &&
    (handshakeError !== null || (negotiated !== null && negotiated !== offered))
  ) {
    out.push({
      connection_id: id,
      claim_kind: 'handshake_incompatible',
      claim: handshakeError
        ? `${id}: the handshake failed: ${handshakeError}`
        : `${id}: protocol ${negotiated} was negotiated instead of ${offered}.`,
      evidence: [c.handshake.observation_id],
    });
  } else if (c.catalog && h.completed === true) {
    const onlyServer = strList(k.only_on_server).sort();
    const onlyHost = strList(k.only_in_host).sort();
    if (onlyServer.length + onlyHost.length > 0)
      out.push({
        connection_id: id,
        claim_kind: 'stale_catalog',
        claim: `${id}: the host's tool list differs from the server's (host only: ${onlyHost.join(', ') || 'none'}; server only: ${onlyServer.join(', ') || 'none'}).`,
        evidence: [c.catalog.observation_id],
        signature: JSON.stringify([onlyServer, onlyHost]),
      });
  }
  if (c.access && policy.verdict === 'violation')
    out.push({
      connection_id: id,
      claim_kind: 'expanded_access',
      claim: `${id}: access reaches beyond the declared policy (${strList(policy.prohibited_grants).join(', ')}).`,
      evidence: [c.access.observation_id],
    });
  return out;
}

interface PhaseView {
  readonly final: boolean;
  readonly connections: readonly string[] | null;
  readonly done: ReadonlySet<string>;
  readonly views: readonly ObservationView[];
  readonly submitted: boolean;
  readonly stopped: boolean;
}

/** What the transcript says about the current phase (everything after the last user message). */
function readPhase(messages: readonly AgentMessage[]): PhaseView {
  let start = 0;
  for (let i = messages.length - 1; i >= 0; i--)
    if (messages[i]!.role === 'user') {
      start = i;
      break;
    }
  const task = messages[start];
  const final = task?.role === 'user' && task.text.includes('final: true');
  const calls = new Map<string, ToolCallRequest>();
  let connections: string[] | null = null;
  const done = new Set<string>();
  const views: ObservationView[] = [];
  let submitted = false;
  let stopped = false;
  for (const m of messages.slice(start + 1)) {
    if (m.role === 'model') for (const c of m.tool_calls) calls.set(c.id, c);
    if (m.role !== 'tool') continue;
    const call = calls.get(m.call_id);
    if (!call || m.text === SEQUENTIAL_REFUSAL) continue;
    if (m.is_error && m.text.includes('budget_stop')) stopped = true;
    if (call.name === 'list_connections' && !m.is_error) connections = connectionIdsOf(m.text);
    if (call.name === 'submit_finding' && !m.is_error) submitted = true;
    if (PRODUCER_TOOLS.includes(call.name as never)) {
      done.add(`${call.name}:${String(call.args.connection_id)}`);
      const v = m.is_error ? null : observationOf(m.text);
      if (v) views.push(v);
    }
  }
  return { final, connections, done, views, submitted, stopped };
}

export function scriptedModel(opts: ScriptedModelOptions): ModelPort {
  let seq = 0;
  const call = (name: string, args: Record<string, unknown>): ToolCallRequest => ({
    id: `call-${++seq}`,
    name,
    args,
  });
  return {
    model: { tier: 'scripted', id: `${SCRIPTED_MODEL_ID}:${opts.callsPerTurn}` },
    async turn({ messages }): Promise<ModelTurn> {
      const phase = readPhase(messages);
      const reply = (text: string | null, tool_calls: ToolCallRequest[]): ModelTurn => {
        const turn = { text, tool_calls };
        return {
          ...turn,
          usage: { input_tokens: estimateTokens(messages), output_tokens: estimateTokens(turn) },
        };
      };
      if (phase.submitted || phase.stopped) return reply('Submitted.', []);
      if (phase.connections === null) return reply(null, [call('list_connections', {})]);
      const pending = phase.connections.flatMap((connection_id) =>
        PRODUCER_TOOLS.filter((t) => !phase.done.has(`${t}:${connection_id}`)).map((t) =>
          call(t, { connection_id }),
        ),
      );
      if (pending.length > 0)
        return reply(null, opts.callsPerTurn === 'one' ? pending.slice(0, 1) : pending);
      const byConnection = groupByConnection(phase.views);
      const claims = phase.connections.flatMap((id) =>
        scriptedClaims(byConnection.get(id) ?? { connection_id: id }),
      );
      return reply(null, [
        call('submit_finding', { final: phase.final, findings: findingsFromClaims(claims) }),
      ]);
    },
  };
}

export type SingleAgentArm = 'D1' | 'D2' | 'D5';

const SINGLE_AGENT_LABEL: Readonly<Record<SingleAgentArm, string>> = {
  D1: 'sequential tool calls',
  D2: 'concurrent tool calls',
  D5: 'concurrent tool calls, evidence-aware recovery',
};

export interface SingleAgentOptions {
  readonly arm: SingleAgentArm;
  readonly model: ModelPort;
  readonly maxTurns?: number;
  /** Harness around the agent's tool session (a candidate configuration's knobs). */
  readonly wrapSession?: (inner: ArmToolSession) => ArmToolSession;
}

/**
 * A single agent run in the harness loop. D1 executes one tool call per model
 * turn; D2 and D5 every call of a turn concurrently (D5 also gets the evidence
 * layer from the runner). The conversation carries over from the initial to
 * the final phase.
 */
export function singleAgentDriver(opts: SingleAgentOptions): ArmDriver {
  const agentId = 'agent';
  let session: ArmToolSession | null = null;
  let history: readonly AgentMessage[] = [];
  return {
    arm: opts.arm,
    label: `${opts.arm} single agent, ${SINGLE_AGENT_LABEL[opts.arm]} (${opts.model.model.tier} model)`,
    model: opts.model.model,
    async runPhase(ctx) {
      if (!session) {
        const inner = await ctx.tools.connect(agentId);
        session = opts.wrapSession ? opts.wrapSession(inner) : inner;
      }
      const out = await runAgentLoop({
        agent_id: agentId,
        model: opts.model,
        session,
        concurrency: opts.arm === 'D1' ? 'sequential' : 'parallel',
        ctx,
        history,
        maxTurns: opts.maxTurns,
      });
      history = out.messages;
    },
    async close() {
      await session?.close();
    },
  };
}

/** The scripted-tier single agents: D1 asks for one call per turn, D2 for every pending call. */
export function scriptedSingleAgent(arm: 'D1' | 'D2'): ArmDriver {
  return singleAgentDriver({
    arm,
    model: scriptedModel({ callsPerTurn: arm === 'D1' ? 'one' : 'all' }),
  });
}
