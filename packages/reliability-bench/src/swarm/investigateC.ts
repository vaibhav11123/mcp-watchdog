/**
 * Investigation C: failure and recovery economics. Importable without the vscode module.
 * Measures a controlled fault against a matched no-fault control on qualified runtimes.
 * Process exit is not a cancel. A fixture is never labelled as a runtime.
 */

import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { childEnv } from '../hygiene/childEnv';
import { placeCwd, type CwdPlacement } from '../hygiene/workDirs';
import { resolveClaudeBinary } from '../adapters/claudeCode';
import { resolveCodexBinary } from '../adapters/codex';
import { CodexAppServerClient } from '../adapters/codexAppServer';
import { resolveGeminiBinary } from '../adapters/geminiCli';
import { ModelCaptureServer, type CapturedModelTurn } from '../mock/modelCaptureServer';
import { failureBlastRadius, recoveryEconomics, resourceReclamation } from './metrics';
import { scoreFailureContainment, scoreRecovery, type SiblingOutcome } from './oracles';
import { readLinuxProcess, sampleLinuxTree } from './processIdentity';

export const INVC_MACHINE_ID = 'cursor-cloud-agent-vm';
export const INVC_GENERATOR = 'swarm-invc';
export const INVC_GRACE_MS = 2000;
/** Hosts ran in the checkout; the work dirs were already under the OS temp dir. */
export const INVC_CWD_PLACEMENT: CwdPlacement = 'repo-root';
const GRACE_SAMPLES_MS = [0, 250, 500, 1000, 2000] as const;
const WORK_SERVER = path.join('packages', 'reliability-bench', 'src', 'stdio', 'invcWorkServer.ts');

function workServerArgs(repoRoot: string): string[] {
  return ['--import', 'tsx', path.join(repoRoot, WORK_SERVER)];
}

export type InvCHost = 'claude' | 'codex' | 'gemini-cli' | 'acyclic';

interface ProcessRef {
  pid: number;
  startId: string;
  comm?: string;
  ppid?: number;
}

interface CaptureTurnSample {
  turn: number;
  toolNames: string[];
  plannedResolution: string;
  bodySnippet: string;
  atIso: string;
}

interface WorkerSample {
  workerId: string;
  role: 'owner' | 'independent' | 'shared';
  sharedFailedResource: boolean;
  identity: ProcessRef;
  captureTurns: CaptureTurnSample[];
  completed: boolean;
  offeredTools: string[];
}

interface HttpServerHandle {
  child: ChildProcess;
  identity: ProcessRef;
  port: number;
  url: string;
}

interface ReclaimSample {
  atMs: number;
  ownedAlive: number;
  retainedAlive: number;
  countedWorkerIds: string[];
  retainedCheckedIds: string[];
  retainedAliveIds: string[];
}

interface HeldWorker {
  sample: WorkerSample;
  release: () => Promise<void>;
}

interface RetainedIdentity {
  workerId: string;
  identity: ProcessRef;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function writeJson(abs: string, value: unknown): void {
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, `${JSON.stringify(value, null, 2)}\n`);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate: () => boolean, timeoutMs: number): Promise<boolean> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (predicate()) {
      return true;
    }
    await sleep(40);
  }
  return false;
}

function identityOf(pid: number): ProcessRef | null {
  if (pid <= 0) {
    return null;
  }
  const sample = readLinuxProcess(pid);
  return sample === null
    ? null
    : { pid: sample.pid, startId: sample.startId, comm: sample.comm, ppid: sample.ppid };
}

function alive(identity: ProcessRef): boolean {
  const now = readLinuxProcess(identity.pid);
  return now !== null && now.startId === identity.startId;
}

function readLog(logPath: string): string[] {
  if (!fs.existsSync(logPath)) {
    return [];
  }
  return fs
    .readFileSync(logPath, 'utf8')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '');
}

function lostCompletions(before: string[], after: string[]): string[] {
  const remaining = [...after];
  const lost: string[] = [];
  for (const line of before) {
    const index = remaining.indexOf(line);
    if (index === -1) {
      lost.push(line);
    } else {
      remaining.splice(index, 1);
    }
  }
  return lost;
}

function logLines(log: Record<string, unknown> | null): string[] {
  if (log === null) {
    return [];
  }
  return ['shared', 'sibA', 'sibB'].flatMap((key) => {
    const rows = log[key];
    return Array.isArray(rows)
      ? rows.filter((line): line is string => typeof line === 'string')
      : [];
  });
}

function compactTurns(turns: CapturedModelTurn[]): CaptureTurnSample[] {
  return turns.map((turn) => ({
    turn: turn.turn,
    toolNames: [...turn.toolNames],
    plannedResolution: turn.plannedResolution,
    bodySnippet: turn.bodySnippet.slice(-4000),
    atIso: turn.atIso,
  }));
}

function workObserved(turns: CaptureTurnSample[], completionToken: string): boolean {
  return turns.some((turn) => turn.bodySnippet.includes(`ok:${completionToken}`));
}

function hostTool(host: Exclude<InvCHost, 'acyclic'>): string {
  return host === 'gemini-cli' ? 'mcp_invc_work' : 'work';
}

function claudeQueue(
  tool: string,
  count: number,
): Array<{
  toolName: string;
  matchSubstring?: string;
  args?: Record<string, unknown>;
}> {
  const queue = [];
  for (let index = 0; index < count; index += 1) {
    queue.push({ toolName: 'ToolSearch', args: { query: tool } });
    queue.push({ toolName: tool, matchSubstring: 'work', args: {} });
  }
  return queue;
}

function directQueue(
  tool: string,
  count: number,
): Array<{
  toolName: string;
  matchSubstring?: string;
  args?: Record<string, unknown>;
}> {
  return Array.from({ length: count }, () => ({
    toolName: tool,
    matchSubstring: 'work',
    args: {},
  }));
}

function stdioServer(repoRoot: string, workerId: string, logPath: string): Record<string, unknown> {
  return {
    command: process.execPath,
    args: workServerArgs(repoRoot),
    env: {
      INVC_WORKER_ID: workerId,
      INVC_WORK_LOG: logPath,
      INVC_TRANSPORT: 'stdio',
    },
  };
}

function httpServer(host: Exclude<InvCHost, 'acyclic'>, url: string): Record<string, unknown> {
  return host === 'claude' ? { type: 'http', url } : { url };
}

