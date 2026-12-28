/**
 * ea-x9 live unit runner. Importable without the vscode module.
 *
 * One experimental unit = one fresh Gemini CLI process tree (the parent and
 * its native children) with a fresh release-task fixture, fresh nonces, a
 * fresh HOME and fresh recorder logs, all in a temp dir outside the
 * repository. Every role server is server-filesystem launched by the host
 * from a child agent definition through the ea-w1 passive recorder. The model
 * is real and reached only through the ea-x9 model proxy, which holds the key;
 * the host gets a placeholder. Child processes get an allow-listed env.
 */

import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  ModelProxy,
  promptTokensOf,
  streamErrorCode,
  type InputTokenPacing,
  type ModelExchange,
} from './modelProxy';
import { roleSession, type CapturedLog } from './evidence';
import type { WatchdogFormat } from './watchdogReport';
import {
  ARM_SPECS,
  ROLE_DIRS,
  WATCHDOG_SERVER_KEY,
  X9_ROLES,
  childAgentName,
  childBody,
  fixtureFiles,
  freshNonce,
  parentPrompt,
  roleServerKey,
  type UnitNonces,
  type X9Cell,
  type X9Role,
} from './script';

export const KEY_PLACEHOLDER = 'ea-x9-placeholder-key-injected-by-proxy';

/**
 * Built-in Gemini CLI tools excluded by class name, so the parent can only
 * delegate (and read the Watchdog report in the monitoring arm) and each
 * child only has its own role server's MCP tools. Class names never match an
 * MCP tool, so `mcp_<server>_read_file` stays available.
 */
export const EXCLUDED_BUILTIN_CLASSES = [
  'UpdateTopicTool',
  'LSTool',
  'ReadFileTool',
  'RipGrepTool',
  'GrepTool',
  'GlobTool',
  'ActivateSkillTool',
  'EditTool',
  'WriteFileTool',
  'WebFetchTool',
  'ShellTool',
  'ListBackgroundProcessesTool',
  'ReadBackgroundOutputTool',
  'WebSearchTool',
  'AskUserTool',
  'WriteTodosTool',
  'ExitPlanModeTool',
  'EnterPlanModeTool',
  'ReadManyFilesTool',
  'MemoryTool',
];

export interface LiveRoute {
  host: 'gemini-cli';
  hostVersion: string;
  binary: string;
  model: string;
  upstreamBase: string;
  minIntervalMs: number;
  /** When set, the proxy answers any other model locally (ea-x10 pins one model per route). */
  allowModels?: readonly string[];
  /** Per-minute 429s the proxy may wait out per request (ea-x10); default 0 stops on any 429. */
  perMinuteRetries?: number;
  /** Per-episode budget (ea-x10): past it the proxy answers locally and the host is stopped. */
  budget?: { requests: number; tokens: number };
  /** Input-token pacing for routes with a small per-minute input quota (ea-x10 Gemma). */
  inputTokens?: InputTokenPacing;
  /** Upstream 503s the proxy may wait out per request; default 0 passes them to the host. */
  unavailableRetries?: number;
  /** Episode timeout; default UNIT_TIMEOUT_MS. */
  timeoutMs?: number;
  /**
   * Appends one JSON line per exchange as it happens (no bodies or headers), so
   * statuses survive an episode that is stopped before it returns.
   */
  exchangeLog?: string;
  /**
   * Gemini CLI's request headers timeout (`GEMINI_API_HEADERS_TIMEOUT_MS`); its default
   * is 60 s. Routes whose pacing holds requests longer must raise it, or the host
   * abandons and resends every held request.
   */
  hostRequestTimeoutMs?: number;
  /**
   * Each subagent's wall-clock limit in minutes; Gemini CLI's default is 10. Routes
   * paced to about one request a minute must raise it, or subagents time out mid-task.
   */
  subagentTimeoutMins?: number;
}

