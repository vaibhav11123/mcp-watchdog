/**
 * Gemini CLI qualification for Fleet Doctor arms (FD-10). Pure: scripted
 * policies, interval analysis and verdicts. The runners that drive the real
 * host are `qualifyGeminiParallelCalls` and `qualifyGeminiNativeDelegation`
 * in `qualify.ts`.
 *
 * Two questions, asked of the pinned host with a scripted model:
 * - D2: when one model turn carries several function calls, does the host
 *   execute them concurrently and return every response in the next turn?
 * - D4: when one parent turn carries k `invoke_agent` calls, does each native
 *   child get its own model session and its own MCP server from its agent
 *   definition, run concurrently with its siblings, and report back?
 *
 * A scripted route qualifies the host mechanism only. Whether a live model
 * chooses parallel calls or delegation is a separate, per-route question.
 *
 * Importable without the vscode module.
 */

import {
  allFunctionResponses,
  lastFunctionResponses,
  type ScriptedGeminiPolicy,
  type ScriptedGeminiRequest,
} from '../mock/scriptedGeminiServer';

export const SWARM_QUALIFICATION_SCHEMA = 'mcp-watchdog/fleet-swarm-qualification/v1' as const;

/** Models reserved for signed experiments; qualification never sends them a request. */
export const RESERVED_LIVE_MODELS: readonly string[] = ['gemini-3.5-flash-lite'];

export const DELEGATION_CHILD_COUNTS = [1, 2, 4, 8] as const;
export type DelegationChildCount = (typeof DELEGATION_CHILD_COUNTS)[number];

export const QUALIFY_SERVER_KEY = 'fdq';
export const PROBE_TOOL = `mcp_${QUALIFY_SERVER_KEY}_slow_probe`;

export function qualifyChildName(i: number): string {
  return `fdq-child-${i + 1}`;
}

export function qualifyChildServerKey(i: number): string {
  return `${QUALIFY_SERVER_KEY}${i + 1}`;
}

export function qualifyChildBody(i: number): string {
  return `You are ${qualifyChildName(i)}. Call slow_probe once with your label, then complete the task.`;
}

/** Throws for a reserved model; called before any live route is contacted. */
export function assertQualificationModel(model: string): void {
  if (RESERVED_LIVE_MODELS.includes(model))
    throw new Error(`${model} is reserved for a signed experiment and is never used to qualify`);
}

export interface ProbeInterval {
  readonly agent: string;
  readonly label: string;
  readonly start_ms: number;
  readonly end_ms: number;
}

export function parseProbeLog(text: string): ProbeInterval[] {
  return text
    .split('\n')
    .filter((l) => l.trim() !== '')
    .map((l) => JSON.parse(l) as ProbeInterval);
}

/** Largest number of intervals open at one instant (touching ends do not overlap). */
export function maxOverlap(intervals: readonly { start_ms: number; end_ms: number }[]): number {
  const points = intervals.flatMap((i) => [
    { t: i.start_ms, d: 1 },
    { t: i.end_ms, d: -1 },
  ]);
  points.sort((a, b) => a.t - b.t || a.d - b.d);
  let open = 0;
  let max = 0;
  for (const p of points) {
    open += p.d;
    max = Math.max(max, open);
  }
  return max;
}

/** Scripted parent that sends `k` probe calls in its first turn, then stops. */
export function parallelCallsPolicy(k: number): ScriptedGeminiPolicy {
  return (req) => {
    if (allFunctionResponses(req.contents).length === 0) {
      const tool = req.toolNames.find((n) => n === PROBE_TOOL);
      if (!tool) return { agent: 'parent', text: `missing ${PROBE_TOOL}` };
      return {
        agent: 'parent',
        calls: Array.from({ length: k }, (_, i) => ({
          name: tool,
          args: { label: `call-${i + 1}` },
        })),
      };
    }
    return { agent: 'parent', text: 'qualification finished' };
  };
}

/** The child a request belongs to, from its own agent body; null for the parent. */
export function delegationAgentOf(req: ScriptedGeminiRequest, k: number): number | null {
  for (let i = 0; i < k; i += 1) if (req.systemText.includes(qualifyChildBody(i))) return i;
  return null;
}

/** Scripted parent that delegates to `k` children in one turn; each child probes once. */
export function delegationPolicy(k: number): ScriptedGeminiPolicy {
  return (req) => {
    const child = delegationAgentOf(req, k);
    if (child === null) {
      if (allFunctionResponses(req.contents).length === 0)
        return {
          agent: 'parent',
          calls: Array.from({ length: k }, (_, i) => ({
            name: 'invoke_agent',
            args: { agent_name: qualifyChildName(i), prompt: `probe ${i + 1}` },
          })),
        };
      return { agent: 'parent', text: 'qualification finished' };
    }
    const agent = qualifyChildName(child);
    const probe = req.toolNames.find((n) => n === `mcp_${qualifyChildServerKey(child)}_slow_probe`);
    const responses = allFunctionResponses(req.contents);
    if (responses.length === 0 && probe)
      return { agent, calls: [{ name: probe, args: { label: agent } }] };
    if (req.toolNames.includes('complete_task') && lastFunctionResponses(req.contents).length > 0)
      return { agent, calls: [{ name: 'complete_task', args: { result: `${agent} ok` } }] };
    return { agent, text: `${agent} ok` };
  };
}