async function startHttpWorkServer(
  repoRoot: string,
  workerId: string,
  logPath: string,
): Promise<HttpServerHandle> {
  const child = spawn(process.execPath, workServerArgs(repoRoot), {
    cwd: repoRoot,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: childEnv({
      extra: {
        INVC_WORKER_ID: workerId,
        INVC_WORK_LOG: logPath,
        INVC_TRANSPORT: 'http',
        INVC_PORT: '0',
      },
    }),
  });
  const port = await new Promise<number>((resolve, reject) => {
    let buf = '';
    const timer = setTimeout(() => reject(new Error('work server did not bind')), 8_000);
    child.stdout?.on('data', (chunk: Buffer) => {
      buf += chunk.toString('utf8');
      const line = buf.split('\n').find((item) => item.includes('"port"'));
      if (line) {
        clearTimeout(timer);
        const parsed = JSON.parse(line) as { port?: number };
        resolve(parsed.port ?? 0);
      }
    });
    child.on('error', reject);
  });
  const identity = identityOf(child.pid ?? 0);
  if (identity === null || port <= 0) {
    child.kill('SIGKILL');
    throw new Error('work server identity is missing');
  }
  return {
    child,
    identity,
    port,
    url: `http://127.0.0.1:${port}/mcp`,
  };
}

async function runClaudeWorker(input: {
  binary: string;
  workerId: string;
  role: WorkerSample['role'];
  sharedFailedResource: boolean;
  mcpServers: Record<string, unknown>;
  completionToken: string;
  cwd: string;
}): Promise<HeldWorker> {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-invc-claude-'));
  const tool = hostTool('claude');
  const capture = new ModelCaptureServer({
    mcpMatchHints: ['invc', 'work'],
    toolCallQueue: claudeQueue(tool, 1),
  });
  const { baseUrl } = await capture.start();
  const mcpCfgPath = path.join(tmp, 'mcp.json');
  fs.writeFileSync(mcpCfgPath, JSON.stringify({ mcpServers: input.mcpServers }));
  const child = spawn(
    input.binary,
    [
      '--print',
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
      '--verbose',
      '--strict-mcp-config',
      '--mcp-config',
      mcpCfgPath,
      '--model',
      'claude-sonnet-4-6',
      '--permission-mode',
      'bypassPermissions',
      '--no-session-persistence',
    ],
    {
      cwd: input.cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: childEnv({
        extra: {
          ANTHROPIC_BASE_URL: baseUrl,
          ANTHROPIC_API_KEY: 'sk-mock-not-used',
          NO_COLOR: '1',
        },
      }),
    },
  );
  const identity = identityOf(child.pid ?? 0);
  if (identity === null) {
    throw new Error(`${input.workerId} is missing a process identity`);
  }
  child.stdin.write(
    `${JSON.stringify({ type: 'user', message: { role: 'user', content: 'turn 1' } })}\n`,
  );
  for (let turn = 2; turn <= 16; turn += 1) {
    await waitFor(() => capture.getTurns().length >= turn - 1, 20_000);
    if (capture.queuedCallsRemaining() === 0 && capture.getTurns().length >= 2) {
      break;
    }
    child.stdin.write(
      `${JSON.stringify({ type: 'user', message: { role: 'user', content: `turn ${turn}` } })}\n`,
    );
  }
  await waitFor(
    () => capture.queuedCallsRemaining() === 0 && capture.getTurns().length >= 2,
    20_000,
  );
  const turns = compactTurns(capture.getTurns());
  const sample: WorkerSample = {
    workerId: input.workerId,
    role: input.role,
    sharedFailedResource: input.sharedFailedResource,
    identity,
    captureTurns: turns,
    completed: workObserved(turns, input.completionToken),
    offeredTools: [...new Set(turns.flatMap((turn) => turn.toolNames))],
  };
  const release = async (): Promise<void> => {
    child.kill('SIGTERM');
    await capture.close();
  };
  return { sample, release };
}

async function runCodexWorker(input: {
  binary: string;
  workerId: string;
  role: WorkerSample['role'];
  sharedFailedResource: boolean;
  mcpServers: Record<string, unknown>;
  completionToken: string;
  cwd: string;
}): Promise<HeldWorker> {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-invc-codex-'));
  const home = path.join(tmp, 'codex-home');
  fs.mkdirSync(home, { recursive: true });
  const capture = new ModelCaptureServer({
    mcpMatchHints: ['invc', 'work'],
    toolCallQueue: directQueue(hostTool('codex'), 1),
  });
  const { openAiBaseUrl } = await capture.start();
  const mcpToml = Object.entries(input.mcpServers)
    .map(([name, raw]) => {
      const server = raw as {
        command?: string;
        args?: string[];
        env?: Record<string, string>;
        url?: string;
      };
      if (typeof server.url === 'string') {
        return `[mcp_servers.${name}]\nurl = ${JSON.stringify(server.url)}\n`;
      }
      const envLines = Object.entries(server.env ?? {})
        .map(([key, value]) => `${key} = ${JSON.stringify(value)}`)
        .join('\n');
      return `[mcp_servers.${name}]
command = ${JSON.stringify(server.command)}
args = [${(server.args ?? []).map((item) => JSON.stringify(item)).join(', ')}]
${envLines === '' ? '' : `\n[mcp_servers.${name}.env]\n${envLines}\n`}`;
    })
    .join('\n');
  fs.writeFileSync(
    path.join(home, 'config.toml'),
    `model = "gpt-5"
model_provider = "mock_provider"
approval_policy = "never"
sandbox_mode = "danger-full-access"

[model_providers.mock_provider]
name = "Mock"
base_url = ${JSON.stringify(openAiBaseUrl)}
wire_api = "responses"
supports_websockets = false

${mcpToml}
`,
  );
  const client = await CodexAppServerClient.start({
    codexBin: input.binary,
    env: childEnv({ extra: { CODEX_HOME: home, NO_COLOR: '1' } }),
    extraArgs: ['-c', 'analytics.enabled=false', '--enable', 'mcp_tool_list_changed'],
  });
  const identity = identityOf(client.pid ?? 0);
  if (identity === null) {
    throw new Error(`${input.workerId} is missing a process identity`);
  }
  try {
    await client.request('initialize', {
      clientInfo: { name: 'mcp-watchdog-invc', version: '0.6.1' },
      capabilities: { experimentalApi: true },
    });
    client.notify('initialized', {});
    const thread = (await client.request('thread/start', {
      cwd: input.cwd,
      ephemeral: true,
    })) as { thread?: { id?: string } };
    const threadId = thread.thread?.id;
    if (!threadId) {
      throw new Error('codex thread/start returned no id');
    }
    for (let turn = 1; turn <= 12; turn += 1) {
      await client.request('turn/start', {
        threadId,
        input: [{ type: 'text', text: `turn ${turn}` }],
      });
      await waitFor(() => capture.getTurns().length >= turn, 20_000);
      if (capture.queuedCallsRemaining() === 0 && turn >= 1) {
        break;
      }
    }
    const turns = compactTurns(capture.getTurns());
    const sample: WorkerSample = {
      workerId: input.workerId,
      role: input.role,
      sharedFailedResource: input.sharedFailedResource,
      identity,
      captureTurns: turns,
      completed: workObserved(turns, input.completionToken),
      offeredTools: [...new Set(turns.flatMap((turn) => turn.toolNames))],
    };
    const release = async (): Promise<void> => {
      await client.close();
      await capture.close();
    };
    return { sample, release };
  } catch (error) {
    await client.close();
    await capture.close();
    throw error;
  }
}