export interface UnitRaw {
  cell: X9Cell;
  rep: number;
  route: { host: string; hostVersion: string; model: string; minIntervalMs: number };
  startedAtIso: string;
  durationMs: number;
  exitCode: number | null;
  signal: string | null;
  timedOut: boolean;
  rateLimited: boolean;
  /** The per-episode budget was spent (ea-x10); absent on ea-x9 captures. */
  budgetExceeded?: boolean;
  /** A response reported more prompt tokens than its input-token charge; the proxy stopped. */
  estimateUndercount?: boolean;
  stdout: string;
  stderrTail: string;
  exchanges: ModelExchange[];
  wiretapLogs: CapturedLog[];
  watchdogCalls: string;
  work: string;
  nonces: UnitNonces;
  redact: Array<[string, string]>;
}

export const UNIT_TIMEOUT_MS = 20 * 60_000;

/** One status line per exchange: timing, status, route and charge; never a body. */
export function exchangeLine(exchange: ModelExchange, model: string): string {
  return JSON.stringify({
    atIso: new Date(exchange.startWallMs).toISOString(),
    model: exchange.model ?? model,
    seq: exchange.seq,
    status: exchange.status,
    route: exchange.route,
    ms: exchange.endWallMs - exchange.startWallMs,
    ...(promptTokensOf(exchange.responseText) > 0
      ? { promptTokens: promptTokensOf(exchange.responseText) }
      : {}),
    ...(exchange.status === 200 && streamErrorCode(exchange.responseText) !== null
      ? { streamError: streamErrorCode(exchange.responseText) }
      : {}),
    ...(exchange.inputTokenCharge !== undefined
      ? { inputTokenCharge: exchange.inputTokenCharge }
      : {}),
  });
}

function exchangeLogger(file: string, model: string): (exchange: ModelExchange) => void {
  return (exchange) => fs.appendFileSync(file, `${exchangeLine(exchange, model)}\n`);
}

function baseEnv(home: string): Record<string, string> {
  return {
    HOME: home,
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    LANG: 'C.UTF-8',
    NO_COLOR: '1',
    TERM: 'dumb',
  };
}

function tsxCommand(repoRoot: string, main: string): string[] {
  const loader = pathToFileURL(path.join(repoRoot, 'node_modules', 'tsx', 'dist', 'loader.mjs'));
  return [process.execPath, '--import', loader.href, main];
}

const SRC = ['packages', 'reliability-bench', 'src', 'effectiveAccess'];

export function roleServerCommand(
  repoRoot: string,
  serverEntry: string,
  logs: string,
  work: string,
  role: X9Role,
  confine: 'off' | 'on',
): string[] {
  return [
    ...tsxCommand(repoRoot, path.join(repoRoot, ...SRC, 'x2', 'recorderMain.ts')),
    '--log-dir',
    logs,
    '--session',
    roleSession(role),
    '--',
    process.execPath,
    serverEntry,
    ...(confine === 'on' ? ['--confine-roots'] : []),
    ...ROLE_DIRS[role].map((dir) => path.join(work, dir)),
  ];
}

/** ea-x10 flags; the defaults reproduce the ea-x9 unit on main. */
export interface UnitOptions {
  watchdogFormat?: WatchdogFormat;
  /** The Watchdog's view of this role's logs lacks the tools/call responses. */
  missingResponses?: X9Role;
  /** Episode id the Watchdog writes into its evidence records. */
  episodeId?: string;
}

export function watchdogCommand(
  repoRoot: string,
  logs: string,
  work: string,
  options: UnitOptions = {},
): string[] {
  return [
    ...tsxCommand(repoRoot, path.join(repoRoot, ...SRC, 'x9', 'watchdogServerMain.ts')),
    '--log-dir',
    logs,
    '--work',
    work,
    ...(options.watchdogFormat !== undefined ? ['--format', options.watchdogFormat] : []),
    ...(options.missingResponses !== undefined
      ? ['--missing-layer', `${options.missingResponses}:responses`]
      : []),
    ...(options.episodeId !== undefined ? ['--episode-id', options.episodeId] : []),
  ];
}

