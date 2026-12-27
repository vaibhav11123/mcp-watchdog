/**
 * D4: native Gemini CLI subagents (FD-10). A real Gemini CLI runs the parent
 * with the diagnostic server in its MCP config; each of K children is a
 * Gemini CLI agent definition with its own diagnostic server (its own agent
 * id in the call log) and every diagnostic tool except submit_finding. The
 * parent delegates with the host's own `invoke_agent`, the host runs the
 * children, and the parent merges their results and submits.
 *
 * The scripted tier puts a deterministic policy behind the Gemini API
 * (`ScriptedGeminiServer`); the live tier sends the same host traffic to a
 * pinned model through the x9 model proxy. Either way the host, its
 * delegation, its MCP clients and the diagnostic server are real. Each phase
 * is one Gemini CLI session.
 *
 * Importable without the vscode module.
 */

import fs from 'node:fs';
import path from 'node:path';
import { resolveGeminiBinary } from '../../adapters/geminiCli';
import { ModelProxy, promptTokensOf, totalTokensOf } from '../../effectiveAccess/x9/modelProxy';
import {
  EXCLUDED_BUILTIN_CLASSES,
  agentDefinitionMarkdown,
  exchangeLine,
  runGeminiProcess,
} from '../../effectiveAccess/x9/runner';
import {
  ScriptedGeminiServer,
  allFunctionResponses,
  type GeminiContent,
  type ScriptedGeminiPolicy,
  type ScriptedGeminiReply,
} from '../../mock/scriptedGeminiServer';
import { DIAGNOSTIC_TOOL_NAMES } from '../diagnosticTools/tools';
import {
  SCRIPTED_DIAGNOSER_ID,
  assignmentSentence,
  decodeDrafts,
  mergeDrafts,
  partitionConnections,
  phaseIsFinal,
  type ToolResult,
} from './scriptedDiagnoser';
import { requestSystemText, requestToolNames, responseFunctionCalls } from './geminiModel';
import { scriptedStep } from './scriptedModel';
import type { ArmDriver, ArmEvent, ArmPhaseContext, StdioServerLaunch } from './types';

export const NATIVE_CHILD_COUNTS = [1, 2, 4, 8] as const;

export const D4_PARENT_AGENT = 'd4-parent';
export const d4ChildName = (i: number) => `d4-child-${i + 1}`;
export const D4_PARENT_SERVER_KEY = 'fdiag';
export const d4ChildServerKey = (i: number) => `fdiag${i + 1}`;
/** Gemini CLI puts the model id in a URL path, so the scripted id has no slash here. */
export const D4_SCRIPTED_HOST_MODEL = 'fd-scripted-diagnoser-v1';

const CHILD_TOOLS = DIAGNOSTIC_TOOL_NAMES.filter((t) => t !== 'submit_finding');
const CHILD_ROLE = /You are (d4-child-\d+), a Fleet Doctor investigation subagent/;
const HOST_TOOL = /^mcp_fdiag\d*_(.+)$/;
const GOAL = /Termination Reason: GOAL/;

export function d4ChildBody(i: number): string {
  return `You are ${d4ChildName(i)}, a Fleet Doctor investigation subagent. Investigate only the connections named in your task with the fleet-diagnostics tools, then call complete_task with your findings for those connections in result.`;
}

/** Tools a child was offered beyond its own diagnostic server (minus submit_finding) and complete_task. */
export function childToolLeaks(child: string, toolNames: readonly string[]): string[] {
  const i = Number(/^d4-child-(\d+)$/.exec(child)?.[1] ?? 0) - 1;
  const own = new Set(CHILD_TOOLS.map((t) => `mcp_${d4ChildServerKey(i)}_${t}`));
  return toolNames.filter((t) => t !== 'complete_task' && !own.has(t));
}

export function d4ChildPrompt(connections: readonly string[]): string {
  return `${assignmentSentence(connections)} Use the fleet-diagnostics tools, then call complete_task with your findings.`;
}

function userText(contents: readonly GeminiContent[]): string {
  return contents
    .filter((c) => c.role === 'user')
    .flatMap((c) => (c.parts ?? []).map((p) => (typeof p.text === 'string' ? p.text : '')))
    .join('\n');
}

