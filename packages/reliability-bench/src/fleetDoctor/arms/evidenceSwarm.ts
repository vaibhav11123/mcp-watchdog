/**
 * D6: a native adaptive swarm with Watchdog's evidence-aware recovery, on the
 * same pinned Gemini CLI host as D4 (`nativeSwarm.ts`). The parent has the
 * diagnostic server in its MCP config and up to eight child agent definitions;
 * it delegates with the host's own `invoke_agent`. The diagnostic server is
 * the D5/D6 one: `inspect_history` and `revalidate` carry evidence states and
 * the revalidation plan.
 *
 * The scripted tier puts a deterministic evidence-aware policy behind the
 * Gemini API:
 *
 * - Initial phase: list the connections and pick K children
 *   (`adaptiveChildren`, or a fixed K). With K = 1 the parent observes every
 *   connection itself; otherwise each child observes its assignment and
 *   returns its claims, and the parent groups them into findings. Either way
 *   the parent submits findings, `healthy` included, with `final: false`.
 * - Final phase: the parent continues its initial-phase session
 *   (`--resume latest`), so it knows what it claimed, as D5's agent does. It
 *   reads `inspect_history`, re-runs the revalidation plan with `revalidate`
 *   until the plan is empty, re-observes the kinds it does not hold on any
 *   connection it revalidated, and re-derives those connections' findings.
 *   Other findings are carried from its initial submission. A finding whose
 *   cited evidence the layer does not call Current is Indeterminate.
 *
 * Each turn is decided from the host conversation alone. Importable without
 * the vscode module.
 */

import {
  functionResponseText,
  type GeminiContent,
  type ScriptedGeminiPolicy,
  type ScriptedGeminiReply,
} from '../../mock/scriptedGeminiServer';
import { adaptiveChildren } from '../screening/episodeModel';
import { fromLevels, type CandidateConfig } from '../screening/candidate';
import type { AgentMessage, ToolCallRequest } from './agentLoop';
import {
  DEFAULT_RECOVERY_ROUNDS,
  EVIDENCE_AWARE_MODEL_ID,
  evidenceAwareClaims,
  evidenceAwareFindings,
  pendingRevalidations,
  readTranscript,
  withStates,
  type EvidenceAwareFinding,
  type Transcript,
} from './evidenceAware';
import { findingsFromClaims, type ArmClaim, type FindingInput } from './findings';
import {
  NATIVE_CHILD_COUNTS,
  createNativeSwarmDriver,
  swarmNames,
  toolPrefix,
  type NativeSwarmOptions,
  type SwarmNames,
} from './nativeSwarm';
import { PRODUCER_TOOLS, groupByConnection } from './observations';
import { assignmentSentence, parseAssignment, partitionConnections } from './scriptedDiagnoser';
import type { ArmDriver, ArmEvent } from './types';

export const D6_NAMES: SwarmNames = swarmNames('D6');
/** Agent definitions the D6 parent is offered; it invokes 1, 2, 4 or 8 of them. */
export const D6_MAX_CHILDREN = Math.max(...NATIVE_CHILD_COUNTS);
export const D6_CLAIMS_TAG = 'FD-D6-CLAIMS';

/** The campaign's own D6 settings (adaptive delegation, selective recovery, everything else off). */
export const CAMPAIGN_D6: CandidateConfig = fromLevels(
  { A: 1, B: -1, C: -1, D: 1, E: -1, F: -1 },
  'campaign-D6',
  'design',
);

const HOST_TOOL = /^mcp_fdiag\d*_(.+)$/;
const CHILD_ROLE = /You are (d6-child-\d+), a Fleet Doctor investigation subagent/;
const GOAL = /Termination Reason: GOAL/;
const KINDS = ['process', 'handshake', 'catalog', 'access'] as const;
const PRODUCER_OF: Readonly<Record<(typeof KINDS)[number], string>> = {
  process: 'probe_process',
  handshake: 'inspect_handshake',
  catalog: 'inspect_catalog',
  access: 'inspect_access',
};

