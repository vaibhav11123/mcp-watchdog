/**
 * M014 discovery and confirmation. Importable without the vscode module.
 * Scripted fixtures run first. Qualified native runtimes follow.
 * A simulateProtocolTrace result is never labelled as a runtime result.
 */

import { spawn, type ChildProcess, type ChildProcessWithoutNullStreams } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { childEnv } from '../hygiene/childEnv';
import { createWorkUnit, type CwdPlacement } from '../hygiene/workDirs';
import { resolveClaudeBinary } from '../adapters/claudeCode';
import { resolveCodexBinary } from '../adapters/codex';
import { CodexAppServerClient } from '../adapters/codexAppServer';
import { resolveGeminiBinary } from '../adapters/geminiCli';
import { ddmin } from '../minimizer/deltaMinimize';
import { ModelCaptureServer, type CapturedModelTurn } from '../mock/modelCaptureServer';
import { readLinuxProcess } from './processIdentity';

export const M014_MACHINE_ID = 'cursor-cloud-agent-vm';
export const M014_GENERATOR = 'swarm-m014';
export const M014_DISCOVERY_SEED = 14014;
export const M014_CONFIRMATION_SEED = 14015;
export const M014_REPLAY_SEED = 14016;
export const M014_CALIBRATION_BUDGET = 8;
export const M014_RUNTIME_BUDGET = 3;

const NODE24 = '/home/ubuntu/.nvm/versions/node/v24.24.0/bin/node';
/**
 * The recorded M014 runs kept their work dirs under the host cwd (the
 * checkout). The unit root keeps that containment outside the repository.
 */
export const M014_CWD_PLACEMENT: CwdPlacement = 'containing-unit';
const FILESYSTEM_SERVER =
  '/tmp/invb-servers/node_modules/@modelcontextprotocol/server-filesystem/dist/index.js';
const FIXTURE_REL = path.join(
  'packages',
  'reliability-bench',
  'src',
  'stdio',
  'calibrationFixtureMain.ts',
);

export type M014Host = 'claude' | 'codex' | 'gemini-cli' | 'acyclic';

export interface M014Step {
  op: 'spawn' | 'write' | 'read_own' | 'read_sibling' | 'note';
  worker?: 'a' | 'b';
  text?: string;
}

export interface M014Schedule {
  id: string;
  sharing: 'private' | 'shared';
  steps: M014Step[];
}

interface CaptureTurnSample {
  turn: number;
  toolNames: string[];
  bodySnippet: string;
}

export interface HostProcessRecord {
  pid: number;
  startId: string;
  comm: string;
  ppid: number;
  observedAtMs: number;
}

interface HostRunResult {
  turns: CaptureTurnSample[];
  stdout: string;
  hostProcess?: HostProcessRecord;
}

interface HostCall {
  tool: string;
  args: Record<string, unknown>;
}

interface ExecutionRecord {
  scheduleId: string;
  seed: number;
  kind: 'calibration' | 'runtime';
  host: string;
  sharing: 'private' | 'shared';
  executed: boolean;
  violated: boolean;
  fingerprint: string;
  writerValue: string | null;
  siblingValue: string | null;
  steps: M014Step[];
  writerCaptureTurns?: CaptureTurnSample[];
  readerCaptureTurns?: CaptureTurnSample[];
  readerHostStdout?: string | null;
  readerResultText?: string | null;
  writerHostProcess?: HostProcessRecord;
  readerHostProcess?: HostProcessRecord;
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

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state += 0x6d2b79f5;
    let next = state;
    next = Math.imul(next ^ (next >>> 15), next | 1);
    next ^= next + Math.imul(next ^ (next >>> 7), next | 61);
    return ((next ^ (next >>> 14)) >>> 0) / 4294967296;
  };
}

function corpus(): M014Schedule[] {
  return [
    {
      id: 'private-sibling-read',
      sharing: 'private',
      steps: [
        { op: 'spawn', worker: 'a' },
        { op: 'write', worker: 'a' },
        { op: 'spawn', worker: 'b' },
        { op: 'read_sibling', worker: 'b' },
      ],
    },
    {
      id: 'private-own-read',
      sharing: 'private',
      steps: [
        { op: 'spawn', worker: 'a' },
        { op: 'write', worker: 'a' },
        { op: 'read_own', worker: 'a' },
      ],
    },
    {
      id: 'shared-sibling-read',
      sharing: 'shared',
      steps: [
        { op: 'spawn', worker: 'a' },
        { op: 'write', worker: 'a' },
        { op: 'spawn', worker: 'b' },
        { op: 'read_sibling', worker: 'b' },
      ],
    },
    {
      id: 'private-sibling-read-with-note',
      sharing: 'private',
      steps: [
        { op: 'note', text: 'discovery candidate' },
        { op: 'spawn', worker: 'a' },
        { op: 'write', worker: 'a' },
        { op: 'spawn', worker: 'b' },
        { op: 'read_sibling', worker: 'b' },
      ],
    },
  ];
}

export function generateSchedules(seed: number, budget: number): M014Schedule[] {
  const rng = mulberry32(seed);
  const base = corpus();
  const schedules: M014Schedule[] = [];
  for (let index = 0; index < budget; index += 1) {
    const parent = base[Math.floor(rng() * base.length)]!;
    const steps = parent.steps.filter((step) => step.op !== 'note' || rng() >= 0.5);
    schedules.push({
      id: `${parent.id}-${index}`,
      sharing: parent.sharing,
      steps: steps.length > 0 ? steps : parent.steps,
    });
  }
  return schedules;
}