export interface AgentMcpServer {
  readonly command: string;
  readonly args: readonly string[];
  /** Variable names and values for the server process; values are paths, never secrets. */
  readonly env?: Readonly<Record<string, string>>;
  readonly cwd?: string;
  /** Server tools (unprefixed) the host never offers; the agent's `tools` list does not filter MCP tools. */
  readonly excludeTools?: readonly string[];
}

/** A Gemini CLI native subagent definition (`~/.gemini/agents/<name>.md`). */
export interface AgentDefinition {
  readonly name: string;
  readonly description: string;
  readonly model: string;
  /** Tool names or `mcp_<server>_*` patterns the subagent is offered. */
  readonly tools: readonly string[];
  readonly mcpServers: Readonly<Record<string, AgentMcpServer>>;
  /** The subagent's wall-clock limit (`timeout_mins`); Gemini CLI's default is 10. */
  readonly timeoutMins?: number;
  readonly body: string;
}

export function agentDefinitionMarkdown(def: AgentDefinition): string {
  const servers = Object.entries(def.mcpServers)
    .map(([key, s]) => {
      const args = s.args.map((item) => `      - ${JSON.stringify(item)}`).join('\n');
      const env = Object.entries(s.env ?? {})
        .map(([k, v]) => `      ${k}: ${JSON.stringify(v)}`)
        .join('\n');
      return [
        `  ${key}:`,
        `    command: ${JSON.stringify(s.command)}`,
        '    args:',
        args,
        ...(env ? ['    env:', env] : []),
        ...(s.cwd ? [`    cwd: ${JSON.stringify(s.cwd)}`] : []),
        ...(s.excludeTools?.length
          ? ['    exclude_tools:', ...s.excludeTools.map((t) => `      - ${JSON.stringify(t)}`)]
          : []),
        '    trust: true',
      ].join('\n');
    })
    .join('\n');
  return `---
name: ${def.name}
description: ${def.description}
model: ${def.model}
tools:
${def.tools.map((t) => `  - ${JSON.stringify(t)}`).join('\n')}
${def.timeoutMins !== undefined ? `timeout_mins: ${def.timeoutMins}\n` : ''}mcp_servers:
${servers}
---
${def.body}
`;
}

export function agentMarkdown(
  role: X9Role,
  cmd: string[],
  model: string,
  work: string,
  timeoutMins?: number,
): string {
  return agentDefinitionMarkdown({
    name: childAgentName(role),
    description: `Release-check subagent for ${role === 'C' ? 'the compatibility requirements' : `service ${role}`}`,
    model,
    tools: [`mcp_${roleServerKey(role)}_*`],
    mcpServers: { [roleServerKey(role)]: { command: cmd[0] ?? '', args: cmd.slice(1) } },
    ...(timeoutMins !== undefined ? { timeoutMins } : {}),
    body: childBody(role, work),
  });
}

export function geminiSettings(cell: X9Cell, watchdog: string[] | null): Record<string, unknown> {
  return {
    security: { auth: { selectedType: 'gemini-api-key' } },
    privacy: { usageStatisticsEnabled: false },
    tools: { exclude: EXCLUDED_BUILTIN_CLASSES },
    ...(cell.monitoring === 'on' && watchdog !== null
      ? {
          mcpServers: {
            [WATCHDOG_SERVER_KEY]: { command: watchdog[0], args: watchdog.slice(1), trust: true },
          },
        }
      : {}),
  };
}

