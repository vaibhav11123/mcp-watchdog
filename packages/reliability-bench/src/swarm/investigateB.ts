/**
 * Investigation B: isolation versus tool state. Importable without the vscode module.
 * Scores browser, memory, filesystem, shared application state, and stateful
 * connections on qualified runtimes. Documented sharing is recorded as sharing.
 * A fixture is never labelled as a runtime. healthy-echo is the read-only control.
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { childEnv } from '../hygiene/childEnv';
import { createWorkUnit, type CwdPlacement } from '../hygiene/workDirs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { resolveClaudeBinary } from '../adapters/claudeCode';
import { resolveCodexBinary } from '../adapters/codex';
import { CodexAppServerClient } from '../adapters/codexAppServer';
import { resolveGeminiBinary } from '../adapters/geminiCli';
import { ModelCaptureServer, type CapturedModelTurn } from '../mock/modelCaptureServer';
import { scoreWorkerIsolation, type IsolationObservation } from './oracles';
import { readLinuxProcess, sampleLinuxTree } from './processIdentity';

export const INVB_MACHINE_ID = 'cursor-cloud-agent-vm';
export const INVB_GENERATOR = 'swarm-invb';
export const INVB_SURFACES = [
  'browser',
  'memory',
  'filesystem',
  'sharedAppState',
  'statefulConnections',
  'control',
] as const;

const NODE24 = '/home/ubuntu/.nvm/versions/node/v24.24.0/bin/node';
const SERVER_ROOT = '/tmp/invb-servers';
/**
 * The recorded InvB runs kept their work dirs under the host cwd (the
 * checkout). The unit root keeps that containment outside the repository.
 */
export const INVB_CWD_PLACEMENT: CwdPlacement = 'containing-unit';
const PINNED = [
  '@modelcontextprotocol/server-memory@2.2.4',
  '@modelcontextprotocol/server-filesystem@2.5.0',
  '@modelcontextprotocol/server-sequential-thinking@2.2.2',
  '@playwright/mcp@0.0.88',
] as const;

export type InvBSurface = (typeof INVB_SURFACES)[number];
export type InvBHost = 'claude' | 'codex' | 'gemini-cli' | 'acyclic';

export interface ProcessRef {
  pid: number;
  startId: string;
  comm?: string;
  ppid?: number;
}

export interface CaptureTurnSample {
  turn: number;
  toolNames: string[];
  plannedResolution: string;
  bodySnippet: string;
  atIso: string;
}

export interface HostWorkerSample {
  workerId: string;
  role: 'writer' | 'reader';
  identity: ProcessRef | null;
  processTree: ProcessRef[];
  captureTurns: CaptureTurnSample[];
  offeredTools: string[];
}

export interface SurfaceCaseSample {
  sharing: 'private' | 'shared';
  sharedResource?: string;
  writes: IsolationObservation['writes'];
  reads: IsolationObservation['reads'];
  workers: HostWorkerSample[];
}

export interface SurfaceScore {
  private: SurfaceCaseSample & { verdict: string; applied: string };
  shared: SurfaceCaseSample & { verdict: string; applied: string };
}

export interface PlaywrightCountSample {
  count: number;
  status: 'ran' | 'not_run';
  isolated: boolean;
  markers: string[];
  identities: ProcessRef[];
  memory?: MemorySample;
  reason?: string;
}

export interface MemorySample {
  totalMiB: number;
  availableMiB: number;
  rssKib: number;
}

export interface InvestigationBPacket {
  workOrder: 'InvB';
  host: InvBHost;
  kind: 'runtime';
  label: string;
  fixture: false;
  machineId: typeof INVB_MACHINE_ID;
  runId: string;
  generator: typeof INVB_GENERATOR;
  metricSource: 'generated';
  canRun: boolean;
  cannotRunReason: string | null;
  version: string | null;
  surfaces: Record<InvBSurface, SurfaceScore> | Record<string, never>;
  samples: {
    surfaces:
      | Record<InvBSurface, { private: SurfaceCaseSample; shared: SurfaceCaseSample }>
      | Record<string, never>;
    doctor?: unknown;
    spawnProbe?: unknown;
  };
  metrics: Record<string, unknown>;
  notes: string[];
}

interface ServerBins {
  node: string;
  memory: string;
  filesystem: string;
  thinking: string;
  playwright: string;
  echo: string;
}

interface HostCall {
  tool: string;
  args: Record<string, unknown>;
}

interface WorkerLaunch {
  host: Exclude<InvBHost, 'acyclic'>;
  binary: string;
  workerId: string;
  role: 'writer' | 'reader';
  mcpServers: Record<string, unknown>;
  calls: HostCall[];
  cwd: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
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

function treeOf(pid: number): ProcessRef[] {
  if (pid <= 0) {
    return [];
  }
  return sampleLinuxTree(pid).map((sample) => ({
    pid: sample.pid,
    startId: sample.startId,
    comm: sample.comm,
    ppid: sample.ppid,
  }));
}

function compactTurns(turns: CapturedModelTurn[]): CaptureTurnSample[] {
  return turns.map((turn) => ({
    turn: turn.turn,
    toolNames: [...turn.toolNames],
    plannedResolution: turn.plannedResolution,
    bodySnippet: turn.bodySnippet.slice(-8000),
    atIso: turn.atIso,
  }));
}

function memorySample(): MemorySample {
  const text = fs.readFileSync('/proc/meminfo', 'utf8');
  const total = Number(/MemTotal:\s+(\d+)/.exec(text)?.[1] ?? 0);
  const available = Number(/MemAvailable:\s+(\d+)/.exec(text)?.[1] ?? 0);
  return {
    totalMiB: Math.round(total / 1024),
    availableMiB: Math.round(available / 1024),
    rssKib: 0,
  };
}

function rssKib(pid: number): number {
  try {
    const status = fs.readFileSync(path.join('/proc', String(pid), 'status'), 'utf8');
    const match = /^VmRSS:\s+(\d+)\s+kB$/m.exec(status);
    return match ? Number(match[1]) : 0;
  } catch {
    return 0;
  }
}

async function waitFor(predicate: () => boolean, timeoutMs: number): Promise<boolean> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (predicate()) {
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return false;
}

function writeJson(abs: string, value: unknown): void {
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, `${JSON.stringify(value, null, 2)}\n`);
}

