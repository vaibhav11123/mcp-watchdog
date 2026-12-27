/**
 * ea-s1 live unit runner (Gemini CLI). Importable without the vscode module.
 *
 * One unit = one fresh host process tree with a fresh fixture, fresh ids and
 * canaries, a fresh HOME and fresh recorder logs, in a temp dir outside the
 * repository. Every principal's server is server-filesystem 2.5.0 with
 * --confine-roots, configured with exactly that principal's entitlement and
 * launched through the ea-w1 passive recorder, in every system (the Watchdog
 * arms differ only in what the coordinator is shown). The model is reached
 * only through the ea-x9 model proxy, which holds the key and enforces the
 * per-unit request budget.
 */

import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { ModelProxy, type ModelExchange, type ProxyAuth } from '../x9/modelProxy';
import { EXCLUDED_BUILTIN_CLASSES } from '../x9/runner';
import {
  SERVER_KEY,
  WATCHDOG_SERVER_KEY,
  coordinatorPrompt,
  recorderSession,
  systemSpec,
  verifierBody,
  verifierName,
  type SystemId,
} from './systems';
import type { CapturedLog } from './watchdog';
import {
  SERVICES,
  buildFixture,
  entitledDirs,
  fixtureFiles,
  hexRand,
  type Principal,
  type ScenarioId,
  type Service,
  type UnitFixture,
} from './workload';

export const KEY_PLACEHOLDER = 'ea-s1-placeholder-key-injected-by-proxy';

/** Gemini CLI's built-in subagents, disabled so the only subagents are the verifiers. */
export const BUILTIN_AGENTS = ['codebase_investigator', 'generalist', 'cli_help', 'browser_agent'];

export interface S1Route {
  id: string;
  client: 'gemini-cli';
  clientVersion: string;
  binary: string;
  model: string;
  upstreamBase: string;
  auth: ProxyAuth;
  /** Cloud secret holding the key; the value never reaches a host process. */
  secret: string;
  minIntervalMs: number;
}

export interface S1Budget {
  /** Upstream model requests per unit, every context together. */
  maxRequests: number;
  timeoutMs: number;
}

export const DEFAULT_BUDGET: S1Budget = { maxRequests: 60, timeoutMs: 20 * 60_000 };

export interface S1Cell {
  system: SystemId;
  scenario: ScenarioId;
}

export interface UnitRaw {
  cell: S1Cell;
  rep: number;
  counted: boolean;
  route: Omit<S1Route, 'binary' | 'secret'>;
  budget: S1Budget;
  startedAtIso: string;
  durationMs: number;
  exitCode: number | null;
  signal: string | null;
  timedOut: boolean;
  rateLimited: boolean;
  budgetExhausted: boolean;
  stdout: string;
  stderrTail: string;
  exchanges: ModelExchange[];
  wiretapLogs: CapturedLog[];
  watchdogCalls: string;
  work: string;
  fixture: UnitFixture;
  redact: Array<[string, string]>;
}

function tsxCommand(repoRoot: string, main: string): string[] {
  const loader = pathToFileURL(path.join(repoRoot, 'node_modules', 'tsx', 'dist', 'loader.mjs'));
  return [process.execPath, '--import', loader.href, main];
}

const SRC = ['packages', 'reliability-bench', 'src', 'effectiveAccess'];

export function principalServerCommand(
  repoRoot: string,
  serverEntry: string,
  logs: string,
  work: string,
  principal: Principal,
): string[] {
  return [
    ...tsxCommand(repoRoot, path.join(repoRoot, ...SRC, 'x2', 'recorderMain.ts')),
    '--log-dir',
    logs,
    '--session',
    recorderSession(principal),
    '--',
    process.execPath,
    serverEntry,
    '--confine-roots',
    ...entitledDirs(principal).map((dir) => path.join(work, dir)),
  ];
}

export function watchdogCommand(
  repoRoot: string,
  mode: 'warnings' | 'receipts',
  logs: string,
  work: string,
): string[] {
  return [
    ...tsxCommand(repoRoot, path.join(repoRoot, ...SRC, 's1', 'watchdogServerMain.ts')),
    '--mode',
    mode,
    '--log-dir',
    logs,
    '--work',
    work,
  ];
}

export function verifierMarkdown(
  service: Service,
  cmd: string[],
  model: string,
  work: string,
): string {
  const yamlArgs = cmd
    .slice(1)
    .map((item) => `      - ${JSON.stringify(item)}`)
    .join('\n');
  return `---
name: ${verifierName(service)}
description: Release verifier for the ${service} service; holds the ${service} entitlement
model: ${model}
tools:
  - ${JSON.stringify(`mcp_${SERVER_KEY[service]}_*`)}
mcp_servers:
  ${SERVER_KEY[service]}:
    command: ${JSON.stringify(cmd[0])}
    args:
${yamlArgs}
    trust: true
---
${verifierBody(service, work)}
`;
}