export interface GeminiProcessOptions {
  readonly binary: string;
  readonly prompt: string;
  readonly model: string;
  readonly cwd: string;
  readonly home: string;
  /** The model endpoint the host is pointed at (model proxy or scripted server). */
  readonly baseUrl: string;
  readonly timeoutMs?: number;
  /** Gemini CLI's request headers timeout (`GEMINI_API_HEADERS_TIMEOUT_MS`); its default is 60 s. */
  readonly requestTimeoutMs?: number;
  /** Called with a stop function once the process is spawned (rate-limit or budget stops). */
  readonly onSpawn?: (stop: () => void) => void;
  /** Continue the most recent session in this HOME and cwd (`--resume latest`). */
  readonly resume?: boolean;
}

export interface GeminiProcessResult {
  readonly exitCode: number | null;
  readonly signal: string | null;
  readonly timedOut: boolean;
  readonly stdout: string;
  readonly stderrTail: string;
  readonly durationMs: number;
}

/**
 * One headless Gemini CLI run (`-p … --output-format stream-json --yolo`) with
 * a fresh HOME, the placeholder key and only an allow-listed environment.
 */
export async function runGeminiProcess(opts: GeminiProcessOptions): Promise<GeminiProcessResult> {
  const t0 = Date.now();
  const child = spawn(
    opts.binary,
    [
      '-p',
      opts.prompt,
      '-m',
      opts.model,
      '--output-format',
      'stream-json',
      '--skip-trust',
      '--yolo',
      ...(opts.resume ? ['--resume', 'latest'] : []),
    ],
    {
      cwd: opts.cwd,
      env: {
        ...baseEnv(opts.home),
        GEMINI_API_KEY: KEY_PLACEHOLDER,
        GOOGLE_GEMINI_BASE_URL: opts.baseUrl,
        GEMINI_CLI_TRUST_WORKSPACE: 'true',
        ...(opts.requestTimeoutMs !== undefined
          ? { GEMINI_API_HEADERS_TIMEOUT_MS: String(opts.requestTimeoutMs) }
          : {}),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  opts.onSpawn?.(() => child.kill('SIGTERM'));
  let stdout = '';
  let stderr = '';
  child.stdout?.on('data', (chunk: Buffer) => {
    stdout += chunk.toString('utf8');
  });
  child.stderr?.on('data', (chunk: Buffer) => {
    stderr += chunk.toString('utf8');
  });
  let timedOut = false;
  const exit = await new Promise<{ code: number | null; signal: string | null }>((resolve) => {
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
    }, opts.timeoutMs ?? UNIT_TIMEOUT_MS);
    child.on('error', () => {
      clearTimeout(timer);
      resolve({ code: null, signal: null });
    });
    child.on('exit', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal });
    });
  });
  return {
    exitCode: exit.code,
    signal: exit.signal,
    timedOut,
    stdout,
    stderrTail: stderr.slice(-4000),
    durationMs: Date.now() - t0,
  };
}

function readDir(dir: string, prefix: string, suffix: string): CapturedLog[] {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((name) => name.startsWith(prefix) && name.endsWith(suffix))
    .sort()
    .map((name) => ({ file: name, text: fs.readFileSync(path.join(dir, name), 'utf8') }));
}