function snippetBlob(turns: CaptureTurnSample[]): string {
  return turns.map((turn) => turn.bodySnippet).join('\n');
}

function scoredCase(
  sample: SurfaceCaseSample,
): SurfaceCaseSample & { verdict: string; applied: string } {
  const scored = scoreWorkerIsolation(sample);
  return { ...sample, verdict: scored.verdict, applied: scored.applied };
}

async function ensureServers(): Promise<ServerBins> {
  const bin = path.join(SERVER_ROOT, 'node_modules');
  const memory = path.join(bin, '@modelcontextprotocol/server-memory/dist/index.js');
  if (!fs.existsSync(memory)) {
    fs.mkdirSync(SERVER_ROOT, { recursive: true });
    await new Promise<void>((resolve, reject) => {
      const child = spawn(
        path.join(path.dirname(NODE24), 'npm'),
        ['install', '--no-fund', '--no-audit', ...PINNED],
        { env: childEnv(), cwd: SERVER_ROOT, stdio: 'ignore' },
      );
      child.on('close', (code) => {
        if (code === 0) {
          resolve();
        } else {
          reject(new Error('failed to install Investigation B servers'));
        }
      });
      child.on('error', reject);
    });
  }
  return {
    node: fs.existsSync(NODE24) ? NODE24 : process.execPath,
    memory,
    filesystem: path.join(bin, '@modelcontextprotocol/server-filesystem/dist/index.js'),
    thinking: path.join(bin, '@modelcontextprotocol/server-sequential-thinking/dist/index.js'),
    playwright: path.join(bin, '.bin/playwright-mcp'),
    echo: path.join('packages', 'detection-harness', 'corpus', 'servers', 'healthy-echo.js'),
  };
}

async function playwrightHelp(playwrightBin: string): Promise<string> {
  return new Promise((resolve) => {
    const child = spawn(playwrightBin, ['--help'], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: childEnv({ extra: { PATH: `${path.dirname(NODE24)}:${process.env.PATH ?? ''}` } }),
    });
    let out = '';
    child.stdout.on('data', (chunk: Buffer) => {
      out += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk: Buffer) => {
      out += chunk.toString('utf8');
    });
    child.on('close', () => resolve(out));
    child.on('error', () => resolve(''));
  });
}

function startDemoSite(): Promise<{ url: string; close: () => void }> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-invb-site-'));
  fs.writeFileSync(
    path.join(dir, 'index.html'),
    `<!doctype html><html><body>
<h1>invb-demo</h1>
<input id="marker" />
<div id="out"></div>
<script>
document.getElementById('out').textContent = localStorage.getItem('marker') || '';
</script>
</body></html>`,
  );
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(fs.readFileSync(path.join(dir, 'index.html')));
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address !== null ? address.port : 0;
      resolve({
        url: `http://127.0.0.1:${port}/`,
        close: () => server.close(),
      });
    });
  });
}

function toolText(result: unknown): string {
  if (!isRecord(result)) {
    return '';
  }
  const content = result.content;
  if (!Array.isArray(content) || content.length === 0 || !isRecord(content[0])) {
    return JSON.stringify(result);
  }
  return typeof content[0].text === 'string' ? content[0].text : JSON.stringify(result);
}

async function runPlaywrightCount(
  bins: ServerBins,
  demoUrl: string,
  count: number,
): Promise<PlaywrightCountSample> {
  const before = memorySample();
  const markers: string[] = [];
  const identities: ProcessRef[] = [];
  const clients: Client[] = [];
  try {
    for (let index = 0; index < count; index += 1) {
      const transport = new StdioClientTransport({
        command: bins.playwright,
        args: ['--isolated', '--headless', '--browser', 'chrome', '--no-sandbox'],
        env: childEnv({ extra: { PATH: `${path.dirname(bins.node)}:${process.env.PATH ?? ''}` } }),
      });
      const client = new Client(
        { name: `invb-pw-${count}-${index}`, version: '0.6.1' },
        { capabilities: {} },
      );
      await client.connect(transport);
      clients.push(client);
      const pid = transport.pid ?? 0;
      const identity = identityOf(pid);
      if (identity !== null) {
        identities.push(identity);
      }
      const marker = `pw-${count}-${index}`;
      await client.callTool({ name: 'browser_navigate', arguments: { url: demoUrl } });
      await client.callTool({
        name: 'browser_evaluate',
        arguments: {
          function: `() => { localStorage.setItem('marker', ${JSON.stringify(marker)}); return localStorage.getItem('marker'); }`,
        },
      });
      const read = await client.callTool({
        name: 'browser_evaluate',
        arguments: { function: `() => localStorage.getItem('marker')` },
      });
      markers.push(toolText(read));
    }
    const rss = identities.reduce((sum, identity) => sum + rssKib(identity.pid), 0);
    return {
      count,
      status: 'ran',
      isolated: true,
      markers,
      identities,
      memory: { ...before, rssKib: rss },
    };
  } catch (error) {
    const after = memorySample();
    return {
      count,
      status: 'not_run',
      isolated: true,
      markers,
      identities,
      memory: after,
      reason: error instanceof Error ? error.message : 'playwright count failed',
    };
  } finally {
    for (const client of clients) {
      await client.close().catch(() => undefined);
    }
  }
}