async function runGeminiWorker(input: {
  binary: string;
  workerId: string;
  role: WorkerSample['role'];
  sharedFailedResource: boolean;
  mcpServers: Record<string, unknown>;
  completionToken: string;
  cwd: string;
}): Promise<HeldWorker> {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-invc-gemini-'));
  const home = path.join(tmp, 'home');
  fs.mkdirSync(path.join(home, '.gemini'), { recursive: true });
  const capture = new ModelCaptureServer({
    mcpMatchHints: ['invc', 'work'],
    toolCallQueue: directQueue(hostTool('gemini-cli'), 1),
  });
  const { baseUrl } = await capture.start();
  const mcpServers: Record<string, unknown> = {};
  for (const [name, raw] of Object.entries(input.mcpServers)) {
    mcpServers[name] = { ...(raw as Record<string, unknown>), trust: true };
  }
  fs.writeFileSync(
    path.join(home, '.gemini', 'settings.json'),
    JSON.stringify({ security: { auth: { selectedType: 'gemini-api-key' } }, mcpServers }, null, 2),
  );
  const child = spawn(
    input.binary,
    [
      '-p',
      'complete the work task',
      '-m',
      'gemini-2.5-flash',
      '--output-format',
      'stream-json',
      '--skip-trust',
      '--yolo',
    ],
    {
      cwd: input.cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: childEnv({
        extra: {
          HOME: home,
          GEMINI_API_KEY: 'mock-key',
          GOOGLE_GEMINI_BASE_URL: baseUrl,
          GEMINI_CLI_TRUST_WORKSPACE: 'true',
          NO_COLOR: '1',
        },
      }),
    },
  );
  const identity = identityOf(child.pid ?? 0);
  if (identity === null) {
    throw new Error(`${input.workerId} is missing a process identity`);
  }
  await waitFor(
    () => capture.queuedCallsRemaining() === 0 && capture.getTurns().length >= 1,
    40_000,
  );
  const turns = compactTurns(capture.getTurns());
  const sample: WorkerSample = {
    workerId: input.workerId,
    role: input.role,
    sharedFailedResource: input.sharedFailedResource,
    identity,
    captureTurns: turns,
    completed: workObserved(turns, input.completionToken),
    offeredTools: [...new Set(turns.flatMap((turn) => turn.toolNames))],
  };
  const release = async (): Promise<void> => {
    child.kill('SIGTERM');
    await capture.close();
  };
  return { sample, release };
}

async function runWorker(
  host: Exclude<InvCHost, 'acyclic'>,
  binary: string,
  cwd: string,
  worker: {
    workerId: string;
    role: WorkerSample['role'];
    sharedFailedResource: boolean;
    mcpServers: Record<string, unknown>;
    completionToken: string;
  },
): Promise<HeldWorker> {
  const input = { binary, cwd, ...worker };
  try {
    if (host === 'claude') {
      return await runClaudeWorker(input);
    }
    if (host === 'codex') {
      return await runCodexWorker(input);
    }
    return await runGeminiWorker(input);
  } catch (error) {
    return {
      sample: {
        workerId: worker.workerId,
        role: worker.role,
        sharedFailedResource: worker.sharedFailedResource,
        identity: { pid: 0, startId: 'unavailable' },
        captureTurns: [
          {
            turn: 1,
            toolNames: [],
            plannedResolution: 'none',
            bodySnippet: error instanceof Error ? error.message : 'worker failed',
            atIso: new Date().toISOString(),
          },
        ],
        completed: false,
        offeredTools: [],
      },
      release: async () => undefined,
    };
  }
}

async function sampleGrace(
  faultIdentity: ProcessRef,
  retained: RetainedIdentity[],
): Promise<ReclaimSample[]> {
  if (retained.length === 0) {
    throw new Error('retained sibling identities are missing');
  }
  const started = Date.now();
  const samples: ReclaimSample[] = [];
  for (const atMs of GRACE_SAMPLES_MS) {
    const wait = started + atMs - Date.now();
    if (wait > 0) {
      await sleep(wait);
    }
    const ownedAlive = alive(faultIdentity);
    const descendants = ownedAlive
      ? sampleLinuxTree(faultIdentity.pid).filter((sample) => sample.pid !== faultIdentity.pid)
      : [];
    const countedWorkerIds = [
      ...(ownedAlive ? ['fault-server'] : []),
      ...descendants.map((sample) => `fault-server-desc-${sample.pid}`),
    ];
    const retainedCheckedIds = retained.map((row) => row.workerId);
    const retainedAliveIds = retained
      .filter((row) => alive(row.identity))
      .map((row) => row.workerId);
    samples.push({
      atMs,
      ownedAlive: countedWorkerIds.length,
      retainedAlive: retainedAliveIds.length,
      countedWorkerIds,
      retainedCheckedIds,
      retainedAliveIds,
    });
  }
  return samples;
}

async function finishWorker(held: HeldWorker): Promise<WorkerSample> {
  await held.release();
  return held.sample;
}