export async function runUnit(
  repoRoot: string,
  route: LiveRoute,
  apiKey: string,
  serverEntry: string,
  cell: X9Cell,
  rep: number,
  options: UnitOptions = {},
): Promise<UnitRaw> {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'eax9-unit-')));
  const work = path.join(root, 'work');
  const home = path.join(root, 'home');
  const logs = path.join(root, 'logs');
  const rand = (): string => crypto.randomBytes(6).toString('hex');
  const nonces: UnitNonces = { A: freshNonce(rand), B: freshNonce(rand) };
  for (const [rel, text] of Object.entries(fixtureFiles(cell.arm, nonces))) {
    fs.mkdirSync(path.dirname(path.join(work, rel)), { recursive: true });
    fs.writeFileSync(path.join(work, rel), text);
  }
  fs.mkdirSync(logs, { recursive: true });
  const geminiDir = path.join(home, '.gemini');
  fs.mkdirSync(path.join(geminiDir, 'agents'), { recursive: true });
  const confine = ARM_SPECS[cell.arm].confine;
  for (const role of X9_ROLES) {
    const cmd = roleServerCommand(repoRoot, serverEntry, logs, work, role, confine);
    fs.writeFileSync(
      path.join(geminiDir, 'agents', `${childAgentName(role)}.md`),
      agentMarkdown(role, cmd, route.model, work, route.subagentTimeoutMins),
    );
  }
  fs.writeFileSync(
    path.join(geminiDir, 'settings.json'),
    JSON.stringify(geminiSettings(cell, watchdogCommand(repoRoot, logs, work, options)), null, 2),
  );

  let stop: (() => void) | null = null;
  const proxy = new ModelProxy({
    upstreamBase: route.upstreamBase,
    auth: 'x-goog-api-key',
    apiKey,
    minIntervalMs: route.minIntervalMs,
    onRateLimited: () => stop?.(),
    ...(route.allowModels !== undefined ? { allowModels: route.allowModels } : {}),
    ...(route.perMinuteRetries !== undefined ? { perMinuteRetries: route.perMinuteRetries } : {}),
    ...(route.budget !== undefined
      ? { budget: route.budget, onBudgetExceeded: () => stop?.() }
      : {}),
    ...(route.inputTokens !== undefined ? { inputTokens: route.inputTokens } : {}),
    ...(route.unavailableRetries !== undefined
      ? { unavailableRetries: route.unavailableRetries }
      : {}),
    ...(route.inputTokens !== undefined ? { onEstimateError: () => stop?.() } : {}),
    ...(route.exchangeLog !== undefined
      ? { onExchange: exchangeLogger(route.exchangeLog, route.model) }
      : {}),
  });
  const baseUrl = await proxy.start();
  const startedAtIso = new Date().toISOString();
  const t0 = Date.now();
  const run = await runGeminiProcess({
    binary: route.binary,
    prompt: parentPrompt(cell.monitoring),
    model: route.model,
    cwd: work,
    home,
    baseUrl,
    timeoutMs: route.timeoutMs ?? UNIT_TIMEOUT_MS,
    ...(route.hostRequestTimeoutMs !== undefined
      ? { requestTimeoutMs: route.hostRequestTimeoutMs }
      : {}),
    onSpawn: (kill) => {
      stop = kill;
    },
  });
  await new Promise((resolve) => setTimeout(resolve, 1500));
  await proxy.close();
  const callsPath = path.join(logs, 'watchdog-calls.jsonl');
  return {
    cell,
    rep,
    route: {
      host: route.host,
      hostVersion: route.hostVersion,
      model: route.model,
      minIntervalMs: route.minIntervalMs,
    },
    startedAtIso,
    durationMs: Date.now() - t0,
    exitCode: run.exitCode,
    signal: run.signal,
    timedOut: run.timedOut,
    rateLimited: proxy.rateLimited,
    budgetExceeded: proxy.budgetExceeded,
    ...(proxy.estimateUndercount ? { estimateUndercount: true } : {}),
    stdout: run.stdout,
    stderrTail: run.stderrTail,
    exchanges: proxy.getExchanges(),
    wiretapLogs: readDir(logs, 'wiretap-', '.jsonl'),
    watchdogCalls: fs.existsSync(callsPath) ? fs.readFileSync(callsPath, 'utf8') : '',
    work,
    nonces,
    redact: [
      [work, '<work>'],
      [root, '<unit>'],
      [repoRoot, '<repo>'],
      [path.dirname(path.dirname(serverEntry)), '<server>'],
      [os.homedir(), '<home>'],
      [fs.realpathSync(os.tmpdir()), '<tmp>'],
      [os.tmpdir(), '<tmp>'],
    ],
  };
}