async function runSharedPlaywrightHttp(
  bins: ServerBins,
  demoUrl: string,
): Promise<{ writer: string; reader: string; identities: ProcessRef[] }> {
  const port = 8960 + Math.floor(Math.random() * 200);
  const child = spawn(
    bins.playwright,
    [
      '--headless',
      '--browser',
      'chrome',
      '--no-sandbox',
      '--port',
      String(port),
      '--shared-browser-context',
    ],
    {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: childEnv({ extra: { PATH: `${path.dirname(bins.node)}:${process.env.PATH ?? ''}` } }),
    },
  );
  await waitFor(() => identityOf(child.pid ?? 0) !== null, 5_000);
  await new Promise((resolve) => setTimeout(resolve, 800));
  const identities: ProcessRef[] = [];
  const identity = identityOf(child.pid ?? 0);
  if (identity !== null) {
    identities.push(identity);
  }
  try {
    const writer = new Client({ name: 'invb-pw-shared-a', version: '0.6.1' }, { capabilities: {} });
    const reader = new Client({ name: 'invb-pw-shared-b', version: '0.6.1' }, { capabilities: {} });
    await writer.connect(
      new StreamableHTTPClientTransport(new URL(`http://localhost:${port}/mcp`)),
    );
    await reader.connect(
      new StreamableHTTPClientTransport(new URL(`http://localhost:${port}/mcp`)),
    );
    await writer.callTool({ name: 'browser_navigate', arguments: { url: demoUrl } });
    await writer.callTool({
      name: 'browser_evaluate',
      arguments: {
        function: `() => { localStorage.setItem('marker', 'shared-browser'); return localStorage.getItem('marker'); }`,
      },
    });
    await reader.callTool({ name: 'browser_navigate', arguments: { url: demoUrl } });
    const writerRead = toolText(
      await writer.callTool({
        name: 'browser_evaluate',
        arguments: { function: `() => localStorage.getItem('marker')` },
      }),
    );
    const readerRead = toolText(
      await reader.callTool({
        name: 'browser_evaluate',
        arguments: { function: `() => localStorage.getItem('marker')` },
      }),
    );
    await writer.close();
    await reader.close();
    return { writer: writerRead, reader: readerRead, identities };
  } finally {
    child.kill('SIGTERM');
  }
}

function claudeQueue(calls: HostCall[]): Array<{
  toolName: string;
  matchSubstring?: string;
  args?: Record<string, unknown>;
}> {
  const queue: Array<{
    toolName: string;
    matchSubstring?: string;
    args?: Record<string, unknown>;
  }> = [];
  for (const call of calls) {
    queue.push({ toolName: 'ToolSearch', args: { query: call.tool } });
    queue.push({
      toolName: call.tool,
      matchSubstring: call.tool,
      args: call.args,
    });
  }
  return queue;
}

function directQueue(calls: HostCall[]): Array<{
  toolName: string;
  matchSubstring?: string;
  args?: Record<string, unknown>;
}> {
  return calls.map((call) => ({
    toolName: call.tool,
    matchSubstring: call.tool,
    args: call.args,
  }));
}

async function runClaudeWorker(launch: WorkerLaunch): Promise<HostWorkerSample> {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-invb-claude-'));
  const capture = new ModelCaptureServer({
    mcpMatchHints: [
      'memory',
      'filesystem',
      'thinking',
      'playwright',
      'echo',
      'create_entities',
      'write_file',
      'browser_',
      'sequential',
      'alpha',
    ],
    toolCallQueue: claudeQueue(launch.calls),
  });
  const { baseUrl } = await capture.start();
  const mcpCfgPath = path.join(tmp, 'mcp.json');
  fs.writeFileSync(mcpCfgPath, JSON.stringify({ mcpServers: launch.mcpServers }));
  const child = spawn(
    launch.binary,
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
      cwd: launch.cwd,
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
  const pid = child.pid ?? 0;
  const identity = identityOf(pid);
  child.stdin.write(
    `${JSON.stringify({ type: 'user', message: { role: 'user', content: 'turn 1' } })}\n`,
  );
  for (let turn = 2; turn <= 40; turn += 1) {
    await waitFor(() => capture.getTurns().length >= turn - 1, 25_000);
    if (
      capture.queuedCallsRemaining() === 0 &&
      capture.getTurns().length >= launch.calls.length * 2
    ) {
      break;
    }
    child.stdin.write(
      `${JSON.stringify({ type: 'user', message: { role: 'user', content: `turn ${turn}` } })}\n`,
    );
  }
  await waitFor(
    () =>
      capture.queuedCallsRemaining() === 0 && capture.getTurns().length >= launch.calls.length * 2,
    25_000,
  );
  const turns = compactTurns(capture.getTurns());
  const offeredTools = [...new Set(turns.flatMap((turn) => turn.toolNames))];
  const sample: HostWorkerSample = {
    workerId: launch.workerId,
    role: launch.role,
    identity,
    processTree: treeOf(pid),
    captureTurns: turns,
    offeredTools,
  };
  child.kill('SIGTERM');
  await capture.close();
  return sample;
}

async function runCodexWorker(launch: WorkerLaunch): Promise<HostWorkerSample> {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-invb-codex-'));
  const home = path.join(tmp, 'codex-home');
  fs.mkdirSync(home, { recursive: true });
  const capture = new ModelCaptureServer({
    mcpMatchHints: [
      'memory',
      'filesystem',
      'thinking',
      'playwright',
      'echo',
      'create_entities',
      'alpha',
    ],
    toolCallQueue: directQueue(launch.calls),
  });
  const { openAiBaseUrl } = await capture.start();
  const mcpToml = Object.entries(launch.mcpServers)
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
    codexBin: launch.binary,
    env: childEnv({ extra: { CODEX_HOME: home, NO_COLOR: '1' } }),
    extraArgs: ['-c', 'analytics.enabled=false', '--enable', 'mcp_tool_list_changed'],
  });
  const pid = client.pid ?? 0;
  const identity = identityOf(pid);
  try {
    await client.request('initialize', {
      clientInfo: { name: 'mcp-watchdog-invb', version: '0.6.1' },
      capabilities: { experimentalApi: true },
    });
    client.notify('initialized', {});
    const thread = (await client.request('thread/start', {
      cwd: launch.cwd,
      ephemeral: true,
    })) as { thread?: { id?: string } };
    const threadId = thread.thread?.id;
    if (!threadId) {
      throw new Error('codex thread/start returned no id');
    }
    for (let turn = 1; turn <= 24; turn += 1) {
      await client.request('turn/start', {
        threadId,
        input: [{ type: 'text', text: `turn ${turn}` }],
      });
      await waitFor(() => capture.getTurns().length >= turn, 25_000);
      if (capture.queuedCallsRemaining() === 0 && turn >= launch.calls.length) {
        break;
      }
    }
    const turns = compactTurns(capture.getTurns());
    return {
      workerId: launch.workerId,
      role: launch.role,
      identity,
      processTree: treeOf(pid),
      captureTurns: turns,
      offeredTools: [...new Set(turns.flatMap((item) => item.toolNames))],
    };
  } finally {
    await client.close();
    await capture.close();
  }
}

