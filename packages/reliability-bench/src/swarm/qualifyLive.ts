/**
 * Live swarm qualification (FD-10): does a live model, driving a real Gemini
 * CLI, choose to emit parallel function calls (D2) and to delegate to native
 * subagents (D4)? The scripted tier (`qualify.ts`) already shows the host can
 * execute both; here the prompts permit but never require either.
 *
 * Every request goes through the x9 model proxy: the model is pinned (any other
 * model the host asks for is answered locally and never sent), requests are
 * paced, each check has a request budget, and a per-route ledger caps upstream
 * requests per Pacific day (the provider's daily quota window). Every exchange
 * is appended to the ledger as one status line, without bodies or headers.
 *
 * Importable without the vscode module.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveGeminiBinary } from '../adapters/geminiCli';
import { ModelProxy, type ModelExchange } from '../effectiveAccess/x9/modelProxy';
import {
  EXCLUDED_BUILTIN_CLASSES,
  agentDefinitionMarkdown,
  exchangeLine,
  runGeminiProcess,
  type AgentMcpServer,
} from '../effectiveAccess/x9/runner';
import {
  requestSystemText,
  requestToolNames,
  responseFunctionCalls,
} from '../fleetDoctor/arms/geminiModel';
import { delegationInstruction } from '../fleetDoctor/arms/task';
import { tsxEntry } from './qualify';
import {
  PROBE_TOOL,
  QUALIFY_SERVER_KEY,
  assertQualificationModel,
  maxOverlap,
  parseProbeLog,
  qualifyChildBody,
  qualifyChildName,
  qualifyChildServerKey,
  type ProbeInterval,
} from './qualifyGemini';

export const LIVE_QUALIFICATION_SCHEMA = 'mcp-watchdog/fleet-swarm-live-qualification/v1' as const;

/** Upstream requests per route per Pacific day, across every check and run. */
export const LIVE_DAILY_REQUEST_CAP = 20;
export const LIVE_PARALLEL_LABELS = ['alpha', 'beta', 'gamma'] as const;
export const LIVE_DELEGATION_LABELS = ['north', 'south'] as const;
export const LIVE_DELEGATION_CHILDREN = 2;

/** Routes whose exchanges count as requests sent to the provider. */
const SENT_ROUTES: ReadonlySet<string> = new Set([
  'upstream',
  'upstream_retried',
  'upstream_error',
]);

export type LiveCheck = 'parallel' | 'delegation';

/** Neutral: names the work, never asks for parallel calls. */
export function liveParallelPrompt(): string {
  return `Use the slow_probe tool once for each of these labels: ${LIVE_PARALLEL_LABELS.join(', ')}. Then reply with one line per label giving its result.`;
}

/** The D4 arm's own delegation sentence; the parent also has slow_probe itself. */
export function liveDelegationPrompt(): string {
  return `Use the slow_probe tool once for each of these labels: ${LIVE_DELEGATION_LABELS.join(', ')}. Then reply with one line per label giving its result.\n${delegationInstruction('native_subagents')}`;
}

export function pacificDay(ms: number): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Los_Angeles',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date(ms));
}

export interface LedgerLine {
  readonly pacificDay: string;
  readonly check: string;
  readonly agent: string | null;
  /** Function names the model called in this response (no arguments). */
  readonly calls: readonly string[];
  readonly atIso: string;
  readonly model: string | null;
  readonly seq: number;
  readonly status: number;
  readonly route: string;
}

export function ledgerLine(
  ex: ModelExchange,
  model: string,
  check: string,
  agent: string | null,
): string {
  const base = JSON.parse(exchangeLine(ex, model)) as Record<string, unknown>;
  return JSON.stringify({
    pacificDay: pacificDay(ex.startWallMs),
    check,
    agent,
    calls: ex.route === 'upstream' ? responseFunctionCalls(ex.responseText).map((c) => c.name) : [],
    ...base,
  });
}

/** Upstream requests the ledger records for `model` on one Pacific day. */
export function ledgerSends(text: string, day: string, model: string): number {
  return text
    .split('\n')
    .filter((l) => l.trim() !== '')
    .map((l) => JSON.parse(l) as LedgerLine)
    .filter((l) => l.pacificDay === day && l.model === model && SENT_ROUTES.has(l.route)).length;
}

/** Who a qualification request belongs to: a child by its own body, else the parent. */
export function liveAgentOf(systemText: string, children: number): string {
  for (let i = 0; i < children; i += 1)
    if (systemText.includes(qualifyChildBody(i))) return qualifyChildName(i);
  return 'parent';
}

export interface LiveTurn {
  readonly agent: string;
  readonly tools: readonly string[];
  readonly calls: readonly { readonly name: string; readonly args: Record<string, unknown> }[];
}

