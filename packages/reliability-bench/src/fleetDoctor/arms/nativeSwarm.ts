/**
 * D4: native Gemini CLI subagents (FD-10). A real Gemini CLI runs the parent
 * with the diagnostic server in its MCP config; each of K children is a
 * Gemini CLI agent definition with its own diagnostic server (its own agent
 * id in the call log) and every diagnostic tool except submit_finding. The
 * parent delegates with the host's own `invoke_agent`, the host runs the
 * children, and the parent merges their results and submits.
 *
 * The scripted tier puts a deterministic policy behind the Gemini API
 * (`ScriptedGeminiServer`); the host, its delegation, its MCP clients and the
 * diagnostic server are all real. Each phase is one Gemini CLI session.
 *
 * Importable without the vscode module.
 */

import fs from 'node:fs';
import path from 'node:path';
import { resolveGeminiBinary } from '../../adapters/geminiCli';
import {
  EXCLUDED_BUILTIN_CLASSES,
  agentDefinitionMarkdown,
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

export interface NativeSwarmOptions {
  readonly repoRoot: string;
  /** Children K; default 4. */
  readonly children?: number;
  readonly geminiBin?: string;
  /** Per phase; keep it under the runner's phase timeout. Default 170 s. */
  readonly processTimeoutMs?: number;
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
        model: D4_SCRIPTED_HOST_MODEL,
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

export function createNativeSwarmDriver(opts: NativeSwarmOptions): ArmDriver {
  const k = opts.children ?? 4;
  if (!Number.isInteger(k) || k < 1) throw new Error(`D4 needs a positive child count, got ${k}`);
  let current: ArmPhaseContext | null = null;
  let server: ScriptedGeminiServer | null = null;
  let baseUrl = '';
  let binary = '';
  let home = '';
  let work = '';
  let reportedFailures = 0;
  let checkedExchanges = 0;
  const turns = new Map<string, number>();

  async function setup(ctx: ArmPhaseContext): Promise<void> {
    const bin = await resolveGeminiBinary(opts.geminiBin, opts.repoRoot);
    if (bin === null) throw new Error('missing host: gemini');
    binary = bin.path;
    ctx.record({
      kind: 'note',
      agent_id: D4_PARENT_AGENT,
      detail: `gemini-cli ${bin.versionText.trim()}; ${k} native children`,
    });
    home = path.join(ctx.workDir, 'd4-gemini-home');
    work = path.join(ctx.workDir, 'd4-gemini-work');
    fs.mkdirSync(work, { recursive: true });
    writeNativeSwarmHome(home, k, (id) => ctx.tools.serverLaunch(id));
    for (let i = 0; i < k; i += 1)
      ctx.record({
        kind: 'delegation',
        agent_id: D4_PARENT_AGENT,
        action: 'spawn',
        child_id: d4ChildName(i),
        detail: 'Gemini CLI agent definition',
      });
    const policy = nativeSwarmPolicy(k, (e) => current?.record(e));
    server = new ScriptedGeminiServer(policy, (ex) => {
      if (!current) return;
      const turn = (turns.get(ex.agent) ?? 0) + 1;
      turns.set(ex.agent, turn);
      current.usage({
        agent_id: ex.agent,
        input_tokens: ex.prompt_tokens_estimate,
        output_tokens: ex.output_tokens_estimate,
      });
      current.record({
        kind: 'model_turn',
        agent_id: ex.agent,
        turn,
        tool_calls: ex.reply_calls.length,
        executed: ex.reply_calls.length,
      });
    });
    baseUrl = await server.start();
  }

  return {
    arm: 'D4',
    label: `D4 native Gemini CLI subagents x${k}`,
    model: { tier: 'scripted', id: SCRIPTED_DIAGNOSER_ID },

    async runPhase(ctx) {
      current = ctx;
      if (!server) await setup(ctx);
      const run = await runGeminiProcess({
        binary,
        prompt: ctx.task,
        model: D4_SCRIPTED_HOST_MODEL,
        cwd: work,
        home,
        baseUrl,
        timeoutMs: opts.processTimeoutMs ?? 170_000,
        onSpawn: (stop) => {
          if (ctx.signal.aborted) stop();
          else ctx.signal.addEventListener('abort', stop, { once: true });
        },
      });
      if (run.exitCode !== 0 || run.timedOut)
        ctx.record({
          kind: 'note',
          agent_id: D4_PARENT_AGENT,
          detail: `gemini-cli exited ${String(run.exitCode ?? run.signal)}${run.timedOut ? ' (timed out)' : ''}`,
        });
      const failures = server?.policyFailures() ?? [];
      for (const f of failures.slice(reportedFailures))
        ctx.record({ kind: 'note', agent_id: D4_PARENT_AGENT, detail: `scripted policy: ${f}` });
      reportedFailures = failures.length;
      const exchanges = server?.exchanges() ?? [];
      const childRequests = exchanges
        .slice(checkedExchanges)
        .filter((ex) => /^d4-child-\d+$/.test(ex.agent));
      checkedExchanges = exchanges.length;
      const leaks = [
        ...new Set(childRequests.flatMap((ex) => childToolLeaks(ex.agent, ex.tool_names))),
      ];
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
      await server?.close();
      server = null;
      turns.clear();
      reportedFailures = 0;
      checkedExchanges = 0;
    },
  };
}