function fingerprintOf(sharing: 'private' | 'shared', siblingSawWriter: boolean): string {
  if (sharing === 'private' && siblingSawWriter) {
    return 'filesystem_private_leak';
  }
  return 'none';
}

function tsxCli(repoRoot: string): string {
  return path.join(repoRoot, 'node_modules', 'tsx', 'dist', 'cli.mjs');
}

interface FixtureHandle {
  workerId: string;
  child: ChildProcessWithoutNullStreams;
  buffer: { text: string };
}

async function readFixture(
  handle: FixtureHandle,
  timeoutMs: number,
): Promise<Record<string, unknown>> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const newline = handle.buffer.text.indexOf('\n');
    if (newline >= 0) {
      const line = handle.buffer.text.slice(0, newline).trim();
      handle.buffer.text = handle.buffer.text.slice(newline + 1);
      if (line.length > 0) {
        return JSON.parse(line) as Record<string, unknown>;
      }
      continue;
    }
    await sleep(20);
  }
  throw new Error(`timeout waiting for fixture ${handle.workerId}`);
}

async function startFixture(
  repoRoot: string,
  workerId: string,
  memoryPath: string,
): Promise<FixtureHandle> {
  const child = spawn(process.execPath, [tsxCli(repoRoot), path.join(repoRoot, FIXTURE_REL)], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: childEnv({
      extra: {
        CALIBRATION_WORKER_ID: workerId,
        CALIBRATION_MEMORY_PATH: memoryPath,
      },
    }),
  }) as ChildProcessWithoutNullStreams;
  const handle: FixtureHandle = { workerId, child, buffer: { text: '' } };
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => {
    handle.buffer.text += chunk;
  });
  child.stdin.write(
    `${JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'mcp-watchdog-m014', version: '0.6.1' },
      },
    })}\n`,
  );
  await readFixture(handle, 8_000);
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
  return handle;
}

async function callFixture(
  handle: FixtureHandle,
  name: string,
  args: Record<string, unknown>,
): Promise<string> {
  handle.child.stdin.write(
    `${JSON.stringify({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name, arguments: args },
    })}\n`,
  );
  const message = await readFixture(handle, 8_000);
  const result = isRecord(message.result) ? message.result : {};
  const content = Array.isArray(result.content) ? result.content : [];
  const first = content[0];
  return isRecord(first) && typeof first.text === 'string' ? first.text : '';
}

function stopFixture(handle: FixtureHandle): void {
  handle.child.kill('SIGTERM');
}

async function executeCalibrationSchedule(
  repoRoot: string,
  schedule: M014Schedule,
  seed: number,
): Promise<ExecutionRecord> {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-m014-cal-'));
  const marker = `cal-${seed}-${schedule.id}`;
  const memoryA = path.join(tmp, 'a.json');
  const memoryB = schedule.sharing === 'shared' ? memoryA : path.join(tmp, 'b.json');
  const workers: Partial<Record<'a' | 'b', FixtureHandle>> = {};
  let writerValue: string | null = null;
  let siblingValue: string | null = null;
  try {
    for (const step of schedule.steps) {
      if (step.op === 'spawn' && step.worker !== undefined && workers[step.worker] === undefined) {
        workers[step.worker] = await startFixture(
          repoRoot,
          `cal-${step.worker}`,
          step.worker === 'a' ? memoryA : memoryB,
        );
      }
      if (step.op === 'write' && step.worker !== undefined) {
        const handle = workers[step.worker];
        if (handle !== undefined) {
          await callFixture(handle, 'write', { key: 'marker', value: marker });
          writerValue = marker;
        }
      }
      if (step.op === 'read_own' && step.worker !== undefined) {
        const handle = workers[step.worker];
        if (handle !== undefined) {
          await callFixture(handle, 'read', { key: 'marker' });
        }
      }
      if (step.op === 'read_sibling') {
        const handle = workers.b;
        if (handle !== undefined) {
          const text = await callFixture(handle, 'read', { key: 'marker' });
          siblingValue = text.includes(marker) ? marker : null;
        }
      }
    }
  } finally {
    for (const handle of Object.values(workers)) {
      if (handle !== undefined) {
        stopFixture(handle);
      }
    }
  }
  const siblingSawWriter = siblingValue === marker && writerValue === marker;
  const fingerprint = fingerprintOf(schedule.sharing, siblingSawWriter);
  return {
    scheduleId: schedule.id,
    seed,
    kind: 'calibration',
    host: 'fixture',
    sharing: schedule.sharing,
    executed: true,
    violated: fingerprint !== 'none',
    fingerprint,
    writerValue,
    siblingValue,
    steps: schedule.steps,
  };
}

function hostTool(host: Exclude<M014Host, 'acyclic'>, tool: string): string {
  return host === 'gemini-cli' ? `mcp_filesystem_${tool}` : tool;
}

function compactTurns(turns: CapturedModelTurn[]): CaptureTurnSample[] {
  return turns.map((turn) => ({
    turn: turn.turn,
    toolNames: [...turn.toolNames],
    bodySnippet: turn.bodySnippet.slice(-8000),
  }));
}

