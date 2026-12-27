/**
 * A harness agent loop: a model behind `ModelPort` calls the diagnostic tools
 * through an MCP session until it stops calling tools. Used by single agents
 * run in the harness (D1/D2) and by harness-spawned workers (D3).
 *
 * Concurrency is the only thing D1 and D2 differ in (OD-6): `sequential`
 * executes one tool call per model turn, `parallel` executes every call of a
 * turn concurrently.
 *
 * Importable without the vscode module.
 */

import type { ToolDefinition } from '../diagnosticTools/tools';
import type { ArmModel, ArmPhaseContext, ArmToolSession, ToolCallOutput } from './types';

export interface ToolCallRequest {
  readonly id: string;
  readonly name: string;
  readonly args: Record<string, unknown>;
}

export type AgentMessage =
  | { readonly role: 'user'; readonly text: string }
  | {
      readonly role: 'model';
      readonly text: string | null;
      readonly tool_calls: readonly ToolCallRequest[];
    }
  | {
      readonly role: 'tool';
      readonly call_id: string;
      readonly name: string;
      readonly text: string;
      readonly is_error: boolean;
    };

export interface ModelTurn {
  readonly text: string | null;
  readonly tool_calls: readonly ToolCallRequest[];
  readonly usage?: { readonly input_tokens: number; readonly output_tokens: number };
}

export interface ModelTurnRequest {
  readonly agent_id: string;
  readonly messages: readonly AgentMessage[];
  readonly tools: readonly ToolDefinition[];
  readonly signal: AbortSignal;
}

/** A model: scripted (deterministic policy) or a live provider adapter. */
export interface ModelPort {
  readonly model: ArmModel;
  turn(req: ModelTurnRequest): Promise<ModelTurn>;
}

export type ToolConcurrency = 'sequential' | 'parallel';

export const SEQUENTIAL_REFUSAL =
  'not executed: this agent executes one tool call per model turn; call it again in a later turn';

export interface AgentLoopOptions {
  readonly agent_id: string;
  readonly model: ModelPort;
  readonly session: ArmToolSession;
  readonly concurrency: ToolConcurrency;
  readonly ctx: ArmPhaseContext;
  /** Conversation so far; the phase task is appended as a user message. */
  readonly history?: readonly AgentMessage[];
  /** Default 200. */
  readonly maxTurns?: number;
}

export type AgentLoopStop = 'model_done' | 'max_turns' | 'aborted' | 'budget_stop';

export interface AgentLoopResult {
  readonly messages: readonly AgentMessage[];
  readonly turns: number;
  readonly tool_calls_executed: number;
  readonly stop: AgentLoopStop;
}

const isBudgetStop = (out: ToolCallOutput) => out.is_error && out.text.includes('budget_stop');

export async function runAgentLoop(opts: AgentLoopOptions): Promise<AgentLoopResult> {
  const { ctx, session, agent_id } = opts;
  const messages: AgentMessage[] = [...(opts.history ?? []), { role: 'user', text: ctx.task }];
  const maxTurns = opts.maxTurns ?? 200;
  let turns = 0;
  let executedTotal = 0;
  while (turns < maxTurns) {
    if (ctx.signal.aborted) return done('aborted');
    const turn = await opts.model.turn({
      agent_id,
      messages,
      tools: ctx.tools.definitions,
      signal: ctx.signal,
    });
    turns += 1;
    if (turn.usage) ctx.usage({ agent_id, ...turn.usage });
    messages.push({ role: 'model', text: turn.text, tool_calls: turn.tool_calls });
    const executed =
      opts.concurrency === 'sequential' ? turn.tool_calls.slice(0, 1) : turn.tool_calls;
    ctx.record({
      kind: 'model_turn',
      agent_id,
      turn: turns,
      tool_calls: turn.tool_calls.length,
      executed: executed.length,
    });
    if (turn.tool_calls.length === 0) return done('model_done');
    if (ctx.signal.aborted) return done('aborted');

    const outputs = await Promise.all(
      executed.map((c) =>
        session.call(c.name, c.args).catch(
          (err: unknown): ToolCallOutput => ({
            text: `tool call failed: ${(err as Error).message}`,
            is_error: true,
          }),
        ),
      ),
    );
    executedTotal += executed.length;
    turn.tool_calls.forEach((c, i) => {
      const out = outputs[i] ?? { text: SEQUENTIAL_REFUSAL, is_error: true };
      messages.push({ role: 'tool', call_id: c.id, name: c.name, ...out });
    });
    if (outputs.some(isBudgetStop)) return done('budget_stop');
  }
  return done('max_turns');

  function done(stop: AgentLoopStop): AgentLoopResult {
    return { messages, turns, tool_calls_executed: executedTotal, stop };
  }
}