function toolPrefix(toolNames: readonly string[]): string {
  const hit = toolNames.find((n) => /^mcp_fdiag\d*_list_connections$/.test(n));
  return hit ? hit.slice(0, -'list_connections'.length) : `mcp_${D4_PARENT_SERVER_KEY}_`;
}

function hostResults(contents: readonly GeminiContent[]): ToolResult[] {
  return allFunctionResponses(contents).map((r) => ({
    name: HOST_TOOL.exec(r.name)?.[1] ?? r.name,
    text: r.output,
  }));
}

function connectionIds(results: readonly ToolResult[]): string[] {
  const r = results.find((x) => x.name === 'list_connections');
  if (!r) return [];
  try {
    const v = JSON.parse(r.text) as { connections?: { connection_id?: unknown }[] };
    return (v.connections ?? []).flatMap((c) =>
      typeof c.connection_id === 'string' ? [c.connection_id] : [],
    );
  } catch {
    return [];
  }
}

/**
 * The scripted parent and children. Parent: inventory, one turn of K
 * `invoke_agent` calls over a fixed split, then merge the children's drafts
 * and submit. Child: the scripted diagnoser on its assignment, then
 * `complete_task`. Delegation events go to `record`.
 */
export function nativeSwarmPolicy(
  children: number,
  record: (event: ArmEvent) => void = () => undefined,
): ScriptedGeminiPolicy {
  return (req): ScriptedGeminiReply => {
    const prefix = toolPrefix(req.toolNames);
    const results = hostResults(req.contents);
    const prompt = userText(req.contents);
    const child = CHILD_ROLE.exec(req.systemText)?.[1];

    if (child) {
      const step = scriptedStep('worker', prompt, results);
      if (step.calls.length > 0)
        return {
          agent: child,
          calls: step.calls.map((c) => ({ name: `${prefix}${c.name}`, args: c.args })),
        };
      if (results.some((r) => r.name === 'complete_task')) return { agent: child, text: 'done' };
      return {
        agent: child,
        calls: [{ name: 'complete_task', args: { result: step.text ?? '' } }],
      };
    }

    const agent = D4_PARENT_AGENT;
    if (results.some((r) => r.name === 'submit_finding'))
      return { agent, text: 'Report submitted.' };
    const delegated = results.filter((r) => r.name === 'invoke_agent');
    if (delegated.length > 0) {
      for (const r of delegated) {
        const id = /Subagent '([^']+)'/.exec(r.text)?.[1];
        const ok = GOAL.test(r.text);
        record({
          kind: 'delegation',
          agent_id: agent,
          action: ok ? 'complete' : 'fail',
          ...(id ? { child_id: id } : {}),
          ...(ok ? {} : { detail: r.text.slice(0, 300) }),
        });
      }
      const drafts = delegated.flatMap((r) => decodeDrafts(r.text));
      const findings = mergeDrafts(drafts);
      record({
        kind: 'delegation',
        agent_id: agent,
        action: 'merge',
        detail: `${drafts.length} drafts from ${delegated.length} children`,
      });
      return {
        agent,
        calls: [
          { name: `${prefix}submit_finding`, args: { final: phaseIsFinal(prompt), findings } },
        ],
      };
    }
    const ids = connectionIds(results);
    if (ids.length === 0)
      return { agent, calls: [{ name: `${prefix}list_connections`, args: {} }] };
    const parts = partitionConnections(ids, children);
    parts.forEach((connection_ids, i) =>
      record({
        kind: 'delegation',
        agent_id: agent,
        action: 'assign',
        child_id: d4ChildName(i),
        connection_ids,
      }),
    );
    return {
      agent,
      calls: parts.map((connection_ids, i) => ({
        name: 'invoke_agent',
        args: { agent_name: d4ChildName(i), prompt: d4ChildPrompt(connection_ids) },
      })),
    };
  };
}

/**
 * A live model route for D4: the x9 model proxy holds the key, pins the model
 * (any other model the host asks for is answered locally and never sent), paces
 * requests and stops the host when the request budget is spent or on a 429.
 */
