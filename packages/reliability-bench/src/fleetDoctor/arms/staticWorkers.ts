/**
 * D3: harness-spawned standalone workers (FD-10). The harness reads the
 * inventory, splits the connections into a fixed partition across K workers,
 * runs each worker as its own agent loop (parallel tool calls, its own MCP
 * session), and merges their reports with one synthesis model turn that
 * submits the arm's report. This is the static-parallelism control for D4,
 * not native delegation: the host never decides to delegate.
 *
 * Importable without the vscode module.
 */

import { runAgentLoop, type AgentMessage, type ModelPort } from './agentLoop';
import { partitionConnections } from './scriptedDiagnoser';
import { scriptedDiagnoserModel } from './scriptedModel';
import { phaseTask } from './task';
import type { ArmDriver, ArmPhase, ArmPhaseContext, ArmToolSession } from './types';

export const STATIC_WORKER_COUNTS = [1, 2, 4, 8] as const;

export const D3_HARNESS_AGENT = 'd3-harness';
export const D3_SYNTHESIS_AGENT = 'd3-synthesis';
export const d3WorkerId = (i: number) => `d3-worker-${i + 1}`;

export interface StaticWorkersOptions {
  /** Worker count K; default 4. */
  readonly workers?: number;
  /** Default: the scripted diagnoser. */
  readonly model?: ModelPort;
  readonly maxTurns?: number;
}

/** The synthesis prompt: the phase's common task, then every worker's last message. */
export function synthesisPrompt(
  phase: ArmPhase,
  reports: readonly { worker: string; text: string | null }[],
): string {
  return [
    phaseTask('D1', phase),
    'Workers investigated fixed parts of the fleet. Merge their reports into one report, group shared causes across workers, and submit it.',
    ...reports.map((r) => `--- ${r.worker} ---\n${r.text ?? '(no report)'}`),
  ].join('\n');
}

function lastModelText(messages: readonly AgentMessage[]): string | null {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i];
    if (m?.role === 'model' && m.text) return m.text;
  }
  return null;
}

function connectionIds(text: string): string[] {
  const v = JSON.parse(text) as { connections?: { connection_id?: unknown }[] };
  return (v.connections ?? []).flatMap((c) =>
    typeof c.connection_id === 'string' ? [c.connection_id] : [],
  );
}

export function createStaticWorkersDriver(opts: StaticWorkersOptions = {}): ArmDriver {
  const k = opts.workers ?? 4;
  if (!Number.isInteger(k) || k < 1) throw new Error(`D3 needs a positive worker count, got ${k}`);
  const model =
    opts.model ??
    scriptedDiagnoserModel((agentId) => (agentId === D3_SYNTHESIS_AGENT ? 'synthesis' : 'worker'));
  const sessions = new Map<string, ArmToolSession>();
  const histories = new Map<string, readonly AgentMessage[]>();

  async function session(ctx: ArmPhaseContext, agentId: string): Promise<ArmToolSession> {
    let s = sessions.get(agentId);
    if (!s) {
      s = await ctx.tools.connect(agentId);
      sessions.set(agentId, s);
    }
    return s;
  }

  return {
    arm: 'D3',
    label: `D3 static workers x${k} (harness-spawned standalone workers, fixed partition; not native delegation)`,
    model: model.model,

    async runPhase(ctx) {
      const harness = await session(ctx, D3_HARNESS_AGENT);
      const inventory = await harness.call('list_connections', {});
      if (inventory.is_error) throw new Error(`list_connections failed: ${inventory.text}`);
      const parts = partitionConnections(connectionIds(inventory.text), k);

      const reports = await Promise.all(
        parts.map(async (partition, i) => {
          const worker = d3WorkerId(i);
          ctx.record({
            kind: 'delegation',
            agent_id: D3_HARNESS_AGENT,
            action: 'assign',
            child_id: worker,
            connection_ids: partition,
          });
          try {
            const result = await runAgentLoop({
              agent_id: worker,
              model,
              session: await session(ctx, worker),
              concurrency: 'parallel',
              ctx: { ...ctx, task: phaseTask('D3', ctx.phase, { partition }) },
              history: histories.get(worker),
              maxTurns: opts.maxTurns,
            });
            histories.set(worker, result.messages);
            const ok = result.stop === 'model_done';
            ctx.record({
              kind: 'delegation',
              agent_id: D3_HARNESS_AGENT,
              action: ok ? 'complete' : 'fail',
              child_id: worker,
              detail: `${result.stop} after ${result.turns} turns, ${result.tool_calls_executed} tool calls`,
            });
            return { worker, text: lastModelText(result.messages) };
          } catch (err) {
            ctx.record({
              kind: 'delegation',
              agent_id: D3_HARNESS_AGENT,
              action: 'fail',
              child_id: worker,
              detail: (err as Error).message,
            });
            return { worker, text: null };
          }
        }),
      );
      if (ctx.signal.aborted) return;

      const synthesis = await session(ctx, D3_SYNTHESIS_AGENT);
      const result = await runAgentLoop({
        agent_id: D3_SYNTHESIS_AGENT,
        model,
        session: synthesis,
        concurrency: 'parallel',
        ctx: { ...ctx, task: synthesisPrompt(ctx.phase, reports) },
        maxTurns: opts.maxTurns ?? 4,
      });
      ctx.record({
        kind: 'delegation',
        agent_id: D3_HARNESS_AGENT,
        action: 'merge',
        child_id: D3_SYNTHESIS_AGENT,
        detail: `${reports.filter((r) => r.text !== null).length}/${reports.length} worker reports; ${result.stop}`,
      });
    },

    async close() {
      await Promise.all([...sessions.values()].map((s) => s.close().catch(() => undefined)));
      sessions.clear();
      histories.clear();
    },
  };
}