/** Notes the host injects as user turns (loop detection); they do not start a phase. */
const HOST_SYSTEM_NOTE = 'System: ';

const bare = (name: string) => HOST_TOOL.exec(name)?.[1] ?? name;

/**
 * The host conversation as agent-loop messages: user text turns, model turns
 * with their function calls, and one tool message per function response
 * (paired by the host's call id, else by order).
 */
export function geminiMessages(contents: readonly GeminiContent[]): AgentMessage[] {
  const out: AgentMessage[] = [];
  const pending: { id: string; name: string }[] = [];
  let seq = 0;
  for (const c of contents) {
    const parts = c.parts ?? [];
    if (c.role === 'model') {
      const tool_calls: ToolCallRequest[] = parts.flatMap((p) => {
        const fc = p.functionCall as { id?: unknown; name?: unknown; args?: unknown } | undefined;
        if (!fc || typeof fc.name !== 'string') return [];
        const id = typeof fc.id === 'string' ? fc.id : `g${++seq}`;
        pending.push({ id, name: fc.name });
        return [
          {
            id,
            name: bare(fc.name),
            args: (fc.args ?? {}) as Record<string, unknown>,
          },
        ];
      });
      const text = parts.flatMap((p) => (typeof p.text === 'string' ? [p.text] : [])).join('\n');
      out.push({ role: 'model', text: text || null, tool_calls });
      continue;
    }
    const responses = parts.filter((p) => p.functionResponse);
    if (responses.length === 0) {
      const text = parts
        .flatMap((p) =>
          typeof p.text === 'string' && !p.text.startsWith(HOST_SYSTEM_NOTE) ? [p.text] : [],
        )
        .join('\n');
      if (text) out.push({ role: 'user', text });
      continue;
    }
    for (const p of responses) {
      const fr = p.functionResponse!;
      const name = typeof fr.name === 'string' ? fr.name : '';
      const at =
        typeof fr.id === 'string'
          ? pending.findIndex((x) => x.id === fr.id)
          : pending.findIndex((x) => x.name === name);
      const call = at >= 0 ? pending.splice(at, 1)[0]! : { id: `g${++seq}`, name };
      const response = fr.response as { error?: unknown } | null | undefined;
      out.push({
        role: 'tool',
        call_id: call.id,
        name: bare(name),
        text: functionResponseText(fr.response),
        is_error: response !== null && typeof response === 'object' && 'error' in response,
      });
    }
  }
  return out;
}

function firstUserText(messages: readonly AgentMessage[]): string {
  const m = messages.find((x) => x.role === 'user');
  return m?.role === 'user' ? m.text : '';
}

export function encodeClaims(claims: readonly ArmClaim[]): string {
  return `${D6_CLAIMS_TAG} ${JSON.stringify(claims)}`;
}

export function decodeClaims(text: string): ArmClaim[] {
  const out: ArmClaim[] = [];
  for (const line of text.split('\n')) {
    const at = line.indexOf(`${D6_CLAIMS_TAG} `);
    if (at < 0) continue;
    try {
      const v = JSON.parse(line.slice(at + D6_CLAIMS_TAG.length + 1)) as unknown;
      if (Array.isArray(v)) out.push(...(v as ArmClaim[]));
    } catch {
      // Not a claims line.
    }
  }
  return out;
}

/** The parent's most recent `final: false` submission, from its own function calls. */
function initialSubmission(messages: readonly AgentMessage[]): FindingInput[] {
  let found: FindingInput[] = [];
  for (const m of messages)
    if (m.role === 'model')
      for (const c of m.tool_calls)
        if (c.name === 'submit_finding' && c.args.final === false && Array.isArray(c.args.findings))
          found = c.args.findings as FindingInput[];
  return found.map((f) => ({ ...f, state: 'Current' }));
}