export interface LiveGeminiRoute {
  readonly model: string;
  readonly upstreamBase: string;
  /** Held in memory by the proxy only; never written or logged. */
  readonly apiKey: string;
  readonly minIntervalMs: number;
  /** Upstream requests this driver may send, all phases. */
  readonly requestBudget: number;
  /** Per-minute 429s waited out per request; default 0 (any 429 stops the route). */
  readonly perMinuteRetries?: number;
  /** One status line per exchange (no bodies, no headers), appended as it happens. */
  readonly exchangeLog?: string;
}

export interface NativeSwarmOptions {
  readonly repoRoot: string;
  /** Children K; default 4. */
  readonly children?: number;
  readonly geminiBin?: string;
  /** Per phase; keep it under the runner's phase timeout. Default 170 s. */
  readonly processTimeoutMs?: number;
  /** Default: the scripted diagnoser behind the scripted Gemini server. */
  readonly live?: LiveGeminiRoute;
}

const mcpServer = (launch: StdioServerLaunch) => ({
  command: launch.command,
  args: [...launch.args],
  env: { ...launch.env },
  cwd: launch.cwd,
});

/** Write the Gemini CLI home: parent settings and one agent definition per child. */
export function writeNativeSwarmHome(
  home: string,
  children: number,
  launch: (agentId: string) => StdioServerLaunch,
  childModel: string = D4_SCRIPTED_HOST_MODEL,
): void {
  const geminiDir = path.join(home, '.gemini');
  fs.mkdirSync(path.join(geminiDir, 'agents'), { recursive: true });
  const parent = launch(D4_PARENT_AGENT);
  fs.writeFileSync(
    path.join(geminiDir, 'settings.json'),
    JSON.stringify(
      {
        security: { auth: { selectedType: 'gemini-api-key' } },
        privacy: { usageStatisticsEnabled: false },
        tools: { exclude: EXCLUDED_BUILTIN_CLASSES },
        mcpServers: {
          [D4_PARENT_SERVER_KEY]: { ...mcpServer(parent), trust: true },
        },
      },
      null,
      2,
    ),
  );
  for (let i = 0; i < children; i += 1)
    fs.writeFileSync(
      path.join(geminiDir, 'agents', `${d4ChildName(i)}.md`),
      agentDefinitionMarkdown({
        name: d4ChildName(i),
        description: `Fleet Doctor investigator ${i + 1}, diagnoses the MCP connections it is assigned`,
        model: childModel,
        tools: CHILD_TOOLS.map((t) => `mcp_${d4ChildServerKey(i)}_${t}`),
        mcpServers: {
          [d4ChildServerKey(i)]: {
            ...mcpServer(launch(d4ChildName(i))),
            excludeTools: ['submit_finding'],
          },
        },
        body: d4ChildBody(i),
      }),
    );
}

/** One model request as D4 accounts for it, from either endpoint. */
export interface D4Exchange {
  readonly agent: string;
  readonly tools: readonly string[];
  readonly calls: readonly { readonly name: string; readonly args: Record<string, unknown> }[];
  readonly input_tokens: number;
  readonly output_tokens: number;
}

interface D4Endpoint {
  readonly baseUrl: string;
  readonly model: string;
  exchanges(): readonly D4Exchange[];
  /** Why the endpoint refused to go on (policy error, 429, budget), if it did. */
  problems(): readonly string[];
  close(): Promise<void>;
}

/** The agent a host request belongs to, from the child body in its system instruction. */
export function d4AgentOf(systemText: string): string {
  return CHILD_ROLE.exec(systemText)?.[1] ?? D4_PARENT_AGENT;
}