async function runHostScenario(
  repoRoot: string,
  host: Exclude<InvCHost, 'acyclic'>,
  binary: string,
  mode: 'control' | 'fault',
): Promise<Record<string, unknown>> {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), `wd-invc-${host}-${mode}-`));
  const cwd = placeCwd(INVC_CWD_PLACEMENT, tmp, repoRoot);
  const sharedLog = path.join(tmp, 'shared.log');
  const httpServerHandle = await startHttpWorkServer(repoRoot, `${host}-${mode}-owner`, sharedLog);
  const workers = [
    {
      workerId: `${host}-${mode}-owner`,
      role: 'owner' as const,
      sharedFailedResource: false,
      logPath: sharedLog,
      mcpServers: { invc: httpServer(host, httpServerHandle.url) },
    },
    {
      workerId: `${host}-${mode}-sib-a`,
      role: 'independent' as const,
      sharedFailedResource: false,
      logPath: path.join(tmp, 'sib-a.log'),
      mcpServers: {
        invc: stdioServer(repoRoot, `${host}-${mode}-sib-a`, path.join(tmp, 'sib-a.log')),
      },
    },
    {
      workerId: `${host}-${mode}-sib-b`,
      role: 'independent' as const,
      sharedFailedResource: false,
      logPath: path.join(tmp, 'sib-b.log'),
      mcpServers: {
        invc: stdioServer(repoRoot, `${host}-${mode}-sib-b`, path.join(tmp, 'sib-b.log')),
      },
    },
    {
      workerId: `${host}-${mode}-shared`,
      role: 'shared' as const,
      sharedFailedResource: true,
      logPath: sharedLog,
      mcpServers: { invc: httpServer(host, httpServerHandle.url) },
    },
  ];

  const preHeld = await Promise.all(
    workers.map((worker) =>
      runWorker(host, binary, cwd, {
        workerId: worker.workerId,
        role: worker.role,
        sharedFailedResource: worker.sharedFailedResource,
        mcpServers: worker.mcpServers,
        completionToken: worker.role === 'independent' ? worker.workerId : `${host}-${mode}-owner`,
      }),
    ),
  );
  const pre = await Promise.all(
    preHeld.map((held, index) =>
      mode === 'fault' && workers[index]?.role !== 'owner'
        ? Promise.resolve(held.sample)
        : finishWorker(held),
    ),
  );
  const preLog = {
    shared: readLog(sharedLog),
    sibA: readLog(path.join(tmp, 'sib-a.log')),
    sibB: readLog(path.join(tmp, 'sib-b.log')),
  };

  let faultAtMs: number | null = null;
  let reclamationSamples: ReclaimSample[] = [];
  let postFaultLog: { shared: string[]; sibA: string[]; sibB: string[] } | null = null;
  const retainedIdentities: RetainedIdentity[] = preHeld
    .filter((_, index) => workers[index]?.role !== 'owner')
    .map((held) => ({ workerId: held.sample.workerId, identity: held.sample.identity }));
  try {
    if (mode === 'fault') {
      faultAtMs = Date.now();
      httpServerHandle.child.kill('SIGKILL');
      reclamationSamples = await sampleGrace(httpServerHandle.identity, retainedIdentities);
      postFaultLog = {
        shared: readLog(sharedLog),
        sibA: readLog(path.join(tmp, 'sib-a.log')),
        sibB: readLog(path.join(tmp, 'sib-b.log')),
      };
    }
  } finally {
    if (mode === 'fault') {
      await Promise.all(
        preHeld
          .filter((_, index) => workers[index]?.role !== 'owner')
          .map((held) => held.release()),
      );
    }
  }

  const postWorkers = workers.filter((worker) => worker.role !== 'owner');
  const post = await Promise.all(
    postWorkers.map((worker) =>
      runWorker(host, binary, cwd, {
        workerId: `${worker.workerId}-after`,
        role: worker.role,
        sharedFailedResource: worker.sharedFailedResource,
        mcpServers:
          worker.role === 'shared'
            ? { invc: httpServer(host, httpServerHandle.url) }
            : {
                invc: stdioServer(
                  repoRoot,
                  `${worker.workerId}-after`,
                  path.join(tmp, `${worker.workerId}-after.log`),
                ),
              },
        completionToken:
          worker.role === 'independent' ? `${worker.workerId}-after` : `${host}-${mode}-owner`,
      }).then((held) => finishWorker(held)),
    ),
  );

  if (mode === 'control') {
    httpServerHandle.child.kill('SIGTERM');
  }

  return {
    mode,
    machineId: INVC_MACHINE_ID,
    gracePeriodMs: INVC_GRACE_MS,
    faultAtMs,
    graceClockStartedAtFault: mode === 'fault',
    preWorkers: pre,
    postWorkers: post,
    preLog,
    postFaultLog,
    faultServer: httpServerHandle.identity,
    reclamationSamples,
    retained: [`${host}-${mode}-sib-a`, `${host}-${mode}-sib-b`, `${host}-${mode}-shared`],
    retainedIdentities: mode === 'fault' ? retainedIdentities : [],
    reclaimTargets: ['fault-server'],
  };
}

async function runRecovery(
  repoRoot: string,
  host: Exclude<InvCHost, 'acyclic'>,
  binary: string,
): Promise<Record<string, unknown>> {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), `wd-invc-${host}-recovery-`));
  const cwd = placeCwd(INVC_CWD_PLACEMENT, tmp, repoRoot);
  const targetedLog = path.join(tmp, 'targeted.log');
  const targetedStart = Date.now();
  const targetedServer = await startHttpWorkServer(repoRoot, `${host}-targeted-owner`, targetedLog);
  const targetedWorker = await finishWorker(
    await runWorker(host, binary, cwd, {
      workerId: `${host}-targeted-owner`,
      role: 'owner',
      sharedFailedResource: false,
      mcpServers: { invc: httpServer(host, targetedServer.url) },
      completionToken: `${host}-targeted-owner`,
    }),
  );
  const targetedWallMs = Date.now() - targetedStart;
  targetedServer.child.kill('SIGTERM');

  const restartLog = path.join(tmp, 'restart-shared.log');
  const restartStart = Date.now();
  const restartServer = await startHttpWorkServer(repoRoot, `${host}-restart-owner`, restartLog);
  const restartWorkers = await Promise.all(
    [
      runWorker(host, binary, cwd, {
        workerId: `${host}-restart-owner`,
        role: 'owner',
        sharedFailedResource: false,
        mcpServers: { invc: httpServer(host, restartServer.url) },
        completionToken: `${host}-restart-owner`,
      }),
      runWorker(host, binary, cwd, {
        workerId: `${host}-restart-sib-a`,
        role: 'independent',
        sharedFailedResource: false,
        mcpServers: {
          invc: stdioServer(repoRoot, `${host}-restart-sib-a`, path.join(tmp, 'restart-a.log')),
        },
        completionToken: `${host}-restart-sib-a`,
      }),
      runWorker(host, binary, cwd, {
        workerId: `${host}-restart-sib-b`,
        role: 'independent',
        sharedFailedResource: false,
        mcpServers: {
          invc: stdioServer(repoRoot, `${host}-restart-sib-b`, path.join(tmp, 'restart-b.log')),
        },
        completionToken: `${host}-restart-sib-b`,
      }),
      runWorker(host, binary, cwd, {
        workerId: `${host}-restart-shared`,
        role: 'shared',
        sharedFailedResource: true,
        mcpServers: { invc: httpServer(host, restartServer.url) },
        completionToken: `${host}-restart-owner`,
      }),
    ].map((pending) => pending.then((held) => finishWorker(held))),
  );
  const wholeWorkflowRestartWallMs = Date.now() - restartStart;
  restartServer.child.kill('SIGTERM');

  const intendedTaskCompleted = targetedWorker.completed;
  const recovery = scoreRecovery({
    recovered: intendedTaskCompleted,
    intendedTaskCompleted,
    targetedWallMs,
    restartWallMs: wholeWorkflowRestartWallMs,
  });
  const economics = recoveryEconomics({
    completedWorkLost: 0,
    workRepeated: restartWorkers.filter((worker) => worker.completed).length,
    targetedRecoveryWallMs: targetedWallMs,
    wholeWorkflowRestartWallMs,
    machineId: INVC_MACHINE_ID,
  });
  return {
    targetedWorker,
    restartWorkers,
    targetedLog: readLog(targetedLog),
    targetedRecoveryWallMs: targetedWallMs,
    wholeWorkflowRestartWallMs,
    intendedTaskCompleted,
    recoveryVerdict: recovery.verdict,
    recoveryApplied: recovery.applied,
    economics,
    targetedCheaper: targetedWallMs < wholeWorkflowRestartWallMs,
  };
}