/** This phase's `invoke_agent` results, oldest first. */
function delegated(messages: readonly AgentMessage[]): string[] {
  let start = 0;
  messages.forEach((m, i) => {
    if (m.role === 'user') start = i;
  });
  return messages
    .slice(start + 1)
    .flatMap((m) => (m.role === 'tool' && m.name === 'invoke_agent' ? [m.text] : []));
}

export interface EvidenceSwarmPolicyOptions {
  /** Fixed K (1, 2, 4 or 8); default `adaptiveChildren(CAMPAIGN_D6, connections)`. */
  readonly children?: number;
  readonly maxRecoveryRounds?: number;
}

export function childCount(opts: EvidenceSwarmPolicyOptions, connections: number): number {
  const k = opts.children ?? adaptiveChildren(CAMPAIGN_D6, connections);
  return Math.max(1, Math.min(k, D6_MAX_CHILDREN, connections));
}

/** Final phase: the findings to submit once recovery is done, or the observations still to make. */
export function finalStep(
  t: Transcript,
  mine: readonly string[],
  initial: readonly FindingInput[],
): { observe: ToolCallRequest[] } | { findings: EvidenceAwareFinding[] } {
  const states = t.history?.states ?? null;
  const revalidatedConnections = new Set(
    [...t.revalidated].flatMap((id) => {
      const c = t.history?.connectionOf.get(id);
      return c ? [c] : [];
    }),
  );
  const byConnection = groupByConnection(t.views);
  const observe: ToolCallRequest[] = [];
  for (const id of mine) {
    if (!revalidatedConnections.has(id)) continue;
    const held = byConnection.get(id);
    for (const kind of KINDS)
      if (!held?.[kind] && !t.done.has(`${PRODUCER_OF[kind]}:${id}`))
        observe.push({
          id: `${PRODUCER_OF[kind]}:${id}`,
          name: PRODUCER_OF[kind],
          args: { connection_id: id },
        });
  }
  if (observe.length > 0) return { observe };
  const derived = mine.filter((id) => {
    const held = byConnection.get(id);
    return KINDS.every((k) => held?.[k]);
  });
  const carried = initial.filter((f) => !f.connection_ids.some((c) => derived.includes(c)));
  return {
    findings: [...evidenceAwareFindings(derived, t.views, states), ...withStates(carried, states)],
  };
}