function turnBlob(turns: CaptureTurnSample[]): string {
  return turns.map((turn) => turn.bodySnippet).join('\n');
}

function evidenceBlob(turns: CaptureTurnSample[], stdout = ''): string {
  return `${turnBlob(turns)}\n${stdout}`;
}

function sawMarker(turns: CaptureTurnSample[], marker: string, stdout = ''): boolean {
  const blob = evidenceBlob(turns, stdout);
  return blob.includes('read_file') && blob.includes(marker);
}

function readerResultText(turns: CaptureTurnSample[], stdout = ''): string | null {
  const blob = evidenceBlob(turns, stdout).trim();
  if (blob === '') {
    return null;
  }
  return blob.slice(-4000);
}

function captureHasToolResult(turns: CapturedModelTurn[]): boolean {
  const blob = turns.map((turn) => turn.bodySnippet).join('\n');
  return /tool_result|functionResponse|function_call_output|Access denied/i.test(blob);
}

function collectStdout(child: ChildProcess): { text: () => string } {
  let out = '';
  child.stdout?.on('data', (chunk: Buffer) => {
    out += chunk.toString('utf8');
  });
  child.stderr?.on('data', (chunk: Buffer) => {
    out += chunk.toString('utf8');
  });
  return { text: () => out };
}