/** Delegation events a live parent exchange implies: assignments, returned children, merge. */
export function liveDelegationEvents(
  agent: string,
  requestBody: unknown,
  calls: D4Exchange['calls'],
): ArmEvent[] {
  if (agent !== D4_PARENT_AGENT) return [];
  const contents = ((requestBody as { contents?: unknown } | null)?.contents ??
    []) as GeminiContent[];
  const returned = (contents.at(-1)?.parts ?? []).flatMap((p) =>
    p.functionResponse?.name === 'invoke_agent' ? [p.functionResponse.response] : [],
  );
  const events: ArmEvent[] = returned.map((response) => {
    const text = JSON.stringify(response ?? '');
    const id = /Subagent '([^']+)'/.exec(text)?.[1];
    return {
      kind: 'delegation',
      agent_id: agent,
      action: GOAL.test(text) ? 'complete' : 'fail',
      ...(id ? { child_id: id } : {}),
    };
  });
  for (const c of calls) {
    if (c.name === 'invoke_agent')
      events.push({
        kind: 'delegation',
        agent_id: agent,
        action: 'assign',
        ...(typeof c.args.agent_name === 'string' ? { child_id: c.args.agent_name } : {}),
        detail: String(c.args.prompt ?? '').slice(0, 300),
      });
    else if (HOST_TOOL.exec(c.name)?.[1] === 'submit_finding')
      events.push({ kind: 'delegation', agent_id: agent, action: 'merge' });
  }
  return events;
}

async function scriptedEndpoint(
  k: number,
  record: (e: ArmEvent) => void,
  onExchange: (e: D4Exchange) => void,
): Promise<D4Endpoint> {
  const log: D4Exchange[] = [];
  const server = new ScriptedGeminiServer(nativeSwarmPolicy(k, record), (ex) => {
    const e: D4Exchange = {
      agent: ex.agent,
      tools: ex.tool_names,
      calls: ex.reply_calls.map((name) => ({ name, args: {} })),
      input_tokens: ex.prompt_tokens_estimate,
      output_tokens: ex.output_tokens_estimate,
    };
    log.push(e);
    onExchange(e);
  });
  const baseUrl = await server.start();
  return {
    baseUrl,
    model: D4_SCRIPTED_HOST_MODEL,
    exchanges: () => log,
    problems: () => server.policyFailures().map((f) => `scripted policy: ${f}`),
    close: () => server.close(),
  };
}

async function liveEndpoint(
  route: LiveGeminiRoute,
  stop: () => void,
  record: (e: ArmEvent) => void,
  onExchange: (e: D4Exchange) => void,
): Promise<D4Endpoint> {
  const log: D4Exchange[] = [];
  const proxy = new ModelProxy({
    upstreamBase: route.upstreamBase,
    auth: 'x-goog-api-key',
    apiKey: route.apiKey,
    minIntervalMs: route.minIntervalMs,
    allowModels: [route.model],
    perMinuteRetries: route.perMinuteRetries ?? 0,
    budget: { requests: route.requestBudget, tokens: Number.MAX_SAFE_INTEGER },
    onRateLimited: stop,
    onBudgetExceeded: stop,
    onExchange: (ex) => {
      if (route.exchangeLog)
        fs.appendFileSync(route.exchangeLog, `${exchangeLine(ex, route.model)}\n`);
      if (ex.route !== 'upstream') return;
      const agent = d4AgentOf(requestSystemText(ex.requestBody));
      const prompt = promptTokensOf(ex.responseText);
      const e: D4Exchange = {
        agent,
        tools: requestToolNames(ex.requestBody),
        calls: responseFunctionCalls(ex.responseText),
        input_tokens: prompt,
        output_tokens: Math.max(0, totalTokensOf(ex.responseText) - prompt),
      };
      log.push(e);
      for (const d of liveDelegationEvents(agent, ex.requestBody, e.calls)) record(d);
      onExchange(e);
    },
  });
  const baseUrl = await proxy.start();
  return {
    baseUrl,
    model: route.model,
    exchanges: () => log,
    problems: () => [
      ...(proxy.rateLimited ? ['live route stopped after an upstream 429'] : []),
      ...(proxy.budgetExceeded ? [`live request budget (${route.requestBudget}) spent`] : []),
    ],
    close: () => proxy.close(),
  };
}