/** The scripted D6 policy behind the Gemini API: the parent and every child. */
export function evidenceSwarmPolicy(
  opts: EvidenceSwarmPolicyOptions = {},
  record: (event: ArmEvent) => void = () => undefined,
): ScriptedGeminiPolicy {
  const maxRounds = opts.maxRecoveryRounds ?? DEFAULT_RECOVERY_ROUNDS;
  return (req): ScriptedGeminiReply => {
    const prefix = toolPrefix(req.toolNames);
    const messages = geminiMessages(req.contents);
    const t = readTranscript(messages);
    const call = (name: string, args: Record<string, unknown>) => ({
      name: name === 'invoke_agent' || name === 'complete_task' ? name : `${prefix}${name}`,
      args,
    });
    const child = CHILD_ROLE.exec(req.systemText)?.[1];

    if (child) {
      if (messages.some((m) => m.role === 'tool' && m.name === 'complete_task'))
        return { agent: child, text: 'done' };
      const assigned = parseAssignment(firstUserText(messages)) ?? [];
      const pending = assigned.flatMap((connection_id) =>
        PRODUCER_TOOLS.filter((tool) => !t.done.has(`${tool}:${connection_id}`)).map((tool) =>
          call(tool, { connection_id }),
        ),
      );
      if (pending.length > 0) return { agent: child, calls: pending };
      return {
        agent: child,
        calls: [
          call('complete_task', { result: encodeClaims(evidenceAwareClaims(assigned, t.views)) }),
        ],
      };
    }

    const agent = D6_NAMES.parent;
    if (t.submitted || t.stopped) return { agent, text: 'Report submitted.' };
    if (t.connections === null) return { agent, calls: [call('list_connections', {})] };
    const mine = [...t.connections];
    const submit = (findings: readonly unknown[]) => ({
      agent,
      calls: [call('submit_finding', { final: t.final, findings })],
    });

    if (!t.final) {
      const k = childCount(opts, mine.length);
      if (k === 1) {
        const pending = mine.flatMap((connection_id) =>
          PRODUCER_TOOLS.filter((tool) => !t.done.has(`${tool}:${connection_id}`)).map((tool) =>
            call(tool, { connection_id }),
          ),
        );
        if (pending.length > 0) return { agent, calls: pending };
        return submit(evidenceAwareFindings(mine, t.views, null));
      }
      const results = delegated(messages);
      if (results.length === 0) {
        const parts = partitionConnections(mine, k);
        parts.forEach((connection_ids, i) =>
          record({
            kind: 'delegation',
            agent_id: agent,
            action: 'assign',
            child_id: D6_NAMES.child(i),
            connection_ids,
          }),
        );
        return {
          agent,
          calls: parts.map((connection_ids, i) =>
            call('invoke_agent', {
              agent_name: D6_NAMES.child(i),
              prompt: `${assignmentSentence(connection_ids)} Use the fleet-diagnostics tools, then call complete_task with your claims.`,
            }),
          ),
        };
      }
      for (const r of results) {
        const id = /Subagent '([^']+)'/.exec(r)?.[1];
        const ok = GOAL.test(r);
        record({
          kind: 'delegation',
          agent_id: agent,
          action: ok ? 'complete' : 'fail',
          ...(id ? { child_id: id } : {}),
          ...(ok ? {} : { detail: r.slice(0, 300) }),
        });
      }
      const claims = results.flatMap(decodeClaims);
      record({
        kind: 'delegation',
        agent_id: agent,
        action: 'merge',
        detail: `${claims.length} claims from ${results.length} children`,
      });
      return submit(findingsFromClaims(claims));
    }

    if (t.historyTruncated && !t.revalidatedSinceHistory)
      return {
        agent,
        calls: mine.map((connection_id) => call('inspect_history', { connection_id })),
      };
    const plan = pendingRevalidations(t, mine, maxRounds);
    if (plan === null) return { agent, calls: [call('inspect_history', {})] };
    if (plan.length > 0)
      return {
        agent,
        calls: plan.map((observation_id) => call('revalidate', { observation_id })),
      };
    const step = finalStep(t, mine, initialSubmission(messages));
    if ('observe' in step) return { agent, calls: step.observe.map((c) => call(c.name, c.args)) };
    return submit(step.findings);
  };
}

export interface D6DriverOptions extends Pick<
  NativeSwarmOptions,
  'repoRoot' | 'geminiBin' | 'processTimeoutMs'
> {
  /** Fixed K (1, 2, 4 or 8); default adaptive. */
  readonly children?: number;
  readonly maxRecoveryRounds?: number;
}

/** D6 at the scripted tier on the pinned Gemini CLI host. */
export function d6Driver(opts: D6DriverOptions): ArmDriver {
  if (opts.children !== undefined && !NATIVE_CHILD_COUNTS.includes(opts.children as never))
    throw new Error(`D6 children must be one of ${NATIVE_CHILD_COUNTS.join(', ')}`);
  const k = opts.children === undefined ? 'adaptive' : `x${opts.children}`;
  return createNativeSwarmDriver({
    repoRoot: opts.repoRoot,
    geminiBin: opts.geminiBin,
    processTimeoutMs: opts.processTimeoutMs,
    arm: 'D6',
    children: D6_MAX_CHILDREN,
    resumeFinal: true,
    scriptedModelId: EVIDENCE_AWARE_MODEL_ID,
    label: `D6 native Gemini CLI subagents (${k}) with evidence-aware recovery`,
    policy: (record) =>
      evidenceSwarmPolicy(
        { children: opts.children, maxRecoveryRounds: opts.maxRecoveryRounds },
        record,
      ),
  });
}