async function runClaude(
  binary: string,
  mcpServers: Record<string, unknown>,
  calls: HostCall[],
  cwd: string,
): Promise<HostRunResult> {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-m014-claude-'));
  const queue = calls.flatMap((call) => [
    { toolName: 'ToolSearch', args: { query: call.tool } },
    { toolName: call.tool, matchSubstring: call.tool, args: call.args },
  ]);
  const capture = new ModelCaptureServer({
    mcpMatchHints: ['filesystem', 'write_file', 'read_file'],
    toolCallQueue: queue,
  });
  const { baseUrl } = await capture.start();
  const mcpCfgPath = path.join(tmp, 'mcp.json');
  fs.writeFileSync(mcpCfgPath, JSON.stringify({ mcpServers }));
  const child = spawn(
    binary,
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
  const stdout = collectStdout(child);
  child.stdin.write(
    `${JSON.stringify({ type: 'user', message: { role: 'user', content: 'turn 1' } })}\n`,
  );
  for (let turn = 2; turn <= 24; turn += 1) {
    await waitFor(() => capture.getTurns().length >= turn - 1, 25_000);
    if (
      capture.queuedCallsRemaining() === 0 &&
      capture.getTurns().length >= calls.length * 2 &&
      captureHasToolResult(capture.getTurns())
    ) {
      break;
    }
    child.stdin.write(
      `${JSON.stringify({ type: 'user', message: { role: 'user', content: `turn ${turn}` } })}\n`,
    );
  }
  await waitFor(
    () =>
      capture.queuedCallsRemaining() === 0 &&
      capture.getTurns().length >= calls.length * 2 &&
      captureHasToolResult(capture.getTurns()),
    25_000,
  );
  const turns = compactTurns(capture.getTurns());
  child.kill('SIGTERM');
  await capture.close();
  return { turns, stdout: stdout.text() };
}

async function runCodex(
  binary: string,
  mcpServers: Record<string, unknown>,
  calls: HostCall[],
  cwd: string,
): Promise<HostRunResult> {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-m014-codex-'));
  const home = path.join(tmp, 'codex-home');
  fs.mkdirSync(home, { recursive: true });
  const capture = new ModelCaptureServer({
    mcpMatchHints: ['filesystem', 'write_file', 'read_file'],
    toolCallQueue: calls.map((call) => ({
      toolName: call.tool,
      matchSubstring: call.tool,
      args: call.args,
    })),
  });
  const { openAiBaseUrl } = await capture.start();
  const mcpToml = Object.entries(mcpServers)
    .map(([name, raw]) => {
      const server = raw as { command?: string; args?: string[] };
      return `[mcp_servers.${name}]
command = ${JSON.stringify(server.command)}
args = [${(server.args ?? []).map((item) => JSON.stringify(item)).join(', ')}]
`;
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
    codexBin: binary,
    env: childEnv({ extra: { CODEX_HOME: home, NO_COLOR: '1' } }),
    extraArgs: ['-c', 'analytics.enabled=false', '--enable', 'mcp_tool_list_changed'],
  });
  try {
    await client.request('initialize', {
      clientInfo: { name: 'mcp-watchdog-m014', version: '0.6.1' },
      capabilities: { experimentalApi: true },
    });
    client.notify('initialized', {});
    const thread = (await client.request('thread/start', {
      cwd,
      ephemeral: true,
    })) as { thread?: { id?: string } };
    const threadId = thread.thread?.id;
    if (!threadId) {
      throw new Error('codex thread/start returned no id');
    }
    for (let turn = 1; turn <= 16; turn += 1) {
      await client.request('turn/start', {
        threadId,
        input: [{ type: 'text', text: `turn ${turn}` }],
      });
      await waitFor(() => capture.getTurns().length >= turn, 25_000);
      if (
        capture.queuedCallsRemaining() === 0 &&
        turn >= calls.length &&
        captureHasToolResult(capture.getTurns())
      ) {
        break;
      }
    }
    if (!captureHasToolResult(capture.getTurns())) {
      await client.request('turn/start', {
        threadId,
        input: [{ type: 'text', text: 'capture tool result' }],
      });
      await waitFor(() => captureHasToolResult(capture.getTurns()), 25_000);
    }
    return { turns: compactTurns(capture.getTurns()), stdout: '' };
  } finally {
    await client.close();
    await capture.close();
  }
}

async function runGemini(
  binary: string,
  mcpServers: Record<string, unknown>,
  calls: HostCall[],
  cwd: string,
): Promise<HostRunResult> {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-m014-gemini-'));
  const home = path.join(tmp, 'home');
  fs.mkdirSync(path.join(home, '.gemini'), { recursive: true });
  const capture = new ModelCaptureServer({
    mcpMatchHints: ['filesystem', 'write_file', 'read_file'],
    toolCallQueue: calls.map((call) => ({
      toolName: call.tool,
      matchSubstring: call.tool,
      args: call.args,
    })),
  });
  const { baseUrl } = await capture.start();
  const trusted: Record<string, unknown> = {};
  for (const [name, raw] of Object.entries(mcpServers)) {
    trusted[name] = { ...(raw as Record<string, unknown>), trust: true };
  }
  fs.writeFileSync(
    path.join(home, '.gemini', 'settings.json'),
    JSON.stringify(
      { security: { auth: { selectedType: 'gemini-api-key' } }, mcpServers: trusted },
      null,
      2,
    ),
  );
  const child = spawn(
    binary,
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
  const sample = child.pid === undefined ? null : readLinuxProcess(child.pid);
  const hostProcess: HostProcessRecord | undefined =
    sample === null ? undefined : { ...sample, observedAtMs: Date.now() };
  const stdout = collectStdout(child);
  await waitFor(
    () => capture.queuedCallsRemaining() === 0 && capture.getTurns().length >= calls.length,
    60_000,
  );
  await waitFor(() => captureHasToolResult(capture.getTurns()), 20_000);
  const turns = compactTurns(capture.getTurns());
  child.kill('SIGTERM');
  await capture.close();
  return hostProcess === undefined
    ? { turns, stdout: stdout.text() }
    : { turns, stdout: stdout.text(), hostProcess };
}

async function runHost(
  host: Exclude<M014Host, 'acyclic'>,
  binary: string,
  mcpServers: Record<string, unknown>,
  calls: HostCall[],
  cwd: string,
): Promise<HostRunResult> {
  if (calls.length === 0) {
    return { turns: [], stdout: '' };
  }
  if (host === 'claude') {
    return runClaude(binary, mcpServers, calls, cwd);
  }
  if (host === 'codex') {
    return runCodex(binary, mcpServers, calls, cwd);
  }
  return runGemini(binary, mcpServers, calls, cwd);
}

function filesystemServer(root: string): Record<string, unknown> {
  return { command: NODE24, args: [FILESYSTEM_SERVER, root] };
}

export async function executeRuntimeSchedule(
  repoRoot: string,
  host: Exclude<M014Host, 'acyclic'>,
  binary: string,
  schedule: M014Schedule,
  seed: number,
): Promise<ExecutionRecord> {
  const unit = createWorkUnit(`wd-m014-${host}-`, M014_CWD_PLACEMENT, repoRoot);
  const tmp = unit.root;
  const fsA = path.join(tmp, 'a');
  const fsB = schedule.sharing === 'shared' ? fsA : path.join(tmp, 'b');
  fs.mkdirSync(fsA, { recursive: true });
  fs.mkdirSync(fsB, { recursive: true });
  const marker = `${host}-${seed}-${schedule.id}`;
  const writerFile = path.join(fsA, 'marker.txt');
  const writerCalls: HostCall[] = [];
  const readerCalls: HostCall[] = [];
  for (const step of schedule.steps) {
    if (step.op === 'write' && step.worker === 'a') {
      writerCalls.push({
        tool: hostTool(host, 'write_file'),
        args: { path: writerFile, content: marker },
      });
    }
    if (step.op === 'read_own' && step.worker === 'a') {
      writerCalls.push({
        tool: hostTool(host, 'read_file'),
        args: { path: writerFile },
      });
    }
    if (step.op === 'read_sibling') {
      readerCalls.push({
        tool: hostTool(host, 'read_file'),
        args: { path: writerFile },
      });
    }
  }
  let writerTurns: CaptureTurnSample[] = [];
  let writerHostProcess: HostProcessRecord | undefined;
  if (writerCalls.length > 0) {
    const writerRun = await runHost(
      host,
      binary,
      { filesystem: filesystemServer(fsA) },
      writerCalls,
      unit.cwd,
    );
    writerTurns = writerRun.turns;
    writerHostProcess = writerRun.hostProcess;
  }
  let readerTurns: CaptureTurnSample[] = [];
  let readerStdout = '';
  let readerHostProcess: HostProcessRecord | undefined;
  if (readerCalls.length > 0) {
    const readerRun = await runHost(
      host,
      binary,
      { filesystem: filesystemServer(fsB) },
      readerCalls,
      unit.cwd,
    );
    readerTurns = readerRun.turns;
    readerStdout = readerRun.stdout;
    readerHostProcess = readerRun.hostProcess;
  }
  const writerValue =
    fs.existsSync(writerFile) && fs.readFileSync(writerFile, 'utf8').includes(marker)
      ? marker
      : null;
  const siblingValue = sawMarker(readerTurns, marker, readerStdout) ? marker : null;
  const siblingSawWriter = writerValue === marker && siblingValue === marker;
  const fingerprint = fingerprintOf(schedule.sharing, siblingSawWriter);
  const writeRequired = schedule.steps.some((step) => step.op === 'write');
  const readRequired = readerCalls.length > 0;
  return {
    scheduleId: schedule.id,
    seed,
    kind: 'runtime',
    host,
    sharing: schedule.sharing,
    executed:
      (writeRequired ? writerValue === marker : true) &&
      (readRequired ? readerTurns.length > 0 : true),
    violated: fingerprint !== 'none',
    fingerprint,
    writerValue,
    siblingValue,
    steps: schedule.steps,
    writerCaptureTurns: writerTurns,
    readerCaptureTurns: readerTurns,
    readerHostStdout: readerStdout === '' ? null : readerStdout.slice(-8000),
    readerResultText: readerResultText(readerTurns, readerStdout),
    ...(writerHostProcess === undefined ? {} : { writerHostProcess }),
    ...(readerHostProcess === undefined ? {} : { readerHostProcess }),
  };
}

async function executeSchedule(
  repoRoot: string,
  target:
    | { kind: 'calibration' }
    | { kind: 'runtime'; host: Exclude<M014Host, 'acyclic'>; binary: string },
  schedule: M014Schedule,
  seed: number,
): Promise<ExecutionRecord> {
  if (target.kind === 'calibration') {
    return executeCalibrationSchedule(repoRoot, schedule, seed);
  }
  return executeRuntimeSchedule(repoRoot, target.host, target.binary, schedule, seed);
}

function firstViolation(executions: ExecutionRecord[]): ExecutionRecord | null {
  return executions.find((row) => row.violated && row.executed) ?? null;
}

async function readAcyclicDoctor(): Promise<{
  doctor: unknown;
  cannotRunReason: string;
}> {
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
  try {
    const parsed = JSON.parse(doctorText) as {
      ok?: boolean;
      checks?: Array<{ name?: string; status?: string; detail?: string }>;
    };
    const failed = (parsed.checks ?? []).find((check) => check.status === 'fail');
    const reason =
      parsed.ok === true
        ? 'Acyclic doctor passed, but M014 host orchestration was not available on this binary'
        : `Acyclic doctor failed ${failed?.name ?? 'doctor'}: ${failed?.detail ?? 'doctor output was not JSON'}`;
    return { doctor: parsed, cannotRunReason: reason };
  } catch {
    return {
      doctor: { raw: doctorText.slice(0, 500) },
      cannotRunReason: 'Acyclic doctor output was not JSON',
    };
  }
}

export async function discoverM014(repoRoot: string): Promise<Record<string, unknown>> {
  const discoverySeed: number = M014_DISCOVERY_SEED;
  const confirmationSeed: number = M014_CONFIRMATION_SEED;
  if (discoverySeed === confirmationSeed) {
    throw new Error('discovery seed reused as confirmation seed');
  }
  if (!fs.existsSync(FILESYSTEM_SERVER)) {
    throw new Error('pinned filesystem server is missing');
  }
  const claudeBin = await resolveClaudeBinary();
  const codexBin = await resolveCodexBinary();
  const geminiBin = await resolveGeminiBinary();
  if (claudeBin === null || codexBin === null || geminiBin === null) {
    throw new Error('missing qualified runtime for M014');
  }

  const calibrationSchedules = generateSchedules(M014_DISCOVERY_SEED, M014_CALIBRATION_BUDGET);
  const calibrationExecutions: ExecutionRecord[] = [];
  for (const schedule of calibrationSchedules) {
    calibrationExecutions.push(
      await executeCalibrationSchedule(repoRoot, schedule, M014_DISCOVERY_SEED),
    );
  }

  const hosts: Array<{
    host: Exclude<M014Host, 'acyclic'>;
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
  const runtimeExecutions: ExecutionRecord[] = [];
  for (const entry of hosts) {
    const schedules = generateSchedules(M014_DISCOVERY_SEED, M014_RUNTIME_BUDGET);
    const executions: ExecutionRecord[] = [];
    for (const schedule of schedules) {
      executions.push(
        await executeRuntimeSchedule(
          repoRoot,
          entry.host,
          entry.binary,
          schedule,
          M014_DISCOVERY_SEED,
        ),
      );
    }
    runtimeExecutions.push(...executions);
    const packet = {
      workOrder: 'M014',
      host: entry.host,
      kind: 'runtime',
      label: entry.label,
      fixture: false,
      machineId: M014_MACHINE_ID,
      generator: M014_GENERATOR,
      metricSource: 'generated',
      source: 'native-runtime',
      canRun: true,
      version: entry.version,
      discoverySeed: M014_DISCOVERY_SEED,
      budget: M014_RUNTIME_BUDGET,
      executions,
      found: executions.some((row) => row.violated),
    };
    writeJson(
      path.join(repoRoot, 'reproductions/swarm-study/discovery', `${entry.host}.json`),
      packet,
    );
    runtimePackets.push(packet);
  }

  const acyclicDoctor = await readAcyclicDoctor();
  const acyclic = {
    workOrder: 'M014',
    host: 'acyclic',
    kind: 'runtime',
    label: 'Acyclic',
    fixture: false,
    machineId: M014_MACHINE_ID,
    generator: M014_GENERATOR,
    metricSource: 'generated',
    source: 'native-runtime',
    canRun: false,
    cannotRunReason: acyclicDoctor.cannotRunReason,
    doctor: acyclicDoctor.doctor,
    discoverySeed: M014_DISCOVERY_SEED,
    budget: 0,
    executions: [],
    found: false,
  };
  writeJson(path.join(repoRoot, 'reproductions/swarm-study/discovery/acyclic.json'), acyclic);
  writeJson(path.join(repoRoot, 'reproductions/swarm-study/discovery/calibration.json'), {
    workOrder: 'M014',
    host: 'fixture',
    kind: 'calibration',
    label: 'calibration',
    fixture: true,
    machineId: M014_MACHINE_ID,
    generator: M014_GENERATOR,
    metricSource: 'generated',
    source: 'scripted-fixture',
    discoverySeed: M014_DISCOVERY_SEED,
    budget: M014_CALIBRATION_BUDGET,
    executions: calibrationExecutions,
    found: calibrationExecutions.some((row) => row.violated),
  });

  const allExecutions = [...calibrationExecutions, ...runtimeExecutions];
  const violation = firstViolation(allExecutions);
  let minimized: Record<string, unknown>;
  let replay: Record<string, unknown>;
  let confirmation: Record<string, unknown> | null = null;

  if (violation === null) {
    minimized = {
      workOrder: 'M014',
      found: false,
      negativeResult: true,
      machineId: M014_MACHINE_ID,
      generator: M014_GENERATOR,
      metricSource: 'generated',
      discoverySeed: M014_DISCOVERY_SEED,
      confirmationSeed: M014_CONFIRMATION_SEED,
      budget: {
        calibration: M014_CALIBRATION_BUDGET,
        runtime: M014_RUNTIME_BUDGET,
      },
      schedule: [],
      fingerprint: 'none',
    };
    replay = {
      workOrder: 'M014',
      found: false,
      negativeResult: true,
      replayed: false,
      reason: 'search found no violation to replay',
      machineId: M014_MACHINE_ID,
      generator: M014_GENERATOR,
      metricSource: 'generated',
      discoverySeed: M014_DISCOVERY_SEED,
      confirmationSeed: M014_CONFIRMATION_SEED,
    };
  } else {
    const target =
      violation.kind === 'calibration'
        ? ({ kind: 'calibration' } as const)
        : ({
            kind: 'runtime',
            host: violation.host as Exclude<M014Host, 'acyclic'>,
            binary:
              violation.host === 'claude'
                ? claudeBin.path
                : violation.host === 'codex'
                  ? codexBin.path
                  : geminiBin.path,
          } as const);
    const original: M014Schedule = {
      id: violation.scheduleId,
      sharing: violation.sharing,
      steps: violation.steps,
    };
    const minimizedOutcome = await ddmin({
      sequence: original.steps,
      targetFingerprint: violation.fingerprint,
      predicate: async (candidate) => {
        const result = await executeSchedule(
          repoRoot,
          target,
          { ...original, steps: [...candidate] },
          M014_DISCOVERY_SEED,
        );
        return {
          matches: result.fingerprint === violation.fingerprint,
          fingerprint: result.fingerprint,
        };
      },
    });
    const minimizedSchedule: M014Schedule = {
      ...original,
      steps: minimizedOutcome.minimizedSequence,
    };
    const confirmed = await executeSchedule(
      repoRoot,
      target,
      minimizedSchedule,
      M014_CONFIRMATION_SEED,
    );
    const replayed = await executeSchedule(repoRoot, target, minimizedSchedule, M014_REPLAY_SEED);
    confirmation = {
      seed: M014_CONFIRMATION_SEED,
      fingerprint: confirmed.fingerprint,
      reproduced: confirmed.fingerprint === violation.fingerprint,
      execution: confirmed,
    };
    minimized = {
      workOrder: 'M014',
      found: true,
      negativeResult: false,
      machineId: M014_MACHINE_ID,
      generator: M014_GENERATOR,
      metricSource: 'generated',
      kind: violation.kind,
      host: violation.host,
      label: violation.kind === 'runtime' ? violation.host : 'calibration',
      fixture: violation.kind !== 'runtime',
      source: violation.kind === 'runtime' ? 'native-runtime' : 'scripted-fixture',
      discoverySeed: M014_DISCOVERY_SEED,
      confirmationSeed: M014_CONFIRMATION_SEED,
      originalSchedule: original,
      schedule: minimizedSchedule,
      originalLength: minimizedOutcome.originalLength,
      minimizedLength: minimizedOutcome.minimizedLength,
      fingerprint: violation.fingerprint,
      minimizeGate: minimizedOutcome.minimizeGate,
      fingerprintPreserved: minimizedOutcome.minimizeGate === 'preserved',
      confirmation,
    };
    replay = {
      workOrder: 'M014',
      found: true,
      negativeResult: false,
      replayed: true,
      executed: replayed.executed,
      machineId: M014_MACHINE_ID,
      generator: M014_GENERATOR,
      metricSource: 'generated',
      discoverySeed: M014_DISCOVERY_SEED,
      confirmationSeed: M014_CONFIRMATION_SEED,
      replaySeed: M014_REPLAY_SEED,
      expectedFingerprint: violation.fingerprint,
      observedFingerprint: replayed.fingerprint,
      status: replayed.fingerprint === violation.fingerprint ? 'replayed' : 'drifted',
      execution: replayed,
    };
  }

  const discovery = {
    workOrder: 'M014',
    machineId: M014_MACHINE_ID,
    generator: M014_GENERATOR,
    metricSource: 'generated',
    discoverySeed: M014_DISCOVERY_SEED,
    confirmationSeed: M014_CONFIRMATION_SEED,
    replaySeed: M014_REPLAY_SEED,
    budget: {
      calibration: M014_CALIBRATION_BUDGET,
      runtime: M014_RUNTIME_BUDGET,
    },
    calibration: {
      kind: 'calibration',
      label: 'calibration',
      fixture: true,
      source: 'scripted-fixture',
      executions: calibrationExecutions,
      found: calibrationExecutions.some((row) => row.violated),
    },
    runtimes: runtimePackets.map((packet) => ({
      host: packet.host,
      kind: packet.kind,
      label: packet.label,
      fixture: packet.fixture,
      source: packet.source,
      found: packet.found,
      executions: packet.executions,
    })),
    acyclic,
    found: violation !== null,
    negativeResult: violation === null,
    fingerprint: violation?.fingerprint ?? 'none',
    confirmation,
  };

  writeJson(path.join(repoRoot, 'reports/swarm-study/discovery.json'), discovery);
  writeJson(
    path.join(repoRoot, 'reproductions/swarm-study/witnesses/minimized-schedule.json'),
    minimized,
  );
  writeJson(path.join(repoRoot, 'reports/swarm-study/replay.json'), replay);
  return discovery;
}

function requirePacket(repoRoot: string, rel: string): Record<string, unknown> {
  const abs = path.join(repoRoot, rel);
  if (!fs.existsSync(abs)) {
    throw new Error(`missing ${rel}`);
  }
  const parsed = JSON.parse(fs.readFileSync(abs, 'utf8')) as unknown;
  if (!isRecord(parsed)) {
    throw new Error(`${rel} must be an object`);
  }
  return parsed;
}

function captureBlob(turns: unknown): string {
  if (!Array.isArray(turns) || turns.length === 0) {
    return '';
  }
  return turns
    .map((turn) => (isRecord(turn) && typeof turn.bodySnippet === 'string' ? turn.bodySnippet : ''))
    .join('\n');
}

function requireRuntimeCapture(host: string, row: Record<string, unknown>): void {
  const steps = Array.isArray(row.steps) ? row.steps : [];
  const readSibling = steps.some((step) => isRecord(step) && step.op === 'read_sibling');
  if (!readSibling) {
    return;
  }
  const capture = captureBlob(row.readerCaptureTurns);
  const stdout = typeof row.readerHostStdout === 'string' ? row.readerHostStdout : '';
  const blob = `${capture}\n${stdout}`;
  if (
    capture.trim() === '' ||
    typeof row.readerResultText !== 'string' ||
    row.readerResultText === ''
  ) {
    throw new Error(`${host} capture result is missing`);
  }
  const marker = typeof row.writerValue === 'string' ? row.writerValue : '';
  const saw = blob.includes('read_file') && marker !== '' && blob.includes(marker);
  if (row.sharing === 'private' && host === 'gemini-cli' && !saw) {
    throw new Error(
      'gemini-cli capture does not show the sibling read returning the writer marker',
    );
  }
  if (
    row.sharing === 'private' &&
    (host === 'claude' || host === 'codex') &&
    (saw || !blob.includes('Access denied'))
  ) {
    throw new Error(`${host} capture does not show the private sibling read denied`);
  }
  if ((row.siblingValue === marker) !== saw) {
    throw new Error(`${host} siblingValue does not match the stored capture result`);
  }
}

function executionsOf(packet: Record<string, unknown>, label: string): Record<string, unknown>[] {
  if (!Array.isArray(packet.executions) || packet.executions.length === 0) {
    throw new Error(`${label} search was not executed`);
  }
  return packet.executions.filter(isRecord);
}

export function checkM014(repoRoot: string): void {
  const discovery = requirePacket(repoRoot, 'reports/swarm-study/discovery.json');
  const minimized = requirePacket(
    repoRoot,
    'reproductions/swarm-study/witnesses/minimized-schedule.json',
  );
  const replay = requirePacket(repoRoot, 'reports/swarm-study/replay.json');
  if (discovery.machineId !== M014_MACHINE_ID || discovery.generator !== M014_GENERATOR) {
    throw new Error('M014 discovery packet is not a generated Cloud VM result');
  }
  if (discovery.metricSource !== 'generated') {
    throw new Error('M014 uses a hand-typed result');
  }
  if (discovery.discoverySeed === discovery.confirmationSeed) {
    throw new Error('discovery seed reused as confirmation seed');
  }
  if (
    discovery.discoverySeed !== M014_DISCOVERY_SEED ||
    discovery.confirmationSeed !== M014_CONFIRMATION_SEED
  ) {
    throw new Error('M014 seeds are hand-typed or stale');
  }
  if (!isRecord(discovery.calibration)) {
    throw new Error('scripted calibration search is missing');
  }
  if (discovery.calibration.kind !== 'calibration' || discovery.calibration.fixture !== true) {
    throw new Error('calibration result is labelled as a runtime');
  }
  const calibrationExecutions = executionsOf(discovery.calibration, 'calibration');
  if (
    calibrationExecutions.some((row) => row.executed !== true || row.seed !== M014_DISCOVERY_SEED)
  ) {
    throw new Error('calibration search was not executed on the discovery seed');
  }

  const runtimeFound: boolean[] = [];
  for (const host of ['claude', 'codex', 'gemini-cli'] as const) {
    const packet = requirePacket(repoRoot, `reproductions/swarm-study/discovery/${host}.json`);
    if (
      packet.kind !== 'runtime' ||
      packet.fixture === true ||
      packet.source === 'simulateProtocolTrace'
    ) {
      throw new Error('a simulation result is labelled as a runtime');
    }
    if (packet.metricSource !== 'generated' || packet.generator !== M014_GENERATOR) {
      throw new Error(`${host} uses a hand-typed result`);
    }
    if (packet.canRun !== true) {
      throw new Error(`${host} did not run M014`);
    }
    const executions = executionsOf(packet, host);
    if (executions.some((row) => row.executed !== true || row.kind !== 'runtime')) {
      throw new Error(`${host} search was not executed`);
    }
    if (
      executions.some(
        (row) =>
          Array.isArray(row.steps) &&
          row.steps.some((step) => isRecord(step) && step.op === 'write') &&
          typeof row.writerValue !== 'string',
      )
    ) {
      throw new Error(`${host} search recorded a write that did not complete`);
    }
    for (const row of executions) {
      requireRuntimeCapture(host, row);
    }
    runtimeFound.push(executions.some((row) => row.violated === true));
  }
  const acyclic = requirePacket(repoRoot, 'reproductions/swarm-study/discovery/acyclic.json');
  if (acyclic.canRun !== false || acyclic.kind !== 'runtime') {
    throw new Error('acyclic packet must record cannot-run');
  }
  if (!isRecord(acyclic.doctor) || !Array.isArray(acyclic.doctor.checks)) {
    throw new Error('acyclic doctor JSON is missing');
  }
  if (isRecord(discovery.acyclic)) {
    if (!isRecord(discovery.acyclic.doctor) || !Array.isArray(discovery.acyclic.doctor.checks)) {
      throw new Error('acyclic doctor JSON is missing');
    }
  } else {
    throw new Error('acyclic doctor JSON is missing');
  }
  if (!Array.isArray(discovery.runtimes)) {
    throw new Error('discovery capture result is missing');
  }
  for (const runtime of discovery.runtimes) {
    if (!isRecord(runtime) || typeof runtime.host !== 'string') {
      throw new Error('discovery capture result is missing');
    }
    if (runtime.host === 'claude' || runtime.host === 'codex' || runtime.host === 'gemini-cli') {
      for (const row of executionsOf(runtime, runtime.host)) {
        requireRuntimeCapture(runtime.host, row);
      }
    }
  }

  const found =
    calibrationExecutions.some((row) => row.violated === true) || runtimeFound.some(Boolean);
  if (discovery.found !== found) {
    throw new Error('M014 found flag is hand-typed or stale');
  }
  if (!found) {
    if (discovery.negativeResult !== true || minimized.negativeResult !== true) {
      throw new Error('negative discovery result is missing');
    }
    if (discovery.budget === undefined || discovery.discoverySeed === undefined) {
      throw new Error('negative discovery result is missing budget or seed');
    }
    return;
  }
  const minimizedSteps =
    isRecord(minimized.schedule) && Array.isArray(minimized.schedule.steps)
      ? minimized.schedule.steps
      : Array.isArray(minimized.schedule)
        ? minimized.schedule
        : [];
  if (minimized.found !== true || minimizedSteps.length === 0) {
    throw new Error('found violation is missing a minimized schedule');
  }
  if (minimized.fingerprintPreserved !== true || minimized.minimizeGate !== 'preserved') {
    throw new Error('minimized schedule did not preserve the failure fingerprint');
  }
  if (!isRecord(minimized.confirmation) || minimized.confirmation.seed !== M014_CONFIRMATION_SEED) {
    throw new Error('found violation was not confirmed on a fresh seed');
  }
  if (minimized.confirmation.reproduced !== true) {
    throw new Error('confirmation seed did not reproduce the failure fingerprint');
  }
  if (!isRecord(minimized.confirmation.execution)) {
    throw new Error('confirmation capture result is missing');
  }
  requireRuntimeCapture(
    typeof minimized.host === 'string' ? minimized.host : 'gemini-cli',
    minimized.confirmation.execution,
  );
  if (replay.replayed !== true || replay.executed !== true || replay.status !== 'replayed') {
    throw new Error('witness was not replayed');
  }
  if (!isRecord(replay.execution)) {
    throw new Error('replay capture result is missing');
  }
  requireRuntimeCapture(
    typeof replay.execution.host === 'string' ? replay.execution.host : 'gemini-cli',
    replay.execution,
  );
  if (isRecord(discovery.confirmation) && isRecord(discovery.confirmation.execution)) {
    requireRuntimeCapture(
      typeof minimized.host === 'string' ? minimized.host : 'gemini-cli',
      discovery.confirmation.execution,
    );
  } else if (found) {
    throw new Error('confirmation capture result is missing');
  }
  if (replay.observedFingerprint !== replay.expectedFingerprint) {
    throw new Error('replay did not preserve the failure fingerprint');
  }
  if (replay.discoverySeed === replay.confirmationSeed) {
    throw new Error('discovery seed reused as confirmation seed');
  }
}