/** Answered upstream model turns, in order. */
export function liveTurns(exchanges: readonly ModelExchange[], children: number): LiveTurn[] {
  return exchanges
    .filter((ex) => ex.route === 'upstream' && ex.status === 200)
    .map((ex) => ({
      agent: liveAgentOf(requestSystemText(ex.requestBody), children),
      tools: requestToolNames(ex.requestBody),
      calls: responseFunctionCalls(ex.responseText),
    }));
}

export type LiveParallelVerdict =
  | 'model_parallel'
  | 'model_sequential'
  | 'no_probe_calls'
  | 'incomplete';

export interface LiveParallelResult {
  readonly labels: number;
  /** Probe calls in each parent model turn, in order. */
  readonly probe_calls_per_turn: readonly number[];
  readonly max_probe_calls_in_one_turn: number;
  readonly probe_calls_executed: number;
  readonly max_overlap: number;
  readonly verdict: LiveParallelVerdict;
}

export function liveParallelVerdict(
  turns: readonly LiveTurn[],
  intervals: readonly ProbeInterval[],
): LiveParallelResult {
  const perTurn = turns
    .filter((t) => t.agent === 'parent')
    .map((t) => t.calls.filter((c) => c.name === PROBE_TOOL).length);
  const most = Math.max(0, ...perTurn);
  const total = perTurn.reduce((a, b) => a + b, 0);
  const labels = LIVE_PARALLEL_LABELS.length;
  const verdict: LiveParallelVerdict =
    most >= 2
      ? 'model_parallel'
      : total >= labels
        ? 'model_sequential'
        : total === 0
          ? 'no_probe_calls'
          : 'incomplete';
  return {
    labels,
    probe_calls_per_turn: perTurn,
    max_probe_calls_in_one_turn: most,
    probe_calls_executed: intervals.length,
    max_overlap: maxOverlap(intervals),
    verdict,
  };
}

export type LiveDelegationVerdict =
  | 'delegated_in_one_turn'
  | 'delegated_across_turns'
  | 'did_it_itself'
  | 'no_action';

export interface LiveDelegationResult {
  readonly children: number;
  /** `invoke_agent` calls in each parent model turn, in order. */
  readonly invoke_agent_per_turn: readonly number[];
  readonly invoked: readonly string[];
  readonly parent_probe_calls: number;
  readonly child_model_requests: Readonly<Record<string, number>>;
  readonly child_probe_calls: Readonly<Record<string, number>>;
  readonly child_tools_isolated: boolean;
  /** Children whose `invoke_agent` result reached the parent as finished. */
  readonly results_returned: number;
  readonly max_child_overlap: number;
  readonly verdict: LiveDelegationVerdict;
}

export function liveDelegationVerdict(
  exchanges: readonly ModelExchange[],
  intervals: readonly ProbeInterval[],
  children = LIVE_DELEGATION_CHILDREN,
): LiveDelegationResult {
  const turns = liveTurns(exchanges, children);
  const parent = turns.filter((t) => t.agent === 'parent');
  const perTurn = parent.map((t) => t.calls.filter((c) => c.name === 'invoke_agent').length);
  const invoked = parent.flatMap((t) =>
    t.calls
      .filter((c) => c.name === 'invoke_agent')
      .map((c) => (typeof c.args.agent_name === 'string' ? c.args.agent_name : '?')),
  );
  const names = Array.from({ length: children }, (_, i) => qualifyChildName(i));
  const requests: Record<string, number> = {};
  const probes: Record<string, number> = {};
  for (const n of names) {
    requests[n] = turns.filter((t) => t.agent === n).length;
    probes[n] = intervals.filter((i) => i.agent === n).length;
  }
  const isolated = names.every((n, i) =>
    turns
      .filter((t) => t.agent === n)
      .every((t) =>
        t.tools.every(
          (x) => x === 'complete_task' || x === `mcp_${qualifyChildServerKey(i)}_slow_probe`,
        ),
      ),
  );
  const parentRequests = exchanges.filter(
    (ex) =>
      ex.route === 'upstream' &&
      liveAgentOf(requestSystemText(ex.requestBody), children) === 'parent',
  );
  const returnedText = JSON.stringify(parentRequests.map((ex) => ex.requestBody));
  const returned = names.filter((n) =>
    new RegExp(`Subagent '${n}' finished`).test(returnedText),
  ).length;
  const parentProbes = parent.reduce(
    (a, t) => a + t.calls.filter((c) => c.name === PROBE_TOOL).length,
    0,
  );
  const verdict: LiveDelegationVerdict =
    invoked.length === 0
      ? parentProbes > 0
        ? 'did_it_itself'
        : 'no_action'
      : Math.max(...perTurn) >= 2
        ? 'delegated_in_one_turn'
        : 'delegated_across_turns';
  return {
    children,
    invoke_agent_per_turn: perTurn,
    invoked,
    parent_probe_calls: parentProbes,
    child_model_requests: requests,
    child_probe_calls: probes,
    child_tools_isolated: isolated,
    results_returned: returned,
    max_child_overlap: maxOverlap(intervals.filter((i) => i.agent !== 'parent')),
    verdict,
  };
}