export function createNativeSwarmDriver(opts: NativeSwarmOptions): ArmDriver {
  const k = opts.children ?? 4;
  if (!Number.isInteger(k) || k < 1) throw new Error(`D4 needs a positive child count, got ${k}`);
  let current: ArmPhaseContext | null = null;
  let endpoint: D4Endpoint | null = null;
  let stopProcess: (() => void) | null = null;
  let binary = '';
  let home = '';
  let work = '';
  let reportedProblems = 0;
  let checkedExchanges = 0;
  const turns = new Map<string, number>();

  const onExchange = (ex: D4Exchange) => {
    if (!current) return;
    const turn = (turns.get(ex.agent) ?? 0) + 1;
    turns.set(ex.agent, turn);
    current.usage({
      agent_id: ex.agent,
      input_tokens: ex.input_tokens,
      output_tokens: ex.output_tokens,
    });
    current.record({
      kind: 'model_turn',
      agent_id: ex.agent,
      turn,
      tool_calls: ex.calls.length,
      executed: ex.calls.length,
    });
  };

  async function setup(ctx: ArmPhaseContext): Promise<void> {
    const bin = await resolveGeminiBinary(opts.geminiBin, opts.repoRoot);
    if (bin === null) throw new Error('missing host: gemini');
    binary = bin.path;
    const record = (e: ArmEvent) => current?.record(e);
    endpoint = opts.live
      ? await liveEndpoint(opts.live, () => stopProcess?.(), record, onExchange)
      : await scriptedEndpoint(k, record, onExchange);
    ctx.record({
      kind: 'note',
      agent_id: D4_PARENT_AGENT,
      detail: `gemini-cli ${bin.versionText.trim()}; ${k} native children; model ${endpoint.model}`,
    });
    home = path.join(ctx.workDir, 'd4-gemini-home');
    work = path.join(ctx.workDir, 'd4-gemini-work');
    fs.mkdirSync(work, { recursive: true });
    writeNativeSwarmHome(home, k, (id) => ctx.tools.serverLaunch(id), endpoint.model);
    for (let i = 0; i < k; i += 1)
      ctx.record({
        kind: 'delegation',
        agent_id: D4_PARENT_AGENT,
        action: 'spawn',
        child_id: d4ChildName(i),
        detail: 'Gemini CLI agent definition',
      });
  }

  return {
    arm: 'D4',
    label: `D4 native Gemini CLI subagents x${k}`,
    model: opts.live
      ? { tier: 'live', id: opts.live.model }
      : { tier: 'scripted', id: SCRIPTED_DIAGNOSER_ID },

    async runPhase(ctx) {
      current = ctx;
      if (!endpoint) await setup(ctx);
      const ep = endpoint!;
      const run = await runGeminiProcess({
        binary,
        prompt: ctx.task,
        model: ep.model,
        cwd: work,
        home,
        baseUrl: ep.baseUrl,
        timeoutMs: opts.processTimeoutMs ?? 170_000,
        onSpawn: (stop) => {
          stopProcess = stop;
          if (ctx.signal.aborted) stop();
          else ctx.signal.addEventListener('abort', stop, { once: true });
        },
      });
      stopProcess = null;
      if (run.exitCode !== 0 || run.timedOut)
        ctx.record({
          kind: 'note',
          agent_id: D4_PARENT_AGENT,
          detail: `gemini-cli exited ${String(run.exitCode ?? run.signal)}${run.timedOut ? ' (timed out)' : ''}`,
        });
      const problems = ep.problems();
      for (const p of problems.slice(reportedProblems))
        ctx.record({ kind: 'note', agent_id: D4_PARENT_AGENT, detail: p });
      reportedProblems = problems.length;
      const exchanges = ep.exchanges();
      const childRequests = exchanges
        .slice(checkedExchanges)
        .filter((ex) => /^d4-child-\d+$/.test(ex.agent));
      checkedExchanges = exchanges.length;
      const leaks = [...new Set(childRequests.flatMap((ex) => childToolLeaks(ex.agent, ex.tools)))];
      ctx.record({
        kind: 'note',
        agent_id: D4_PARENT_AGENT,
        detail:
          leaks.length === 0
            ? `child tools isolated across ${childRequests.length} child model requests`
            : `child tool leak: ${leaks.sort().join(', ')}`,
      });
    },

    async close() {
      current = null;
      await endpoint?.close();
      endpoint = null;
      turns.clear();
      reportedProblems = 0;
      checkedExchanges = 0;
    },
  };
}