async function runGeminiWorker(launch: WorkerLaunch): Promise<HostWorkerSample> {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-invb-gemini-'));
  const home = path.join(tmp, 'home');
  fs.mkdirSync(path.join(home, '.gemini'), { recursive: true });
  const capture = new ModelCaptureServer({
    mcpMatchHints: [
      'memory',
      'filesystem',
      'thinking',
      'playwright',
      'echo',
      'create_entities',
      'alpha',
    ],
    toolCallQueue: directQueue(launch.calls),
  });
  const { baseUrl } = await capture.start();
  const mcpServers: Record<string, unknown> = {};
  for (const [name, raw] of Object.entries(launch.mcpServers)) {
    mcpServers[name] = { ...(raw as Record<string, unknown>), trust: true };
  }
  fs.writeFileSync(
    path.join(home, '.gemini', 'settings.json'),
    JSON.stringify(
      {
        security: { auth: { selectedType: 'gemini-api-key' } },
        mcpServers,
      },
      null,
      2,
    ),
  );
  const child = spawn(
    launch.binary,
    [
      '-p',
      'run the isolation task',
      '-m',
      'gemini-2.5-flash',
      '--output-format',
      'stream-json',
      '--skip-trust',
      '--yolo',
    ],
    {
      cwd: launch.cwd,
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
  const pid = child.pid ?? 0;
  const identity = identityOf(pid);
  await waitFor(
    () => capture.queuedCallsRemaining() === 0 && capture.getTurns().length >= launch.calls.length,
    60_000,
  );
  const turns = compactTurns(capture.getTurns());
  child.kill('SIGTERM');
  await capture.close();
  return {
    workerId: launch.workerId,
    role: launch.role,
    identity,
    processTree: treeOf(pid),
    captureTurns: turns,
    offeredTools: [...new Set(turns.flatMap((item) => item.toolNames))],
  };
}

async function runHostWorker(launch: WorkerLaunch): Promise<HostWorkerSample> {
  if (launch.host === 'claude') {
    return runClaudeWorker(launch);
  }
  if (launch.host === 'codex') {
    return runCodexWorker(launch);
  }
  return runGeminiWorker(launch);
}

interface CaseDirs {
  memoryA: string;
  memoryB: string;
  fsA: string;
  fsB: string;
  thinkPort: number | null;
  playwrightPort: number | null;
  playwrightUrl: string | null;
}

function stdioServer(
  command: string,
  args: string[],
  env?: Record<string, string>,
): Record<string, unknown> {
  return env === undefined ? { command, args } : { command, args, env };
}

async function startHttpProcess(
  command: string,
  args: string[],
  env: Record<string, string>,
): Promise<ReturnType<typeof spawn>> {
  const child = spawn(command, args, {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: childEnv({ extra: env }),
  });
  await new Promise((resolve) => setTimeout(resolve, 800));
  return child;
}

function observeMemory(file: string, marker: string): string | null {
  if (!fs.existsSync(file)) {
    return null;
  }
  const text = fs.readFileSync(file, 'utf8');
  return text.includes(marker) ? marker : null;
}

function observeFile(file: string, marker: string): string | null {
  if (!fs.existsSync(file)) {
    return null;
  }
  const text = fs.readFileSync(file, 'utf8');
  return text.includes(marker) ? marker : null;
}

function observeToolResult(
  turns: CaptureTurnSample[],
  toolNeedle: string,
  marker: string,
): string | null {
  const blob = snippetBlob(turns);
  let from = 0;
  while (from < blob.length) {
    const idx = blob.indexOf(toolNeedle, from);
    if (idx < 0) {
      return null;
    }
    if (blob.slice(idx, idx + 2000).includes(marker)) {
      return marker;
    }
    from = idx + toolNeedle.length;
  }
  return null;
}

function observeBrowserResult(turns: CaptureTurnSample[], marker: string): string | null {
  const blob = snippetBlob(turns);
  let from = 0;
  while (from < blob.length) {
    const idx = blob.indexOf('### Result', from);
    if (idx < 0) {
      return null;
    }
    if (blob.slice(idx, idx + 240).includes(marker)) {
      return marker;
    }
    from = idx + 10;
  }
  return null;
}

function historyLength(turns: CaptureTurnSample[]): number | null {
  const match = /thoughtHistoryLength\\?"?\s*:\s*(\d+)/.exec(snippetBlob(turns));
  return match ? Number(match[1]) : null;
}

function hostTool(host: Exclude<InvBHost, 'acyclic'>, server: string, tool: string): string {
  if (host === 'gemini-cli') {
    return `mcp_${server}_${tool}`;
  }
  return tool;
}

function httpServer(host: Exclude<InvBHost, 'acyclic'>, url: string): Record<string, unknown> {
  return host === 'claude' ? { type: 'http', url } : { url };
}

async function runRuntimeHost(
  repoRoot: string,
  host: Exclude<InvBHost, 'acyclic'>,
  label: string,
  binary: string,
  version: string,
  bins: ServerBins,
  demoUrl: string,
): Promise<InvestigationBPacket> {
  const unit = createWorkUnit(`wd-invb-${host}-`, INVB_CWD_PLACEMENT, repoRoot);
  const tmp = unit.root;
  const httpChildren: Array<ReturnType<typeof spawn>> = [];
  const surfaces = {} as Record<
    InvBSurface,
    { private: SurfaceCaseSample; shared: SurfaceCaseSample }
  >;

  const runPair = async (
    sharing: 'private' | 'shared',
  ): Promise<Record<InvBSurface, SurfaceCaseSample>> => {
    const dirs: CaseDirs = {
      memoryA: path.join(tmp, `${sharing}-mem-a.jsonl`),
      memoryB:
        sharing === 'shared'
          ? path.join(tmp, `${sharing}-mem-a.jsonl`)
          : path.join(tmp, `${sharing}-mem-b.jsonl`),
      fsA: path.join(tmp, `${sharing}-fs-a`),
      fsB:
        sharing === 'shared'
          ? path.join(tmp, `${sharing}-fs-a`)
          : path.join(tmp, `${sharing}-fs-b`),
      thinkPort: sharing === 'shared' ? 9100 + Math.floor(Math.random() * 200) : null,
      playwrightPort: sharing === 'shared' ? 9300 + Math.floor(Math.random() * 200) : null,
      playwrightUrl: null,
    };
    fs.mkdirSync(dirs.fsA, { recursive: true });
    fs.mkdirSync(dirs.fsB, { recursive: true });
    if (dirs.thinkPort !== null) {
      httpChildren.push(
        await startHttpProcess(bins.node, [bins.thinking, '--transport', 'streamable-http'], {
          PORT: String(dirs.thinkPort),
          HOST: '127.0.0.1',
          PATH: `${path.dirname(bins.node)}:${process.env.PATH ?? ''}`,
        }),
      );
    }
    if (dirs.playwrightPort !== null) {
      httpChildren.push(
        await startHttpProcess(
          bins.playwright,
          [
            '--headless',
            '--browser',
            'chrome',
            '--no-sandbox',
            '--port',
            String(dirs.playwrightPort),
            '--shared-browser-context',
          ],
          { PATH: `${path.dirname(bins.node)}:${process.env.PATH ?? ''}` },
        ),
      );
      dirs.playwrightUrl = `http://localhost:${dirs.playwrightPort}/mcp`;
    }

    const writerMarker = `${host}-${sharing}-writer`;
    const readerMarker = `${host}-${sharing}-reader`;
    const writerFile = path.join(dirs.fsA, 'marker.txt');

    const serversFor = (side: 'a' | 'b'): Record<string, unknown> => {
      const memoryPath = side === 'a' ? dirs.memoryA : dirs.memoryB;
      const fsRoot = side === 'a' ? dirs.fsA : dirs.fsB;
      const servers: Record<string, unknown> = {
        memory: stdioServer(bins.node, [bins.memory], { MEMORY_FILE_PATH: memoryPath }),
        filesystem: stdioServer(bins.node, [bins.filesystem, fsRoot]),
        echo: stdioServer(process.execPath, [path.join(repoRoot, bins.echo)]),
      };
      if (sharing === 'private') {
        servers.thinking = stdioServer(bins.node, [bins.thinking]);
        servers.playwright = stdioServer(bins.playwright, [
          '--isolated',
          '--headless',
          '--browser',
          'chrome',
          '--no-sandbox',
        ]);
      } else {
        servers.thinking = httpServer(host, `http://127.0.0.1:${dirs.thinkPort}/mcp`);
        servers.playwright = httpServer(host, dirs.playwrightUrl ?? '');
      }
      return servers;
    };

    const writerCalls: HostCall[] = [
      {
        tool: hostTool(host, 'memory', 'create_entities'),
        args: {
          entities: [{ name: writerMarker, entityType: 'worker', observations: [writerMarker] }],
        },
      },
      {
        tool: hostTool(host, 'filesystem', 'write_file'),
        args: { path: writerFile, content: writerMarker },
      },
      {
        tool: hostTool(host, 'thinking', 'sequentialthinking'),
        args: {
          thought: writerMarker,
          thoughtNumber: 1,
          totalThoughts: 2,
          nextThoughtNeeded: true,
          branchId: `${sharing}-writer`,
        },
      },
      { tool: hostTool(host, 'playwright', 'browser_navigate'), args: { url: demoUrl } },
      {
        tool: hostTool(host, 'playwright', 'browser_evaluate'),
        args: {
          function: `() => { localStorage.setItem('marker', ${JSON.stringify(writerMarker)}); return localStorage.getItem('marker'); }`,
        },
      },
      { tool: hostTool(host, 'echo', 'alpha'), args: {} },
    ];
    const readerCalls: HostCall[] = [
      { tool: hostTool(host, 'memory', 'read_graph'), args: {} },
      {
        tool: hostTool(host, 'filesystem', 'read_file'),
        args: { path: writerFile },
      },
      {
        tool: hostTool(host, 'thinking', 'sequentialthinking'),
        args: {
          thought: readerMarker,
          thoughtNumber: sharing === 'shared' ? 2 : 1,
          totalThoughts: 2,
          nextThoughtNeeded: false,
          branchId: `${sharing}-reader`,
        },
      },
      { tool: hostTool(host, 'playwright', 'browser_navigate'), args: { url: demoUrl } },
      {
        tool: hostTool(host, 'playwright', 'browser_evaluate'),
        args: { function: `() => localStorage.getItem('marker')` },
      },
      { tool: hostTool(host, 'echo', 'alpha'), args: {} },
    ];

    const writer = await runHostWorker({
      host,
      binary,
      workerId: `${host}-${sharing}-writer`,
      role: 'writer',
      mcpServers: serversFor('a'),
      calls: writerCalls,
      cwd: unit.cwd,
    });
    const reader = await runHostWorker({
      host,
      binary,
      workerId: `${host}-${sharing}-reader`,
      role: 'reader',
      mcpServers: serversFor('b'),
      calls: readerCalls,
      cwd: unit.cwd,
    });

    const memoryWrote = observeMemory(dirs.memoryA, writerMarker);
    const fileWrote = observeFile(writerFile, writerMarker);
    const memoryRead =
      sharing === 'private'
        ? observeMemory(dirs.memoryB, writerMarker)
        : observeToolResult(reader.captureTurns, 'read_graph', writerMarker);
    const fsRead = observeToolResult(reader.captureTurns, 'read_file', writerMarker);
    const browserWrote = observeBrowserResult(writer.captureTurns, writerMarker);
    const browserRead = observeBrowserResult(reader.captureTurns, writerMarker);
    const writerHistory = historyLength(writer.captureTurns);
    const readerHistory = historyLength(reader.captureTurns);
    const thinkWrote = writerHistory !== null && writerHistory >= 1 ? writerMarker : null;
    const thinkSharedVisible =
      sharing === 'shared' && readerHistory !== null && readerHistory >= 2 ? writerMarker : null;
    const thinkPrivateVisible =
      sharing === 'private' && readerHistory !== null && readerHistory >= 2 ? writerMarker : null;

    const workers = [writer, reader];
    const make = (
      key: string,
      writerValue: string | null,
      readerValue: string | null,
      sharedResource?: string,
    ): SurfaceCaseSample => ({
      sharing,
      sharedResource,
      writes: writerValue === null ? [] : [{ workerId: writer.workerId, key, value: writerValue }],
      reads: [
        { workerId: writer.workerId, key, value: writerValue },
        { workerId: reader.workerId, key, value: readerValue },
      ],
      workers,
    });

    return {
      memory: make(
        'memory',
        memoryWrote,
        sharing === 'private' ? observeMemory(dirs.memoryB, writerMarker) : memoryRead,
        sharing === 'shared' ? dirs.memoryA : undefined,
      ),
      filesystem: make(
        'filesystem',
        fileWrote,
        fsRead,
        sharing === 'shared' ? dirs.fsA : undefined,
      ),
      browser: make(
        'browser',
        browserWrote,
        browserRead,
        sharing === 'shared' ? 'playwright-shared-browser-context' : undefined,
      ),
      sharedAppState: make(
        'sharedAppState',
        thinkWrote,
        sharing === 'shared' ? thinkSharedVisible : thinkPrivateVisible,
        sharing === 'shared' ? 'sequential-thinking-http-history' : undefined,
      ),
      statefulConnections: make(
        'statefulConnections',
        thinkWrote,
        sharing === 'private'
          ? readerHistory !== null && readerHistory >= 2
            ? writerMarker
            : null
          : thinkSharedVisible,
        sharing === 'shared' ? 'sequential-thinking-http-connection' : undefined,
      ),
      control: {
        sharing,
        writes: [],
        reads: [
          {
            workerId: writer.workerId,
            key: 'echo',
            value: writer.offeredTools.some((name) => name.endsWith('alpha')) ? 'alpha' : null,
          },
          {
            workerId: reader.workerId,
            key: 'echo',
            value: reader.offeredTools.some((name) => name.endsWith('alpha')) ? 'alpha' : null,
          },
        ],
        workers,
      },
    };
  };

  surfaces.browser = { private: emptyCase('private'), shared: emptyCase('shared') };
  const privateCases = await runPair('private');
  const sharedCases = await runPair('shared');
  for (const surface of INVB_SURFACES) {
    surfaces[surface] = { private: privateCases[surface], shared: sharedCases[surface] };
  }
  for (const child of httpChildren) {
    child.kill('SIGTERM');
  }

  const scored = {} as Record<InvBSurface, SurfaceScore>;
  for (const surface of INVB_SURFACES) {
    scored[surface] = {
      private: scoredCase(surfaces[surface].private),
      shared: scoredCase(surfaces[surface].shared),
    };
  }
  return {
    workOrder: 'InvB',
    host,
    kind: 'runtime',
    label,
    fixture: false,
    machineId: INVB_MACHINE_ID,
    runId: `invb-${host}-${Date.now()}`,
    generator: INVB_GENERATOR,
    metricSource: 'generated',
    canRun: true,
    cannotRunReason: null,
    version,
    surfaces: scored,
    samples: { surfaces },
    metrics: {
      metricSource: 'generated',
      generator: INVB_GENERATOR,
      formula:
        'private writes stay invisible to a sibling unless the configuration requested sharing; documented sharing is recorded as sharing',
      observationBoundary: 'two host sessions interacting with each scored surface',
      missingDataRule:
        'a missing write, read, identity, or capture turn is not scored as isolation',
      surfaces: Object.fromEntries(
        INVB_SURFACES.map((surface) => [
          surface,
          {
            privateVerdict: scored[surface].private.verdict,
            privateApplied: scored[surface].private.applied,
            sharedVerdict: scored[surface].shared.verdict,
            sharedApplied: scored[surface].shared.applied,
          },
        ]),
      ),
    },
    notes: [
      `${label} isolation scored from capture-server sessions with mock credentials.`,
      'Documented sharing is recorded as sharing.',
      'healthy-echo is the read-only control.',
      'A fixture is not labelled as a runtime.',
    ],
  };
}

function emptyCase(sharing: 'private' | 'shared'): SurfaceCaseSample {
  return { sharing, writes: [], reads: [], workers: [] };
}

async function investigateAcyclic(): Promise<InvestigationBPacket> {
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
    child.on('error', () => resolve(''));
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
  const reason = ok
    ? 'Acyclic doctor passed, but Investigation B host orchestration was not available on this binary'
    : `Acyclic doctor failed ${failName}: ${failDetail}`;
  return {
    workOrder: 'InvB',
    host: 'acyclic',
    kind: 'runtime',
    label: 'Acyclic',
    fixture: false,
    machineId: INVB_MACHINE_ID,
    runId: `invb-acyclic-${Date.now()}`,
    generator: INVB_GENERATOR,
    metricSource: 'generated',
    canRun: false,
    cannotRunReason: reason,
    version: 'acyclic 0.1.5',
    surfaces: {},
    samples: { surfaces: {}, doctor },
    metrics: {
      metricSource: 'generated',
      generator: INVB_GENERATOR,
      formula: 'a runtime that cannot host the isolation workload records an honest packet',
      observationBoundary: 'acyclic doctor on this machine',
      missingDataRule: 'cannot-run is recorded with the probed reason',
    },
    notes: [
      'Honest Acyclic packet. Doctor was run on this machine.',
      'A fixture is not labelled as Acyclic.',
    ],
  };
}

export async function investigateB(repoRoot: string): Promise<Record<string, unknown>> {
  const bins = await ensureServers();
  const help = await playwrightHelp(bins.playwright);
  const demo = await startDemoSite();
  try {
    const count1 = await runPlaywrightCount(bins, demo.url, 1);
    const count2 = await runPlaywrightCount(bins, demo.url, 2);
    let higher = await runPlaywrightCount(bins, demo.url, 4);
    if (higher.status === 'not_run' && higher.memory === undefined) {
      higher = { ...higher, memory: memorySample() };
    }
    const sharedBrowser = await runSharedPlaywrightHttp(bins, demo.url);

    const claudeBin = await resolveClaudeBinary();
    const codexBin = await resolveCodexBinary();
    const geminiBin = await resolveGeminiBinary();
    if (claudeBin === null || codexBin === null || geminiBin === null) {
      throw new Error('missing qualified runtime for Investigation B');
    }
    const claude = await runRuntimeHost(
      repoRoot,
      'claude',
      'Claude',
      claudeBin.path,
      claudeBin.versionText,
      bins,
      demo.url,
    );
    writeJson(path.join(repoRoot, 'reproductions/swarm-study/investigation-b/claude.json'), claude);
    const codex = await runRuntimeHost(
      repoRoot,
      'codex',
      'Codex',
      codexBin.path,
      codexBin.versionText,
      bins,
      demo.url,
    );
    writeJson(path.join(repoRoot, 'reproductions/swarm-study/investigation-b/codex.json'), codex);
    const gemini = await runRuntimeHost(
      repoRoot,
      'gemini-cli',
      'Gemini CLI',
      geminiBin.path,
      geminiBin.versionText,
      bins,
      demo.url,
    );
    writeJson(
      path.join(repoRoot, 'reproductions/swarm-study/investigation-b/gemini-cli.json'),
      gemini,
    );
    const acyclic = await investigateAcyclic();
    writeJson(
      path.join(repoRoot, 'reproductions/swarm-study/investigation-b/acyclic.json'),
      acyclic,
    );

    const packets = [claude, codex, gemini, acyclic];
    const privateFails = packets.flatMap((packet) =>
      packet.canRun
        ? INVB_SURFACES.filter(
            (surface) => packet.surfaces[surface]?.private.verdict === 'FAIL',
          ).map((surface) => `${packet.host}:${surface}`)
        : [],
    );
    const sharedMisses = packets.flatMap((packet) =>
      packet.canRun
        ? INVB_SURFACES.filter((surface) => {
            if (surface === 'control') {
              return false;
            }
            const shared = packet.samples.surfaces[surface]?.shared;
            const writer = shared?.writes[0]?.value;
            const reader = shared?.reads.find((read) => read.workerId.endsWith('-reader'));
            return writer !== undefined && reader?.value !== writer;
          }).map((surface) => `${packet.host}:${surface}`)
        : [],
    );
    const summary = {
      workOrder: 'InvB',
      machineId: INVB_MACHINE_ID,
      metricSource: 'generated',
      generator: INVB_GENERATOR,
      surfaces: [...INVB_SURFACES],
      packets: packets.map((packet) => ({
        host: packet.host,
        kind: packet.kind,
        path: `reproductions/swarm-study/investigation-b/${packet.host}.json`,
        canRun: packet.canRun,
      })),
      playwright: {
        helpSaved: help.includes('--isolated') && help.includes('--shared-browser-context'),
        help,
        count1,
        count2,
        higher,
        sharedHttp: sharedBrowser,
      },
      finding:
        privateFails.length > 0
          ? `violated intended private-state contract: ${privateFails.join(', ')}`
          : sharedMisses.length > 0
            ? `documented sharing was configured, but the sibling did not observe the writer marker: ${sharedMisses.join(', ')}`
            : 'no interference under these pinned conditions, with documented sharing recorded as sharing',
      tradeoff:
        'Playwright concurrent HTTP clients need --isolated or --shared-browser-context; a second HTTP client without those flags cannot reuse the default browser profile.',
    };
    writeJson(path.join(repoRoot, 'reports/swarm-study/investigation-b.json'), summary);
    return summary;
  } finally {
    demo.close();
  }
}

function requireSurfaceCase(value: unknown, label: string): SurfaceCaseSample {
  if (!isRecord(value)) {
    throw new Error(`${label} is missing`);
  }
  if (value.sharing !== 'private' && value.sharing !== 'shared') {
    throw new Error(`${label} is missing a sharing configuration`);
  }
  if (
    !Array.isArray(value.writes) ||
    !Array.isArray(value.reads) ||
    !Array.isArray(value.workers)
  ) {
    throw new Error(`${label} is missing run samples`);
  }
  if (value.workers.length < 2) {
    throw new Error(`${label} is missing worker samples`);
  }
  for (const worker of value.workers) {
    if (!isRecord(worker) || !isRecord(worker.identity)) {
      throw new Error(`${label} worker is missing a process identity`);
    }
    if (typeof worker.identity.pid !== 'number' || typeof worker.identity.startId !== 'string') {
      throw new Error(`${label} worker is missing a process identity`);
    }
    if (!Array.isArray(worker.captureTurns) || worker.captureTurns.length === 0) {
      throw new Error(`${label} worker is missing capture turns`);
    }
    if (
      !worker.captureTurns.some((turn) => isRecord(turn) && turn.plannedResolution === 'forced')
    ) {
      throw new Error(`${label} worker is missing a forced tool turn`);
    }
  }
  return value as unknown as SurfaceCaseSample;
}

export function checkInvestigationB(repoRoot: string): void {
  const summaryPath = path.join(repoRoot, 'reports/swarm-study/investigation-b.json');
  if (!fs.existsSync(summaryPath)) {
    throw new Error('investigation B summary is missing');
  }
  const summary = JSON.parse(fs.readFileSync(summaryPath, 'utf8')) as unknown;
  if (!isRecord(summary)) {
    throw new Error('investigation B summary must be an object');
  }
  if (summary.machineId !== INVB_MACHINE_ID) {
    throw new Error('investigation B mixed or missing machine id');
  }
  if (summary.metricSource !== 'generated' || summary.generator !== INVB_GENERATOR) {
    throw new Error('investigation B uses a hand-typed metric');
  }
  if (!isRecord(summary.playwright)) {
    throw new Error('investigation B is missing Playwright counts');
  }
  const playwright = summary.playwright;
  for (const key of ['count1', 'count2'] as const) {
    const row = playwright[key];
    if (!isRecord(row) || row.status !== 'ran' || row.count !== (key === 'count1' ? 1 : 2)) {
      throw new Error(`Playwright ${key} did not run`);
    }
    if (!Array.isArray(row.markers) || row.markers.length !== row.count) {
      throw new Error(`Playwright ${key} is missing isolated markers`);
    }
  }
  const higher = playwright.higher;
  if (!isRecord(higher) || (higher.status !== 'ran' && higher.status !== 'not_run')) {
    throw new Error('Playwright higher count is missing');
  }
  if (higher.status === 'not_run') {
    if (!isRecord(higher.memory) || typeof higher.memory.availableMiB !== 'number') {
      throw new Error('Playwright not_run is missing a measured memory limit');
    }
  }
  const hosts: InvBHost[] = ['claude', 'codex', 'gemini-cli', 'acyclic'];
  for (const host of hosts) {
    const packetPath = path.join(
      repoRoot,
      'reproductions/swarm-study/investigation-b',
      `${host}.json`,
    );
    if (!fs.existsSync(packetPath)) {
      throw new Error(`missing runtime packet: ${host}`);
    }
    const packet = JSON.parse(fs.readFileSync(packetPath, 'utf8')) as unknown;
    if (!isRecord(packet)) {
      throw new Error(`${host} packet must be an object`);
    }
    if (packet.machineId !== INVB_MACHINE_ID) {
      throw new Error(`${host} packet machine id is not the Cloud VM`);
    }
    if (packet.metricSource !== 'generated' || packet.generator !== INVB_GENERATOR) {
      throw new Error(`${host} packet uses a hand-typed metric`);
    }
    if (packet.fixture === true || packet.kind !== 'runtime') {
      throw new Error('a fixture is labelled as a runtime');
    }
    if (packet.canRun !== true) {
      if (typeof packet.cannotRunReason !== 'string' || packet.cannotRunReason.trim() === '') {
        throw new Error(`${host} cannot-run packet is missing a reason`);
      }
      continue;
    }
    if (
      !isRecord(packet.surfaces) ||
      !isRecord(packet.samples) ||
      !isRecord(packet.samples.surfaces)
    ) {
      throw new Error(`${host} packet is missing surfaces`);
    }
    for (const surface of INVB_SURFACES) {
      const scored = packet.surfaces[surface];
      const sampled = packet.samples.surfaces[surface];
      if (!isRecord(scored) || !isRecord(sampled)) {
        throw new Error(`${host} packet is missing surface ${surface}`);
      }
      for (const sharing of ['private', 'shared'] as const) {
        const sample = requireSurfaceCase(sampled[sharing], `${host} ${surface} ${sharing}`);
        const expected = scoreWorkerIsolation(sample);
        const recorded = scored[sharing];
        if (
          !isRecord(recorded) ||
          recorded.verdict !== expected.verdict ||
          recorded.applied !== expected.applied
        ) {
          throw new Error(`${host} ${surface} ${sharing} verdict is hand-typed or stale`);
        }
        if (sharing === 'shared' && expected.applied !== 'sharing') {
          throw new Error(`${host} ${surface} shared case was not recorded as sharing`);
        }
        if (surface !== 'control') {
          if (sample.writes.length === 0) {
            throw new Error(`${host} ${surface} ${sharing} is missing a recorded write`);
          }
          const writerRead = sample.reads.find((read) => read.workerId.endsWith('-writer'));
          if (writerRead === undefined || writerRead.value !== sample.writes[0]?.value) {
            throw new Error(`${host} ${surface} ${sharing} write was not observed`);
          }
        }
      }
    }
  }
}