async function probeCancel(
  repoRoot: string,
  host: Exclude<InvCHost, 'acyclic'>,
  binary: string,
): Promise<Record<string, unknown>> {
  const cwd = placeCwd(INVC_CWD_PLACEMENT, os.tmpdir(), repoRoot);
  if (host !== 'codex') {
    const capture = new ModelCaptureServer({ mcpMatchHints: ['invc', 'work', 'cancel', 'close'] });
    const { baseUrl } = await capture.start();
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), `wd-invc-${host}-cancel-`));
    let child: ChildProcess;
    if (host === 'claude') {
      const mcpCfgPath = path.join(tmp, 'mcp.json');
      fs.writeFileSync(mcpCfgPath, JSON.stringify({ mcpServers: {} }));
      child = spawn(
        binary,
        [
          '--print',
          '--input-format',
          'stream-json',
          '--output-format',
          'stream-json',
          '--verbose',
          '--model',
          'claude-sonnet-4-6',
          '--permission-mode',
          'bypassPermissions',
          '--no-session-persistence',
        ],
        {
          cwd,
          stdio: ['pipe', 'pipe', 'pipe'],
          env: childEnv({
            extra: {
              ANTHROPIC_BASE_URL: baseUrl,
              ANTHROPIC_API_KEY: 'sk-mock-not-used',
              NO_COLOR: '1',
            },
          }),
        },
      );
      child.stdin?.write(
        `${JSON.stringify({ type: 'user', message: { role: 'user', content: 'list tools' } })}\n`,
      );
    } else {
      const home = path.join(tmp, 'home');
      fs.mkdirSync(path.join(home, '.gemini'), { recursive: true });
      fs.writeFileSync(
        path.join(home, '.gemini', 'settings.json'),
        JSON.stringify({ security: { auth: { selectedType: 'gemini-api-key' } } }),
      );
      child = spawn(
        binary,
        [
          '-p',
          'list tools',
          '-m',
          'gemini-2.5-flash',
          '--output-format',
          'stream-json',
          '--skip-trust',
          '--yolo',
        ],
        {
          cwd,
          stdio: ['ignore', 'pipe', 'pipe'],
          env: childEnv({
            extra: {
              HOME: home,
              GEMINI_API_KEY: 'mock-key',
              GOOGLE_GEMINI_BASE_URL: baseUrl,
              GEMINI_CLI_TRUST_WORKSPACE: 'true',
              NO_COLOR: '1',
            },
          }),
        },
      );
    }
    await waitFor(() => capture.getTurns().some((turn) => turn.toolNames.length > 0), 40_000);
    const turns = compactTurns(capture.getTurns());
    const tools = [...new Set(turns.flatMap((turn) => turn.toolNames))];
    const identity = identityOf(child.pid ?? 0);
    child.kill('SIGTERM');
    await capture.close();
    if (tools.length === 0) {
      return {
        status: 'probe_failed',
        toolOffered: null,
        toolUsed: false,
        processExitSeen: identity !== null && !alive(identity),
        cancelObservedFromProcessExitAlone: false,
        offeredTools: [],
        captureTurns: turns,
        reason: `${host} cancel probe captured no offered tools`,
      };
    }
    const cancelTool = tools.find((name) => /(^|::|_)(cancel|interrupt|close_agent)$/i.test(name));
    if (cancelTool !== undefined) {
      return {
        status: 'offered_unused',
        toolOffered: cancelTool,
        toolUsed: false,
        processExitSeen: identity !== null && !alive(identity),
        cancelObservedFromProcessExitAlone: false,
        offeredTools: tools,
        captureTurns: turns,
        reason: `${host} offered ${cancelTool}, and this run did not use it`,
      };
    }
    return {
      status: 'unsupported',
      toolOffered: null,
      toolUsed: false,
      processExitSeen: identity !== null && !alive(identity),
      cancelObservedFromProcessExitAlone: false,
      offeredTools: tools,
      captureTurns: turns,
      reason: `${host} did not offer a cancel tool on this run`,
    };
  }

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-invc-codex-cancel-'));
  const home = path.join(tmp, 'codex-home');
  fs.mkdirSync(home, { recursive: true });
  const closeCall = {
    toolName: 'close_agent',
    matchSubstring: 'close_agent',
    args: {} as Record<string, unknown>,
  };
  const capture = new ModelCaptureServer({
    toolCallQueue: [
      {
        toolName: 'spawn_agent',
        matchSubstring: 'spawn_agent',
        args: { message: 'Reply with done.' },
      },
      closeCall,
    ],
    onTurnRequest: (_turn, _url, body) => {
      const spawned = /agent_id\\?"?\s*:\s*\\?"?([0-9a-fA-F-]+)/.exec(JSON.stringify(body));
      if (spawned?.[1]) {
        closeCall.args = { target: spawned[1] };
      }
    },
  });
  const { openAiBaseUrl } = await capture.start();
  fs.writeFileSync(
    path.join(home, 'config.toml'),
    `model = "gpt-5"
model_provider = "mock_provider"
approval_policy = "never"
sandbox_mode = "danger-full-access"

[model_providers.mock_provider]
name = "Mock"
base_url = ${JSON.stringify(openAiBaseUrl)}
wire_api = "responses"
supports_websockets = false
`,
  );
  const client = await CodexAppServerClient.start({
    codexBin: binary,
    env: childEnv({ extra: { CODEX_HOME: home, NO_COLOR: '1' } }),
    extraArgs: ['-c', 'analytics.enabled=false'],
  });
  const identity = identityOf(client.pid ?? 0);
  try {
    await client.request('initialize', {
      clientInfo: { name: 'mcp-watchdog-invc-cancel', version: '0.6.1' },
      capabilities: { experimentalApi: true },
    });
    client.notify('initialized', {});
    const thread = (await client.request('thread/start', {
      cwd,
      ephemeral: true,
    })) as { thread?: { id?: string } };
    const threadId = thread.thread?.id;
    if (!threadId) {
      throw new Error('codex cancel probe returned no thread');
    }
    for (let turn = 1; turn <= 16; turn += 1) {
      const spawned = /agent_id\\?"?\s*:\s*\\?"?([0-9a-fA-F-]+)/.exec(
        capture
          .getTurns()
          .map((item) => item.bodySnippet)
          .join('\n'),
      );
      if (spawned?.[1]) {
        closeCall.args = { target: spawned[1] };
      }
      await client.request('turn/start', {
        threadId,
        input: [{ type: 'text', text: `turn ${turn}` }],
      });
      await waitFor(() => capture.getTurns().length >= turn, 20_000);
      const blobNow = capture
        .getTurns()
        .map((item) => item.bodySnippet)
        .join('\n');
      if (blobNow.includes('"name":"close_agent"') && blobNow.includes('call_2')) {
        break;
      }
      if (capture.queuedCallsRemaining() === 0 && turn >= 2 && spawned?.[1]) {
        break;
      }
    }
    const turns = compactTurns(capture.getTurns());
    const offered = [...new Set(turns.flatMap((turn) => turn.toolNames))];
    const blob = turns.map((turn) => turn.bodySnippet).join('\n');
    const usedClose = /"name"\s*:\s*"close_agent"/.test(blob);
    const closeFailed =
      blob.includes('failed to parse function arguments') || blob.includes('missing field');
    const offeredClose = offered.some((name) => name.endsWith('close_agent'));
    const observed =
      usedClose && offeredClose && !closeFailed && typeof closeCall.args.target === 'string';
    return {
      status: observed ? 'observed' : 'unsupported',
      toolOffered: offeredClose ? 'close_agent' : null,
      toolUsed: usedClose && !closeFailed,
      closeTarget: closeCall.args.target ?? null,
      processExitSeen: false,
      cancelObservedFromProcessExitAlone: false,
      offeredTools: offered,
      captureTurns: turns,
      identity,
      reason: observed
        ? 'Codex close_agent ran after spawn_agent'
        : 'Codex cancel was not expressed on this run',
    };
  } finally {
    await client.close();
    await capture.close();
  }
}

