/**
 * The scripted diagnoser behind `ModelPort`, for harness agent loops (D3
 * workers and D3's synthesis step). Each turn is decided from the messages
 * alone; tool results before the latest user message belong to an earlier
 * phase and are ignored, so the final phase re-observes.
 *
 * Importable without the vscode module.
 */

import type { AgentMessage, ModelPort, ModelTurn, ModelTurnRequest } from './agentLoop';
import {
  SCRIPTED_DIAGNOSER_ID,
  decodeDrafts,
  diagnose,
  encodeDrafts,
  mergeDrafts,
  observationRequests,
  parseAssignment,
  phaseIsFinal,
  rootsProbeRequests,
  type ToolRequest,
  type ToolResult,
} from './scriptedDiagnoser';

/**
 * `worker`: observe the assigned connections, then report drafts as text.
 * `synthesis`: merge the drafts in its prompt and submit them.
 * `solo`: observe every connection, then submit.
 */
export type ScriptedRole = 'worker' | 'synthesis' | 'solo';

const tokens = (chars: number) => Math.ceil(chars / 4);

function currentPhase(messages: readonly AgentMessage[]): {
  prompt: string;
  results: ToolResult[];
} {
  let at = -1;
  messages.forEach((m, i) => {
    if (m.role === 'user') at = i;
  });
  const prompt = at >= 0 ? (messages[at] as { text: string }).text : '';
  const results = messages
    .slice(at + 1)
    .flatMap((m) => (m.role === 'tool' ? [{ name: m.name, text: m.text }] : []));
  return { prompt, results };
}

function connectionIds(results: readonly ToolResult[]): string[] | null {
  const r = results.find((x) => x.name === 'list_connections');
  if (!r) return null;
  try {
    const v = JSON.parse(r.text) as { connections?: { connection_id?: unknown }[] };
    return (v.connections ?? []).flatMap((c) =>
      typeof c.connection_id === 'string' ? [c.connection_id] : [],
    );
  } catch {
    return [];
  }
}

/** One scripted step over the current phase's prompt and tool results. */
export function scriptedStep(
  role: ScriptedRole,
  prompt: string,
  results: readonly ToolResult[],
): { calls: ToolRequest[]; text: string | null } {
  if (role === 'synthesis') {
    if (results.some((r) => r.name === 'submit_finding')) return { calls: [], text: 'submitted' };
    return {
      calls: [
        {
          name: 'submit_finding',
          args: { final: phaseIsFinal(prompt), findings: mergeDrafts(decodeDrafts(prompt)) },
        },
      ],
      text: null,
    };
  }
  if (results.some((r) => r.name === 'submit_finding')) return { calls: [], text: 'submitted' };
  const observed = results.some((r) => r.name !== 'list_connections');
  if (!observed) {
    const assigned = parseAssignment(prompt) ?? connectionIds(results);
    if (assigned === null) return { calls: [{ name: 'list_connections', args: {} }], text: null };
    return { calls: observationRequests(assigned), text: null };
  }
  if (!results.some((r) => r.name === 'probe_tool')) {
    const probes = rootsProbeRequests(results);
    if (probes.length > 0) return { calls: probes, text: null };
  }
  const drafts = diagnose(results);
  if (role === 'worker') return { calls: [], text: encodeDrafts(drafts) };
  return {
    calls: [
      {
        name: 'submit_finding',
        args: { final: phaseIsFinal(prompt), findings: mergeDrafts(drafts) },
      },
    ],
    text: null,
  };
}

/** A `ModelPort` running the scripted diagnoser; `roleOf` picks the role per agent id. */
export function scriptedDiagnoserModel(roleOf: (agentId: string) => ScriptedRole): ModelPort {
  return {
    model: { tier: 'scripted', id: SCRIPTED_DIAGNOSER_ID },
    turn(req: ModelTurnRequest): Promise<ModelTurn> {
      const { prompt, results } = currentPhase(req.messages);
      const step = scriptedStep(roleOf(req.agent_id), prompt, results);
      const turn = req.messages.length;
      const tool_calls = step.calls.map((c, i) => ({ id: `${req.agent_id}-t${turn}-${i}`, ...c }));
      return Promise.resolve({
        text: step.text,
        tool_calls,
        usage: {
          input_tokens: tokens(JSON.stringify(req.messages).length),
          output_tokens: tokens(JSON.stringify({ t: step.text, c: step.calls }).length),
        },
      });
    },
  };
}