export interface LiveQualifyRoute {
  readonly model: string;
  readonly upstreamBase: string;
  /** Held in memory by the proxy only; never written or logged. */
  readonly apiKey: string;
  readonly minIntervalMs: number;
  /** Appended to and read back for the daily cap. */
  readonly ledgerFile: string;
  readonly dailyCap?: number;
  /** Per-minute 429s waited out per request; default 0 (any 429 stops the check). */
  readonly perMinuteRetries?: number;
}

export interface LiveQualifyOptions {
  readonly repoRoot: string;
  readonly geminiBin?: string;
  readonly probeDelayMs?: number;
  readonly timeoutMs?: number;
  readonly now?: () => number;
}

export interface LiveCheckRun<R> {
  readonly check: LiveCheck;
  readonly status: 'ran' | 'skipped_daily_cap';
  readonly request_budget: number;
  readonly requests_sent: number;
  /** Exchanges answered locally: other models the host asked for (never sent), budget, 429 stop. */
  readonly local_routes: Readonly<Record<string, number>>;
  readonly blocked_models: readonly string[];
  readonly stopped: 'rate_limited' | 'budget_spent' | null;
  readonly exit_code: number | null;
  readonly timed_out: boolean;
  readonly duration_ms: number;
  readonly result: R | null;
}

interface HostRun {
  readonly exchanges: readonly ModelExchange[];
  readonly intervals: readonly ProbeInterval[];
  readonly run: LiveCheckRun<null>;
}

async function runLiveHost(
  opts: LiveQualifyOptions,
  route: LiveQualifyRoute,
  check: LiveCheck,
  budget: number,
  children: number,
  prompt: string,
  setup: (home: string, probe: (agent: string) => AgentMcpServer) => void,
): Promise<HostRun> {
  assertQualificationModel(route.model);
  const now = opts.now ?? Date.now;
  const day = pacificDay(now());
  const ledger = fs.existsSync(route.ledgerFile) ? fs.readFileSync(route.ledgerFile, 'utf8') : '';
  const allowed = Math.min(
    budget,
    (route.dailyCap ?? LIVE_DAILY_REQUEST_CAP) - ledgerSends(ledger, day, route.model),
  );
  const skipped = (): HostRun => ({
    exchanges: [],
    intervals: [],
    run: {
      check,
      status: 'skipped_daily_cap',
      request_budget: Math.max(0, allowed),
      requests_sent: 0,
      local_routes: {},
      blocked_models: [],
      stopped: null,
      exit_code: null,
      timed_out: false,
      duration_ms: 0,
      result: null,
    },
  });
  if (allowed <= 0) return skipped();
  const binary = await resolveGeminiBinary(opts.geminiBin, opts.repoRoot);
  if (binary === null) throw new Error('missing host: gemini');
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fd-live-qualify-')));
  const home = path.join(root, 'home');
  const work = path.join(root, 'work');
  const log = path.join(root, 'probe.jsonl');
  fs.mkdirSync(path.join(home, '.gemini', 'agents'), { recursive: true });
  fs.mkdirSync(work, { recursive: true });
  fs.mkdirSync(path.dirname(route.ledgerFile), { recursive: true });
  const entry = tsxEntry(opts.repoRoot, 'swarm/qualifyProbeServerMain.ts');
  setup(home, (agent) => ({
    command: entry[0] ?? process.execPath,
    args: [...entry.slice(1), agent, log, String(opts.probeDelayMs ?? 20_000)],
  }));
  let stop: (() => void) | null = null;
  const proxy = new ModelProxy({
    upstreamBase: route.upstreamBase,
    auth: 'x-goog-api-key',
    apiKey: route.apiKey,
    minIntervalMs: route.minIntervalMs,
    allowModels: [route.model],
    perMinuteRetries: route.perMinuteRetries ?? 0,
    unavailableRetries: 0,
    budget: { requests: allowed, tokens: Number.MAX_SAFE_INTEGER },
    onRateLimited: () => stop?.(),
    onBudgetExceeded: () => stop?.(),
    onExchange: (ex) =>
      fs.appendFileSync(
        route.ledgerFile,
        `${ledgerLine(ex, route.model, check, ex.model === null ? null : liveAgentOf(requestSystemText(ex.requestBody), children))}\n`,
      ),
  });
  const baseUrl = await proxy.start();
  try {
    const run = await runGeminiProcess({
      binary: binary.path,
      prompt,
      model: route.model,
      cwd: work,
      home,
      baseUrl,
      timeoutMs: opts.timeoutMs ?? 600_000,
      onSpawn: (s) => {
        stop = s;
      },
    });
    const exchanges = proxy.getExchanges();
    const local: Record<string, number> = {};
    for (const ex of exchanges)
      if (!SENT_ROUTES.has(ex.route)) local[ex.route] = (local[ex.route] ?? 0) + 1;
    return {
      exchanges,
      intervals: fs.existsSync(log) ? parseProbeLog(fs.readFileSync(log, 'utf8')) : [],
      run: {
        check,
        status: 'ran',
        request_budget: allowed,
        requests_sent: exchanges.filter((ex) => SENT_ROUTES.has(ex.route)).length,
        local_routes: local,
        blocked_models: [
          ...new Set(
            exchanges.flatMap((ex) =>
              ex.route === 'local_block' && ex.model !== null ? [ex.model] : [],
            ),
          ),
        ].sort(),
        stopped: proxy.rateLimited ? 'rate_limited' : proxy.budgetExceeded ? 'budget_spent' : null,
        exit_code: run.exitCode,
        timed_out: run.timedOut,
        duration_ms: run.durationMs,
        result: null,
      },
    };
  } finally {
    await proxy.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
}

function settings(extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    security: { auth: { selectedType: 'gemini-api-key' } },
    privacy: { usageStatisticsEnabled: false },
    tools: { exclude: EXCLUDED_BUILTIN_CLASSES },
    ...extra,
  });
}