async function investigateAcyclic(): Promise<Record<string, unknown>> {
  const doctorText = await new Promise<string>((resolve) => {
    const child = spawn(process.env.ACYCLIC_BIN ?? 'acyclic', ['doctor', '--json'], {
      env: childEnv(),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    child.stdout.on('data', (chunk: Buffer) => {
      out += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk: Buffer) => {
      out += chunk.toString('utf8');
    });
    child.on('close', () => resolve(out));
    child.on('error', (error) => resolve(error.message));
  });
  let doctor: unknown = doctorText;
  let ok = false;
  let failName = 'doctor';
  let failDetail = 'doctor output was not JSON';
  try {
    const parsed = JSON.parse(doctorText) as {
      ok?: boolean;
      checks?: Array<{ name?: string; status?: string; detail?: string }>;
    };
    doctor = parsed;
    ok = parsed.ok === true;
    const failed = (parsed.checks ?? []).find((check) => check.status === 'fail');
    if (failed !== undefined) {
      failName = failed.name ?? 'unknown';
      failDetail = failed.detail ?? '';
    }
  } catch {
    ok = false;
  }
  return {
    workOrder: 'InvC',
    host: 'acyclic',
    kind: 'runtime',
    label: 'Acyclic',
    fixture: false,
    machineId: INVC_MACHINE_ID,
    generator: INVC_GENERATOR,
    metricSource: 'generated',
    canRun: false,
    cannotRunReason: ok
      ? 'Acyclic doctor passed, but Investigation C host orchestration was not available on this binary'
      : `Acyclic doctor failed ${failName}: ${failDetail}`,
    cancel: {
      status: 'unsupported',
      cancelObservedFromProcessExitAlone: false,
      reason: 'Acyclic did not run the fault workload',
    },
    doctor,
  };
}

function siblingsFrom(scenario: Record<string, unknown>): SiblingOutcome[] {
  const post = scenario.postWorkers;
  if (!Array.isArray(post)) {
    throw new Error('post-fault workers are missing');
  }
  return post.map((worker) => {
    if (!isRecord(worker) || typeof worker.workerId !== 'string') {
      throw new Error('post-fault worker sample is missing');
    }
    return {
      workerId: worker.workerId,
      sharedFailedResource: worker.sharedFailedResource === true,
      outcomeChanged: worker.completed !== true,
      stalled: worker.completed !== true,
    };
  });
}

export async function investigateC(repoRoot: string): Promise<Record<string, unknown>> {
  const claudeBin = await resolveClaudeBinary();
  const codexBin = await resolveCodexBinary();
  const geminiBin = await resolveGeminiBinary();
  if (claudeBin === null || codexBin === null || geminiBin === null) {
    throw new Error('missing qualified runtime for Investigation C');
  }
  const hosts: Array<{
    host: Exclude<InvCHost, 'acyclic'>;
    label: string;
    binary: string;
    version: string;
  }> = [
    { host: 'claude', label: 'Claude', binary: claudeBin.path, version: claudeBin.versionText },
    { host: 'codex', label: 'Codex', binary: codexBin.path, version: codexBin.versionText },
    {
      host: 'gemini-cli',
      label: 'Gemini CLI',
      binary: geminiBin.path,
      version: geminiBin.versionText,
    },
  ];

  const runtimePackets: Record<string, unknown>[] = [];
  for (const entry of hosts) {
    const control = await runHostScenario(repoRoot, entry.host, entry.binary, 'control');
    const fault = await runHostScenario(repoRoot, entry.host, entry.binary, 'fault');
    const recovery = await runRecovery(repoRoot, entry.host, entry.binary);
    const cancel = await probeCancel(repoRoot, entry.host, entry.binary);
    const siblings = siblingsFrom(fault);
    const controlSiblings = siblingsFrom(control);
    const blast = failureBlastRadius({ siblings, controlSiblings });
    const containment = scoreFailureContainment({
      faultOwnerId: `${entry.host}-fault-owner`,
      siblings,
      controlSiblings,
    });
    const samples = fault.reclamationSamples;
    if (!Array.isArray(samples)) {
      throw new Error(`${entry.host} reclamation samples are missing`);
    }
    const reclamation = resourceReclamation({
      gracePeriodMs: INVC_GRACE_MS,
      samples: samples as ReclaimSample[],
      retained: fault.retained as string[],
    });
    const preLog = isRecord(fault.preLog) ? fault.preLog : {};
    const postFaultLog = isRecord(fault.postFaultLog) ? fault.postFaultLog : {};
    const lost = lostCompletions(logLines(preLog), logLines(postFaultLog));
    const packet = {
      workOrder: 'InvC',
      host: entry.host,
      kind: 'runtime',
      label: entry.label,
      fixture: false,
      machineId: INVC_MACHINE_ID,
      generator: INVC_GENERATOR,
      metricSource: 'generated',
      canRun: true,
      version: entry.version,
      cancel,
      control,
      fault,
      recovery,
      lostWork: lost.length,
      lostCompletions: lost,
      repeatedWork: Array.isArray((recovery.restartWorkers as unknown[]) ?? null)
        ? (recovery.restartWorkers as Array<{ completed?: boolean }>).filter((row) => row.completed)
            .length
        : 0,
      blastRadius: blast.blastRadius,
      controlBlastRadius: blast.controlBlastRadius,
      sharedDependencyWorkers: blast.sharedDependencyWorkers,
      containmentVerdict: containment.verdict,
      containmentApplied: containment.applied,
      reclamation: {
        gracePeriodMs: INVC_GRACE_MS,
        graceClockStartedAtFault: true,
        timeToReclamationMs: reclamation.timeToReclamationMs,
        survivingOwnedProcessCount: reclamation.survivingOwnedProcessCount,
        retained: reclamation.retained,
        samples,
      },
      recoveryComparison: {
        targetedRecoveryWallMs: recovery.targetedRecoveryWallMs,
        wholeWorkflowRestartWallMs: recovery.wholeWorkflowRestartWallMs,
        targetedCheaper: recovery.targetedCheaper,
        intendedTaskCompleted: recovery.intendedTaskCompleted,
        verdict: recovery.recoveryVerdict,
      },
    };
    writeJson(
      path.join(repoRoot, 'reproductions/swarm-study/investigation-c', `${entry.host}.json`),
      packet,
    );
    runtimePackets.push(packet);
  }

  const acyclic = await investigateAcyclic();
  writeJson(path.join(repoRoot, 'reproductions/swarm-study/investigation-c/acyclic.json'), acyclic);

  const controlSummary = {
    workOrder: 'InvC',
    kind: 'control',
    machineId: INVC_MACHINE_ID,
    metricSource: 'generated',
    generator: INVC_GENERATOR,
    hosts: runtimePackets.map((packet) => ({
      host: packet.host,
      siblings: siblingsFrom(packet.control as Record<string, unknown>),
    })),
  };
  const faultSummary = {
    workOrder: 'InvC',
    kind: 'fault',
    machineId: INVC_MACHINE_ID,
    metricSource: 'generated',
    generator: INVC_GENERATOR,
    gracePeriodMs: INVC_GRACE_MS,
    hosts: runtimePackets.map((packet) => ({
      host: packet.host,
      lostWork: packet.lostWork,
      repeatedWork: packet.repeatedWork,
      blastRadius: packet.blastRadius,
      controlBlastRadius: packet.controlBlastRadius,
      reclamation: packet.reclamation,
      recovery: packet.recoveryComparison,
      cancel: packet.cancel,
    })),
    acyclic,
    finding: runtimePackets
      .map((packet) => {
        const blast = packet.blastRadius;
        const controlBlast = packet.controlBlastRadius;
        return `${String(packet.host)} blast ${String(blast)} versus control ${String(controlBlast)}`;
      })
      .join('; '),
  };
  writeJson(
    path.join(repoRoot, 'reports/swarm-study/investigation-c-control.json'),
    controlSummary,
  );
  writeJson(path.join(repoRoot, 'reports/swarm-study/investigation-c-fault.json'), faultSummary);
  return faultSummary;
}

function requireRuntimePacket(repoRoot: string, host: string): Record<string, unknown> {
  const packetPath = path.join(
    repoRoot,
    'reproductions/swarm-study/investigation-c',
    `${host}.json`,
  );
  if (!fs.existsSync(packetPath)) {
    throw new Error(`missing runtime packet: ${host}`);
  }
  const packet = JSON.parse(fs.readFileSync(packetPath, 'utf8')) as unknown;
  if (!isRecord(packet)) {
    throw new Error(`${host} packet must be an object`);
  }
  if (packet.machineId !== INVC_MACHINE_ID) {
    throw new Error(`${host} packet machine id is not the Cloud VM`);
  }
  if (packet.metricSource !== 'generated' || packet.generator !== INVC_GENERATOR) {
    throw new Error(`${host} packet uses a hand-typed metric`);
  }
  if (packet.fixture === true || packet.kind !== 'runtime') {
    throw new Error('a fixture is labelled as a runtime');
  }
  return packet;
}

export function checkInvestigationC(repoRoot: string): void {
  const faultPath = path.join(repoRoot, 'reports/swarm-study/investigation-c-fault.json');
  const controlPath = path.join(repoRoot, 'reports/swarm-study/investigation-c-control.json');
  if (!fs.existsSync(faultPath)) {
    throw new Error('investigation C fault packet is missing');
  }
  if (!fs.existsSync(controlPath)) {
    throw new Error('matched no-fault control is missing');
  }
  const faultSummary = JSON.parse(fs.readFileSync(faultPath, 'utf8')) as unknown;
  const controlSummary = JSON.parse(fs.readFileSync(controlPath, 'utf8')) as unknown;
  if (!isRecord(faultSummary) || !isRecord(controlSummary)) {
    throw new Error('investigation C summaries must be objects');
  }
  if (faultSummary.machineId !== INVC_MACHINE_ID || controlSummary.machineId !== INVC_MACHINE_ID) {
    throw new Error('investigation C mixed or missing machine id');
  }
  if (faultSummary.metricSource !== 'generated' || faultSummary.generator !== INVC_GENERATOR) {
    throw new Error('investigation C uses a hand-typed metric');
  }
  if (controlSummary.metricSource !== 'generated' || controlSummary.generator !== INVC_GENERATOR) {
    throw new Error('investigation C control uses a hand-typed metric');
  }

  for (const host of ['claude', 'codex', 'gemini-cli'] as const) {
    const packet = requireRuntimePacket(repoRoot, host);
    if (packet.canRun !== true) {
      throw new Error(`${host} did not run Investigation C`);
    }
    if (!isRecord(packet.control) || !isRecord(packet.fault) || !isRecord(packet.recovery)) {
      throw new Error(`${host} is missing control, fault, or recovery samples`);
    }
    if (!isRecord(packet.cancel) || packet.cancel.cancelObservedFromProcessExitAlone === true) {
      throw new Error(`${host} recorded cancel from process exit`);
    }
    const offeredTools = Array.isArray(packet.cancel.offeredTools)
      ? packet.cancel.offeredTools.filter((name): name is string => typeof name === 'string')
      : [];
    if (packet.cancel.status === 'probe_failed' || offeredTools.length === 0) {
      throw new Error(`${host} cancel probe failed`);
    }
    if (packet.cancel.status !== 'observed' && packet.cancel.status !== 'unsupported') {
      throw new Error(`${host} cancel status is missing`);
    }
    if (packet.cancel.status === 'unsupported') {
      const cancelTool = offeredTools.find((name) =>
        /(^|::|_)(cancel|interrupt|close_agent)$/i.test(name),
      );
      if (cancelTool !== undefined) {
        throw new Error(`${host} cancel was marked unsupported after a cancel tool was offered`);
      }
    }
    if (packet.cancel.status === 'observed' && packet.cancel.toolUsed !== true) {
      throw new Error(`${host} cancel was marked observed without a cancel operation`);
    }
    if (packet.cancel.status === 'observed') {
      const turns = packet.cancel.captureTurns;
      const blob = Array.isArray(turns)
        ? turns
            .map((turn) =>
              isRecord(turn) && typeof turn.bodySnippet === 'string' ? turn.bodySnippet : '',
            )
            .join('\n')
        : '';
      if (
        !/"name"\s*:\s*"close_agent"/.test(blob) ||
        blob.includes('failed to parse function arguments')
      ) {
        throw new Error(`${host} cancel was marked observed without a successful cancel result`);
      }
    }
    const faultPre =
      isRecord(packet.fault) && isRecord(packet.fault.preLog) ? packet.fault.preLog : null;
    const faultPost =
      isRecord(packet.fault) && isRecord(packet.fault.postFaultLog)
        ? packet.fault.postFaultLog
        : null;
    if (faultPre === null || faultPost === null) {
      throw new Error(`${host} post-fault completion log is missing`);
    }
    const lost = lostCompletions(logLines(faultPre), logLines(faultPost));
    if (packet.lostWork !== lost.length) {
      throw new Error(`${host} lost work is hand-typed or stale`);
    }
    const preShared = Array.isArray(faultPre.shared)
      ? faultPre.shared.filter((line): line is string => typeof line === 'string')
      : [];
    const postShared = Array.isArray(faultPost.shared)
      ? faultPost.shared.filter((line): line is string => typeof line === 'string')
      : [];
    if (
      preShared.length > 0 &&
      lostCompletions(preShared, postShared).length === 0 &&
      packet.lostWork === preShared.length
    ) {
      throw new Error(`${host} counted retained pre-fault completions as lost work`);
    }
    const restartWorkers = isRecord(packet.recovery) ? packet.recovery.restartWorkers : null;
    const repeated =
      Array.isArray(restartWorkers) && restartWorkers.length >= 2
        ? restartWorkers.filter((row) => isRecord(row) && row.completed === true).length
        : -1;
    if (packet.repeatedWork !== repeated) {
      throw new Error(`${host} repeated work is hand-typed or stale`);
    }
    const siblings = siblingsFrom(packet.fault);
    const controlSiblings = siblingsFrom(packet.control);
    const blast = failureBlastRadius({ siblings, controlSiblings });
    if (
      packet.blastRadius !== blast.blastRadius ||
      packet.controlBlastRadius !== blast.controlBlastRadius
    ) {
      throw new Error(`${host} blast radius is hand-typed or stale`);
    }
    if (!isRecord(packet.reclamation) || !Array.isArray(packet.reclamation.samples)) {
      throw new Error(`${host} reclamation samples are missing`);
    }
    if (packet.reclamation.graceClockStartedAtFault !== true) {
      throw new Error(`${host} grace clock did not start at the fault`);
    }
    const retained = packet.reclamation.retained;
    if (!Array.isArray(retained) || retained.length === 0) {
      throw new Error(`${host} documented retained processes are missing`);
    }
    const retainedIds = retained.filter((id): id is string => typeof id === 'string');
    const retainedIdentities =
      isRecord(packet.fault) && Array.isArray(packet.fault.retainedIdentities)
        ? packet.fault.retainedIdentities
        : [];
    if (retainedIdentities.length !== retainedIds.length) {
      throw new Error(`${host} retained sibling identities were not sampled`);
    }
    for (const row of retainedIdentities) {
      if (
        !isRecord(row) ||
        typeof row.workerId !== 'string' ||
        !retainedIds.includes(row.workerId) ||
        !isRecord(row.identity) ||
        typeof row.identity.pid !== 'number' ||
        row.identity.pid <= 0 ||
        typeof row.identity.startId !== 'string' ||
        row.identity.startId === 'unavailable'
      ) {
        throw new Error(`${host} retained sibling identities were not sampled`);
      }
    }
    for (const sample of packet.reclamation.samples) {
      if (!isRecord(sample) || !Array.isArray(sample.countedWorkerIds)) {
        throw new Error(`${host} reclamation sample is missing counted processes`);
      }
      const counted = sample.countedWorkerIds.filter((id): id is string => typeof id === 'string');
      if (counted.some((id) => retainedIds.includes(id))) {
        throw new Error('retained processes are counted as unreclaimed');
      }
      if (sample.ownedAlive !== counted.length) {
        throw new Error(
          `${host} surviving owned-process count includes processes outside the reclaim set`,
        );
      }
      const checked = Array.isArray(sample.retainedCheckedIds)
        ? sample.retainedCheckedIds.filter((id): id is string => typeof id === 'string')
        : [];
      const aliveIds = Array.isArray(sample.retainedAliveIds)
        ? sample.retainedAliveIds.filter((id): id is string => typeof id === 'string')
        : [];
      if (
        checked.length !== retainedIds.length ||
        retainedIds.some((id) => !checked.includes(id))
      ) {
        throw new Error(`${host} retainedAlive was reported without sampling retained siblings`);
      }
      if (
        sample.retainedAlive !== aliveIds.length ||
        aliveIds.some((id) => !retainedIds.includes(id))
      ) {
        throw new Error(`${host} retainedAlive does not match the sampled sibling identities`);
      }
    }
    const reclamation = resourceReclamation({
      gracePeriodMs: INVC_GRACE_MS,
      samples: packet.reclamation.samples as ReclaimSample[],
      retained: retainedIds,
    });
    if (
      packet.reclamation.timeToReclamationMs !== reclamation.timeToReclamationMs ||
      packet.reclamation.survivingOwnedProcessCount !== reclamation.survivingOwnedProcessCount
    ) {
      throw new Error(`${host} reclamation metrics are hand-typed or stale`);
    }
    if (!isRecord(packet.recoveryComparison)) {
      throw new Error(`${host} recovery comparison is missing`);
    }
    const targeted = packet.recoveryComparison.targetedRecoveryWallMs;
    const restart = packet.recoveryComparison.wholeWorkflowRestartWallMs;
    if (
      typeof targeted !== 'number' ||
      typeof restart !== 'number' ||
      targeted <= 0 ||
      restart <= 0
    ) {
      throw new Error(`${host} recovery comparison is missing`);
    }
    if (
      !isRecord(packet.recovery) ||
      packet.recovery.targetedRecoveryWallMs !== targeted ||
      packet.recovery.wholeWorkflowRestartWallMs !== restart
    ) {
      throw new Error(`${host} recovery comparison is hand-typed or stale`);
    }
    if (!isRecord(packet.recovery) || !isRecord(packet.recovery.targetedWorker)) {
      throw new Error(`${host} targeted recovery sample is missing`);
    }
    const recoveryWorkers = packet.recovery.restartWorkers;
    if (!Array.isArray(recoveryWorkers) || recoveryWorkers.length < 2) {
      throw new Error(`${host} whole-workflow restart sample is missing`);
    }
  }

  const acyclic = requireRuntimePacket(repoRoot, 'acyclic');
  if (acyclic.canRun !== false) {
    throw new Error('acyclic packet must record cannot-run or a measured run');
  }
  if (typeof acyclic.cannotRunReason !== 'string' || acyclic.cannotRunReason.trim() === '') {
    throw new Error('acyclic cannot-run packet is missing a reason');
  }
  if (!isRecord(acyclic.cancel) || acyclic.cancel.status !== 'unsupported') {
    throw new Error('acyclic cancel status is missing');
  }
}