export type ParallelVerdict = 'concurrent' | 'partial' | 'sequential' | 'not_executed';

export interface ParallelCallsResult {
  readonly offered_in_one_turn: number;
  readonly executed: number;
  readonly max_overlap: number;
  /** Every response came back to the model in the single next request. */
  readonly responses_in_next_turn: number;
  readonly verdict: ParallelVerdict;
}

export function parallelVerdict(
  offered: number,
  intervals: readonly ProbeInterval[],
  responsesInNextTurn: number,
): ParallelCallsResult {
  const overlap = maxOverlap(intervals);
  const executed = intervals.length;
  const verdict: ParallelVerdict =
    executed < offered || responsesInNextTurn < offered
      ? 'not_executed'
      : overlap >= offered
        ? 'concurrent'
        : overlap > 1
          ? 'partial'
          : 'sequential';
  return {
    offered_in_one_turn: offered,
    executed,
    max_overlap: overlap,
    responses_in_next_turn: responsesInNextTurn,
    verdict,
  };
}

export type DelegationVerdict = 'native_concurrent' | 'native_serialized' | 'not_delegated';

export interface DelegationResult {
  readonly children: number;
  readonly invoked: number;
  /** Model requests per child, attributed from each child's own system instruction. */
  readonly child_model_requests: Readonly<Record<string, number>>;
  /** Tools each child was offered (its own server and `complete_task` only, when isolated). */
  readonly child_tools: Readonly<Record<string, readonly string[]>>;
  readonly child_tools_isolated: boolean;
  /** Probe calls served by each child's own MCP server process. */
  readonly child_probe_calls: Readonly<Record<string, number>>;
  readonly max_child_overlap: number;
  readonly results_returned: number;
  readonly verdict: DelegationVerdict;
}

export interface DelegationEvidence {
  readonly children: number;
  readonly invokeAgentCalls: number;
  readonly requests: readonly { readonly agent: string; readonly tools: readonly string[] }[];
  readonly intervals: readonly ProbeInterval[];
  /** Parent-side `invoke_agent` response texts. */
  readonly results: readonly string[];
}

export function delegationVerdict(e: DelegationEvidence): DelegationResult {
  const names = Array.from({ length: e.children }, (_, i) => qualifyChildName(i));
  const requests: Record<string, number> = {};
  const tools: Record<string, string[]> = {};
  const probes: Record<string, number> = {};
  for (const n of names) {
    requests[n] = e.requests.filter((r) => r.agent === n).length;
    tools[n] = [...new Set(e.requests.filter((r) => r.agent === n).flatMap((r) => r.tools))].sort();
    probes[n] = e.intervals.filter((i) => i.agent === n).length;
  }
  const isolated = names.every((n, i) =>
    (tools[n] ?? []).every(
      (t) => t === 'complete_task' || t === `mcp_${qualifyChildServerKey(i)}_slow_probe`,
    ),
  );
  const returned = names.filter((n) =>
    e.results.some((r) => r.includes(`Subagent '${n}' finished`)),
  ).length;
  const overlap = maxOverlap(e.intervals);
  const allRan =
    e.invokeAgentCalls === e.children &&
    names.every((n) => (requests[n] ?? 0) > 0 && (probes[n] ?? 0) > 0) &&
    returned === e.children &&
    isolated;
  const verdict: DelegationVerdict = !allRan
    ? 'not_delegated'
    : e.children === 1 || overlap >= e.children
      ? 'native_concurrent'
      : 'native_serialized';
  return {
    children: e.children,
    invoked: e.invokeAgentCalls,
    child_model_requests: requests,
    child_tools: tools,
    child_tools_isolated: isolated,
    child_probe_calls: probes,
    max_child_overlap: overlap,
    results_returned: returned,
    verdict,
  };
}

export interface RouteQualification {
  readonly route: string;
  readonly kind: 'scripted' | 'live';
  readonly status: 'qualified' | 'not_qualified' | 'pending_live';
  readonly note: string;
}

/**
 * Live routes for qualifying model-chosen parallel calls (D2) and native
 * delegation (D4) on Gemini CLI. Free tier only; the reserved model is never
 * listed here (`assertQualificationModel`).
 */
export const FREE_LIVE_ROUTES: readonly RouteQualification[] = [
  {
    route: 'gemini-cli/gemini-3.8-flash',
    kind: 'live',
    status: 'pending_live',
    note: 'Next live route: Gemini API free tier, tool-qualified, 5 RPM. One parent turn plus K child sessions per delegation check, paced through the x9 model proxy.',
  },
];

export interface SwarmQualificationPacket {
  readonly schema: typeof SWARM_QUALIFICATION_SCHEMA;
  readonly work_order: 'FD-10';
  readonly host: { readonly name: 'gemini-cli'; readonly version: string };
  readonly model_route: 'scripted (mock/scriptedGeminiServer.ts)';
  readonly probe_delay_ms: number;
  readonly parallel_function_calls: ParallelCallsResult;
  readonly native_delegation: readonly DelegationResult[];
  readonly routes: readonly RouteQualification[];
  readonly scope: string;
}