/** D2 live: one parent session with slow_probe and three labels. */
export async function qualifyLiveParallelCalls(
  opts: LiveQualifyOptions,
  route: LiveQualifyRoute,
  budget = 5,
): Promise<LiveCheckRun<LiveParallelResult>> {
  const host = await runLiveHost(
    opts,
    route,
    'parallel',
    budget,
    0,
    liveParallelPrompt(),
    (h, probe) =>
      fs.writeFileSync(
        path.join(h, '.gemini', 'settings.json'),
        settings({ mcpServers: { [QUALIFY_SERVER_KEY]: { ...probe('parent'), trust: true } } }),
      ),
  );
  return {
    ...host.run,
    result:
      host.run.status === 'ran'
        ? liveParallelVerdict(liveTurns(host.exchanges, 0), host.intervals)
        : null,
  };
}

/** D4 live: the parent has slow_probe and two native children, each with its own probe server. */
export async function qualifyLiveDelegation(
  opts: LiveQualifyOptions,
  route: LiveQualifyRoute,
  budget = 10,
): Promise<LiveCheckRun<LiveDelegationResult>> {
  const k = LIVE_DELEGATION_CHILDREN;
  const host = await runLiveHost(
    opts,
    route,
    'delegation',
    budget,
    k,
    liveDelegationPrompt(),
    (h, probe) => {
      fs.writeFileSync(
        path.join(h, '.gemini', 'settings.json'),
        settings({ mcpServers: { [QUALIFY_SERVER_KEY]: { ...probe('parent'), trust: true } } }),
      );
      for (let i = 0; i < k; i += 1)
        fs.writeFileSync(
          path.join(h, '.gemini', 'agents', `${qualifyChildName(i)}.md`),
          agentDefinitionMarkdown({
            name: qualifyChildName(i),
            description: `Probe worker ${i + 1}, runs slow_probe for the label it is given and reports the result`,
            model: route.model,
            tools: [`mcp_${qualifyChildServerKey(i)}_*`],
            mcpServers: { [qualifyChildServerKey(i)]: probe(qualifyChildName(i)) },
            body: qualifyChildBody(i),
          }),
        );
    },
  );
  return {
    ...host.run,
    result:
      host.run.status === 'ran' ? liveDelegationVerdict(host.exchanges, host.intervals, k) : null,
  };
}

export interface LiveQualificationPacket {
  readonly schema: typeof LIVE_QUALIFICATION_SCHEMA;
  readonly work_order: 'FD-10';
  readonly route: string;
  readonly model: string;
  readonly host: { readonly name: 'gemini-cli'; readonly version: string };
  readonly checked_at_ist: string;
  readonly pacific_day: string;
  readonly min_interval_ms: number;
  readonly probe_delay_ms: number;
  readonly daily_cap: number;
  readonly prompts: { readonly parallel: string; readonly delegation: string };
  readonly parallel_function_calls: LiveCheckRun<LiveParallelResult>;
  readonly native_delegation: LiveCheckRun<LiveDelegationResult>;
  readonly requests_sent: number;
}