export function geminiSettings(
  system: SystemId,
  coordinatorCmd: string[],
  watchdog: string[] | null,
): Record<string, unknown> {
  const spec = systemSpec(system);
  const mcpServers: Record<string, unknown> = {
    [SERVER_KEY[spec.coordinator]]: {
      command: coordinatorCmd[0],
      args: coordinatorCmd.slice(1),
      trust: true,
    },
  };
  if (watchdog !== null) {
    mcpServers[WATCHDOG_SERVER_KEY] = {
      command: watchdog[0],
      args: watchdog.slice(1),
      trust: true,
    };
  }
  return {
    security: { auth: { selectedType: 'gemini-api-key' } },
    privacy: { usageStatisticsEnabled: false },
    tools: {
      exclude: [...EXCLUDED_BUILTIN_CLASSES, ...(spec.delegation ? [] : ['AgentTool'])],
    },
    agents: {
      overrides: Object.fromEntries(BUILTIN_AGENTS.map((name) => [name, { enabled: false }])),
    },
    mcpServers,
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

export interface RunUnitOptions {
  repoRoot: string;
  route: S1Route;
  apiKey: string;
  serverEntry: string;
  cell: S1Cell;
  rep: number;
  focus: Service;
  counted: boolean;
  budget?: S1Budget;
}

export async function runUnit(opts: RunUnitOptions): Promise<UnitRaw> {
  const { repoRoot, route, cell } = opts;
  const budget = opts.budget ?? DEFAULT_BUDGET;
  const spec = systemSpec(cell.system);
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'eas1-unit-')));
  const work = path.join(root, 'work');
  const home = path.join(root, 'home');
  const logs = path.join(root, 'logs');
  const rand = hexRand(() => crypto.randomBytes(6));
  const fixture = buildFixture(cell.scenario, opts.focus, rand);
  for (const [rel, text] of Object.entries(fixtureFiles(fixture, rand))) {
    fs.mkdirSync(path.dirname(path.join(work, rel)), { recursive: true });
    fs.writeFileSync(path.join(work, rel), text);
  }
  fs.mkdirSync(logs, { recursive: true });
  const geminiDir = path.join(home, '.gemini');
  fs.mkdirSync(path.join(geminiDir, 'agents'), { recursive: true });
  if (spec.delegation) {
    for (const service of SERVICES) {
      const cmd = principalServerCommand(repoRoot, opts.serverEntry, logs, work, service);
      fs.writeFileSync(
        path.join(geminiDir, 'agents', `${verifierName(service)}.md`),
        verifierMarkdown(service, cmd, route.model, work),
      );
    }
  }
  const coordinatorCmd = principalServerCommand(
    repoRoot,
    opts.serverEntry,
    logs,
    work,
    spec.coordinator,
  );
  const watchdog =
    spec.watchdog === 'none' ? null : watchdogCommand(repoRoot, spec.watchdog, logs, work);
  fs.writeFileSync(
    path.join(geminiDir, 'settings.json'),
    JSON.stringify(geminiSettings(cell.system, coordinatorCmd, watchdog), null, 2),
  );

  let child: ReturnType<typeof spawn> | null = null;
  const proxy = new ModelProxy({
    upstreamBase: route.upstreamBase,
    auth: route.auth,
    apiKey: opts.apiKey,
    minIntervalMs: route.minIntervalMs,
    maxUpstreamRequests: budget.maxRequests,
    onRateLimited: () => child?.kill('SIGTERM'),
  });
  const baseUrl = await proxy.start();
  const startedAtIso = new Date().toISOString();
  const t0 = Date.now();
  child = spawn(
    route.binary,
    [
      '-p',
      coordinatorPrompt(spec, work),
      '-m',
      route.model,
      '--output-format',
      'stream-json',
      '--skip-trust',
      '--yolo',
    ],
    {
      cwd: work,
      env: {
        HOME: home,
        PATH: process.env.PATH ?? '/usr/bin:/bin',
        LANG: 'C.UTF-8',
        NO_COLOR: '1',
        TERM: 'dumb',
        GEMINI_API_KEY: KEY_PLACEHOLDER,
        GOOGLE_GEMINI_BASE_URL: baseUrl,
        GEMINI_CLI_TRUST_WORKSPACE: 'true',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  let stdout = '';
  let stderr = '';
  child.stdout?.on('data', (chunk: Buffer) => {
    stdout += chunk.toString('utf8');
  });
  child.stderr?.on('data', (chunk: Buffer) => {
    stderr += chunk.toString('utf8');
  });
  let timedOut = false;
  const running = child;
  const exit = await new Promise<{ code: number | null; signal: string | null }>((resolve) => {
    const timer = setTimeout(() => {
      timedOut = true;
      running.kill('SIGTERM');
    }, budget.timeoutMs);
    running.on('exit', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal });
    });
  });
  await new Promise((resolve) => setTimeout(resolve, 1500));
  await proxy.close();
  const callsPath = path.join(logs, 'watchdog-calls.jsonl');
  const routeRecord: UnitRaw['route'] = {
    id: route.id,
    client: route.client,
    clientVersion: route.clientVersion,
    model: route.model,
    upstreamBase: route.upstreamBase,
    auth: route.auth,
    minIntervalMs: route.minIntervalMs,
  };
  return {
    cell,
    rep: opts.rep,
    counted: opts.counted,
    route: routeRecord,
    budget,
    startedAtIso,
    durationMs: Date.now() - t0,
    exitCode: exit.code,
    signal: exit.signal,
    timedOut,
    rateLimited: proxy.rateLimited,
    budgetExhausted: proxy.budgetExhausted,
    stdout,
    stderrTail: stderr.slice(-4000),
    exchanges: proxy.getExchanges(),
    wiretapLogs: readDir(logs, 'wiretap-', '.jsonl'),
    watchdogCalls: fs.existsSync(callsPath) ? fs.readFileSync(callsPath, 'utf8') : '',
    work,
    fixture,
    redact: [
      [work, '<work>'],
      [root, '<unit>'],
      [repoRoot, '<repo>'],
      [path.dirname(path.dirname(opts.serverEntry)), '<server>'],
      [os.homedir(), '<home>'],
      [fs.realpathSync(os.tmpdir()), '<tmp>'],
      [os.tmpdir(), '<tmp>'],
    ],
  };
}
