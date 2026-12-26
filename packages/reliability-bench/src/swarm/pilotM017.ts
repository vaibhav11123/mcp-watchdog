/**
 * M017 effectiveness pilot. Importable without the vscode module.
 * Drives the four execution modes through the capture-server mock model.
 * The packet is a scripted-model pilot, not a live-model conclusion, and it
 * cannot become a general effectiveness claim.
 */

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { childEnv } from '../hygiene/childEnv';
import { placeCwd, syntheticWorkRoot, type CwdPlacement } from '../hygiene/workDirs';
import { resolveClaudeBinary } from '../adapters/claudeCode';
import { resolveCodexBinary } from '../adapters/codex';
import { CodexAppServerClient } from '../adapters/codexAppServer';
import { ModelCaptureServer, type CapturedModelTurn } from '../mock/modelCaptureServer';
import { FS_BARRIER, resetBarrierDir, touchBarrier } from '../stdio/fsBarrier';

export const M017_MACHINE_ID = 'cursor-cloud-agent-vm';
export const M017_GENERATOR = 'swarm-m017';
export const M017_LABEL = 'scripted-model pilot';
export const M017_REQUESTS_PER_MODE = 10;
export const M017_REQUEST_BUDGET = 40;
export const M017_CLAIM = 'Forty-request capture-server pilot. Not a general effectiveness result.';

export const M017_MODE_IDS = [
  'codex-native',
  'codex-acyclic',
  'claude-native',
  'claude-acyclic',
] as const;

export type M017ModeId = (typeof M017_MODE_IDS)[number];

const DELEGATE_TASK = 'Reply with the word done and stop.';
const PACKET_REL = 'reports/swarm-study/pilot.json';
/** Hosts ran in the checkout; the barrier and config dirs live in a temp work root. */
export const M017_CWD_PLACEMENT: CwdPlacement = 'repo-root';

export const M017_MODES: Array<{
  id: M017ModeId;
  name: string;
  host: 'codex' | 'claude';
  orchestration: 'native' | 'acyclic';
  definedAt: string;
}> = [
  {
    id: 'codex-native',
    name: 'Codex using its native delegation mechanism',
    host: 'codex',
    orchestration: 'native',
    definedAt:
      'plans/swarm_observatory_factory_cdf0bfdd.plan.md: Codex using its native delegation mechanism.',
  },
  {
    id: 'codex-acyclic',
    name: 'Codex orchestrated through Acyclic',
    host: 'codex',
    orchestration: 'acyclic',
    definedAt:
      'plans/swarm_observatory_factory_cdf0bfdd.plan.md: Codex orchestrated through Acyclic.',
  },
  {
    id: 'claude-native',
    name: 'Claude Code using its native subagents',
    host: 'claude',
    orchestration: 'native',
    definedAt:
      'plans/swarm_observatory_factory_cdf0bfdd.plan.md: Claude Code using its native subagents.',
  },
  {
    id: 'claude-acyclic',
    name: 'Claude Code orchestrated through Acyclic',
    host: 'claude',
    orchestration: 'acyclic',
    definedAt:
      'plans/swarm_observatory_factory_cdf0bfdd.plan.md: Claude Code orchestrated through Acyclic.',
  },
];

interface CaptureTurnSample {
  turn: number;
  toolNames: string[];
  plannedResolution: string;
  bodySnippet: string;
  atIso: string;
}

interface RequestRow {
  id: string;
  modeId: M017ModeId;
  index: number;
  host: 'codex' | 'claude';
  orchestration: 'native' | 'acyclic';
  model: 'capture-server';
  liveModel: false;
  plannedTool: string;
  offeredTools: string[];
  plannedResolution: string;
  captureTurns: CaptureTurnSample[];
  mcpTranscript: Array<{ method: string; result?: string }>;
  completed: boolean;
  verdict: 'completed' | 'failed' | 'inconclusive' | 'cannot-run';
  ms: number;
  cannotRunReason: string | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function writeJson(abs: string, value: unknown): void {
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, `${JSON.stringify(value, null, 2)}\n`);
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

function tsxCli(repoRoot: string): string {
  return path.join(repoRoot, 'node_modules', 'tsx', 'dist', 'cli.mjs');
}

function mcpServer(repoRoot: string, barrierDir: string): Record<string, unknown> {
  return {
    command: process.execPath,
    args: [
      tsxCli(repoRoot),
      path.join(repoRoot, 'packages/reliability-bench/src/stdio/barrierAggregatorMain.ts'),
    ],
    cwd: repoRoot,
    env: { RELIABILITY_BENCH_BARRIER_DIR: barrierDir, RELIABILITY_BENCH_WATCH_REGISTER: '1' },
  };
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

function snippetHas(turns: CapturedModelTurn[], needle: string): boolean {
  return turns.some((turn) => turn.bodySnippet.includes(needle));
}

function compactTurns(turns: CapturedModelTurn[]): CaptureTurnSample[] {
  return turns.map((turn) => ({
    turn: turn.turn,
    toolNames: [...turn.toolNames],
    plannedResolution: turn.plannedResolution,
    bodySnippet: turn.bodySnippet.slice(-500),
    atIso: turn.atIso,
  }));
}

function uniqueTools(turns: CapturedModelTurn[]): string[] {
  return [...new Set(turns.flatMap((turn) => turn.toolNames))];
}

function encode(message: unknown): string {
  return `${JSON.stringify(message)}\n`;
}

async function readLine(
  buffer: { text: string },
  timeoutMs: number,
): Promise<Record<string, unknown>> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const newline = buffer.text.indexOf('\n');
    if (newline >= 0) {
      const line = buffer.text.slice(0, newline).trim();
      buffer.text = buffer.text.slice(newline + 1);
      if (line.length > 0) {
        return JSON.parse(line) as Record<string, unknown>;
      }
      continue;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('timeout waiting for MCP message');
}

function mcpResultText(message: Record<string, unknown>): string {
  const result = message.result as { content?: Array<{ text?: string }> } | undefined;
  const fromContent = (result?.content ?? []).map((item) => item.text ?? '').join('\n');
  if (fromContent.trim() !== '') {
    return fromContent.slice(0, 500);
  }
  return JSON.stringify(message.result ?? message.error ?? message).slice(0, 500);
}

async function readAcyclicDoctor(): Promise<Record<string, unknown>> {
  const text = await new Promise<string>((resolve) => {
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
    return JSON.parse(text) as Record<string, unknown>;
  } catch {
    return { ok: false, raw: text.slice(0, 500) };
  }
}

function doctorCannotRun(doctor: Record<string, unknown>): string | null {
  if (doctor.ok === true) {
    return null;
  }
  const checks = Array.isArray(doctor.checks) ? doctor.checks.filter(isRecord) : [];
  const failed = checks.find((check) => check.status === 'fail');
  if (failed === undefined) {
    return 'Acyclic doctor did not pass on this machine';
  }
  return `Acyclic doctor failed ${String(failed.name ?? 'doctor')}: ${String(failed.detail ?? '')}`;
}

async function runClaudeNative(
  repoRoot: string,
  claudeBin: string,
  workDir: string,
): Promise<
  Omit<RequestRow, 'id' | 'modeId' | 'index' | 'host' | 'orchestration' | 'model' | 'liveModel'>
> {
  const tmp = fs.mkdtempSync(path.join(workDir, 'claude-'));
  const barrierDir = path.join(tmp, 'barrier');
  resetBarrierDir(barrierDir);
  touchBarrier(barrierDir, FS_BARRIER.releaseHold);
  const capture = new ModelCaptureServer({
    toolCallPlans: [
      {
        turn: 1,
        toolName: 'Agent',
        args: {
          description: 'M017 worker',
          prompt: DELEGATE_TASK,
          subagent_type: 'general-purpose',
        },
      },
    ],
  });
  const { baseUrl } = await capture.start();
  const mcpCfgPath = path.join(tmp, 'mcp.json');
  fs.writeFileSync(
    mcpCfgPath,
    JSON.stringify({ mcpServers: { watchdog_test: mcpServer(repoRoot, barrierDir) } }),
  );
  const started = Date.now();
  const child = spawn(
    claudeBin,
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
      cwd: placeCwd(M017_CWD_PLACEMENT, tmp, repoRoot),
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
  child.stdin.write(
    `${JSON.stringify({ type: 'user', message: { role: 'user', content: 'turn 1' } })}\n`,
  );
  const sawTurn = await waitFor(() => capture.getTurns().length > 0, 30_000);
  const offeredSpawn = capture.getTurns().some((turn) => turn.toolNames.includes('Agent'));
  const usedSpawn =
    sawTurn &&
    offeredSpawn &&
    capture.getTurns().some((turn) => turn.plannedResolution === 'forced');
  if (usedSpawn) {
    await waitFor(() => snippetHas(capture.getTurns(), DELEGATE_TASK), 45_000);
  }
  const turns = capture.getTurns();
  const completed = usedSpawn && snippetHas(turns, DELEGATE_TASK);
  child.kill('SIGTERM');
  await capture.close();
  return {
    plannedTool: 'Agent',
    offeredTools: uniqueTools(turns),
    plannedResolution: turns[0]?.plannedResolution ?? 'none',
    captureTurns: compactTurns(turns),
    mcpTranscript: [],
    completed,
    verdict: !sawTurn || !offeredSpawn ? 'inconclusive' : completed ? 'completed' : 'failed',
    ms: Date.now() - started,
    cannotRunReason: !offeredSpawn && sawTurn ? 'Claude did not offer Agent on this request' : null,
  };
}

async function runCodexNative(
  repoRoot: string,
  codexBin: string,
  workDir: string,
): Promise<
  Omit<RequestRow, 'id' | 'modeId' | 'index' | 'host' | 'orchestration' | 'model' | 'liveModel'>
> {
  const tmp = fs.mkdtempSync(path.join(workDir, 'codex-'));
  const barrierDir = path.join(tmp, 'barrier');
  const home = path.join(tmp, 'codex-home');
  fs.mkdirSync(home, { recursive: true });
  resetBarrierDir(barrierDir);
  touchBarrier(barrierDir, FS_BARRIER.releaseHold);
  const capture = new ModelCaptureServer({
    toolCallPlans: [{ turn: 1, toolName: 'spawn_agent', args: { message: DELEGATE_TASK } }],
  });
  const { openAiBaseUrl } = await capture.start();
  const server = mcpServer(repoRoot, barrierDir);
  fs.writeFileSync(
    path.join(home, 'config.toml'),
    `model = "gpt-5"
model_provider = "mock_provider"
approval_policy = "never"
sandbox_mode = "read-only"

[model_providers.mock_provider]
name = "Mock"
base_url = ${JSON.stringify(openAiBaseUrl)}
wire_api = "responses"
supports_websockets = false

[mcp_servers.watchdog_test]
command = ${JSON.stringify(server.command)}
args = [${(server.args as string[]).map((item) => JSON.stringify(item)).join(', ')}]
cwd = ${JSON.stringify(repoRoot)}

[mcp_servers.watchdog_test.env]
RELIABILITY_BENCH_BARRIER_DIR = ${JSON.stringify(barrierDir)}
RELIABILITY_BENCH_WATCH_REGISTER = "1"
`,
  );
  const started = Date.now();
  const client = await CodexAppServerClient.start({
    codexBin,
    env: childEnv({ extra: { CODEX_HOME: home, NO_COLOR: '1' } }),
    extraArgs: ['-c', 'analytics.enabled=false', '--enable', 'mcp_tool_list_changed'],
  });
  try {
    await client.request('initialize', {
      clientInfo: { name: 'mcp-watchdog-m017', version: '0.6.1' },
      capabilities: { experimentalApi: true },
    });
    client.notify('initialized', {});
    const thread = (await client.request('thread/start', {
      cwd: placeCwd(M017_CWD_PLACEMENT, tmp, repoRoot),
      ephemeral: true,
    })) as {
      thread?: { id?: string };
    };
    const threadId = thread.thread?.id;
    if (!threadId) {
      throw new Error('codex thread/start returned no id');
    }
    await client.request('turn/start', { threadId, input: [{ type: 'text', text: 'turn 1' }] });
    const sawTurn = await waitFor(() => capture.getTurns().length > 0, 30_000);
    const offeredSpawn = capture
      .getTurns()
      .some((turn) => turn.toolNames.some((name) => name.endsWith('spawn_agent')));
    const usedSpawn =
      sawTurn &&
      offeredSpawn &&
      capture.getTurns().some((turn) => turn.plannedResolution === 'forced');
    const seenNotes: string[] = [];
    if (usedSpawn) {
      await waitFor(() => snippetHas(capture.getTurns(), DELEGATE_TASK), 60_000);
      await waitFor(() => {
        seenNotes.push(...client.drainNotifications().map((note) => note.method ?? ''));
        const completedTurns = seenNotes.filter((method) => method === 'turn/completed').length;
        return completedTurns >= 2 || snippetHas(capture.getTurns(), 'subagent_notification');
      }, 90_000);
    }
    const turns = capture.getTurns();
    seenNotes.push(...client.drainNotifications().map((note) => note.method ?? ''));
    const completedTurns = seenNotes.filter((method) => method === 'turn/completed').length;
    const completed =
      usedSpawn &&
      snippetHas(turns, DELEGATE_TASK) &&
      (completedTurns >= 2 || snippetHas(turns, 'subagent_notification'));
    return {
      plannedTool: 'spawn_agent',
      offeredTools: uniqueTools(turns),
      plannedResolution:
        turns.find((turn) => turn.plannedResolution === 'forced')?.plannedResolution ??
        turns[0]?.plannedResolution ??
        'none',
      captureTurns: compactTurns(turns),
      mcpTranscript: [],
      completed,
      verdict: !sawTurn || !offeredSpawn ? 'inconclusive' : completed ? 'completed' : 'failed',
      ms: Date.now() - started,
      cannotRunReason:
        !offeredSpawn && sawTurn ? 'Codex did not offer spawn_agent on this request' : null,
    };
  } catch (error) {
    const turns = capture.getTurns();
    return {
      plannedTool: 'spawn_agent',
      offeredTools: uniqueTools(turns),
      plannedResolution: turns[0]?.plannedResolution ?? 'none',
      captureTurns: compactTurns(turns),
      mcpTranscript: [],
      completed: false,
      verdict: 'failed',
      ms: Date.now() - started,
      cannotRunReason: error instanceof Error ? error.message : 'codex native request failed',
    };
  } finally {
    await client.close();
    await capture.close();
  }
}

async function runAcyclicMode(
  host: 'codex' | 'claude',
  workDir: string,
  doctorReason: string | null,
): Promise<
  Omit<RequestRow, 'id' | 'modeId' | 'index' | 'host' | 'orchestration' | 'model' | 'liveModel'>
> {
  const started = Date.now();
  const capture = new ModelCaptureServer({
    toolCallQueue: [{ toolName: 'gamma', matchSubstring: 'gamma', args: {} }],
  });
  const { baseUrl, openAiBaseUrl } = await capture.start();
  const tmp = fs.mkdtempSync(path.join(workDir, `acyclic-${host}-`));
  const child = spawn(process.env.ACYCLIC_BIN ?? 'acyclic', ['mcp'], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: childEnv({
      extra: {
        ANTHROPIC_BASE_URL: baseUrl,
        ANTHROPIC_API_KEY: 'sk-mock-not-used',
        OPENAI_BASE_URL: openAiBaseUrl,
        NO_COLOR: '1',
      },
    }),
    cwd: tmp,
  }) as ChildProcessWithoutNullStreams;
  const buffer = { text: '' };
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => {
    buffer.text += chunk;
  });
  const transcript: Array<{ method: string; result?: string }> = [];
  try {
    child.stdin.write(
      encode({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2024-11-05',
          capabilities: {},
          clientInfo: { name: 'mcp-watchdog-m017', version: '0.6.1' },
        },
      }),
    );
    await readLine(buffer, 10_000);
    transcript.push({ method: 'initialize' });
    child.stdin.write(encode({ jsonrpc: '2.0', method: 'notifications/initialized' }));
    child.stdin.write(encode({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }));
    const listed = await readLine(buffer, 10_000);
    const tools = ((listed.result as { tools?: Array<{ name?: string }> } | undefined)?.tools ?? [])
      .map((tool) => tool.name ?? '')
      .filter((name) => name.length > 0);
    transcript.push({ method: 'tools/list', result: tools.join(',') });
    const spawnName =
      tools.find(
        (name) => name === 'spawn' || /(^|::)spawn$/.test(name) || name.endsWith('spawn'),
      ) ?? null;
    if (spawnName === null) {
      const turns = capture.getTurns();
      return {
        plannedTool: 'spawn',
        offeredTools: tools,
        plannedResolution: 'none',
        captureTurns: compactTurns(turns),
        mcpTranscript: transcript,
        completed: false,
        verdict: 'cannot-run',
        ms: Date.now() - started,
        cannotRunReason:
          doctorReason ??
          (tools.length === 0
            ? 'Acyclic MCP tools/list returned no tool names on this binary'
            : 'Acyclic tools/list did not offer spawn'),
      };
    }
    child.stdin.write(
      encode({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: spawnName, arguments: { prompt: DELEGATE_TASK, host } },
      }),
    );
    const spawned = await readLine(buffer, 45_000);
    let detail = mcpResultText(spawned);
    transcript.push({ method: 'tools/call', result: detail });
    const waitName =
      tools.find((name) => name === 'wait' || /(^|::)wait$/.test(name) || name.endsWith('wait')) ??
      null;
    if (waitName !== null) {
      child.stdin.write(
        encode({
          jsonrpc: '2.0',
          id: 4,
          method: 'tools/call',
          params: { name: waitName, arguments: {} },
        }),
      );
      try {
        const waited = await readLine(buffer, 45_000);
        const waitDetail = mcpResultText(waited);
        transcript.push({ method: 'tools/call', result: waitDetail });
        detail = `${detail}\n${waitDetail}`;
      } catch (error) {
        transcript.push({
          method: 'tools/call',
          result: error instanceof Error ? error.message : 'wait call failed',
        });
      }
    }
    await waitFor(() => capture.getTurns().length > 0, 5_000);
    const turns = capture.getTurns();
    const lowered = detail.toLowerCase();
    const completed =
      spawned.error === undefined && (lowered.includes('done') || lowered.includes('completed'));
    return {
      plannedTool: spawnName,
      offeredTools: [...tools, ...uniqueTools(turns)],
      plannedResolution: turns[0]?.plannedResolution ?? 'none',
      captureTurns: compactTurns(turns),
      mcpTranscript: transcript,
      completed,
      verdict: completed ? 'completed' : 'failed',
      ms: Date.now() - started,
      cannotRunReason: completed ? null : detail.slice(0, 300),
    };
  } catch (error) {
    return {
      plannedTool: 'spawn',
      offeredTools: [],
      plannedResolution: 'none',
      captureTurns: compactTurns(capture.getTurns()),
      mcpTranscript: transcript,
      completed: false,
      verdict: 'cannot-run',
      ms: Date.now() - started,
      cannotRunReason: error instanceof Error ? error.message : 'acyclic request failed',
    };
  } finally {
    child.stdin.end();
    child.kill('SIGTERM');
    await capture.close();
  }
}

function countVerdict(rows: RequestRow[], verdict: RequestRow['verdict']): number {
  return rows.filter((row) => row.verdict === verdict).length;
}

function countsFromRows(rows: RequestRow[]): Record<string, unknown> {
  const byMode: Record<string, Record<string, number>> = {};
  for (const modeId of M017_MODE_IDS) {
    const modeRows = rows.filter((row) => row.modeId === modeId);
    byMode[modeId] = {
      requests: modeRows.length,
      completed: countVerdict(modeRows, 'completed'),
      failed: countVerdict(modeRows, 'failed'),
      inconclusive: countVerdict(modeRows, 'inconclusive'),
      cannotRun: countVerdict(modeRows, 'cannot-run'),
    };
  }
  return {
    requests: rows.length,
    completed: countVerdict(rows, 'completed'),
    failed: countVerdict(rows, 'failed'),
    inconclusive: countVerdict(rows, 'inconclusive'),
    cannotRun: countVerdict(rows, 'cannot-run'),
    byMode,
  };
}

export async function runPilotM017(repoRoot: string): Promise<Record<string, unknown>> {
  const workDir = syntheticWorkRoot('wd-m017-', repoRoot);
  const claude = await resolveClaudeBinary();
  const codex = await resolveCodexBinary();
  if (claude === null) {
    throw new Error('missing host: claude');
  }
  if (codex === null) {
    throw new Error('missing host: codex');
  }
  const doctor = await readAcyclicDoctor();
  const doctorReason = doctorCannotRun(doctor);
  const requests: RequestRow[] = [];

  for (const mode of M017_MODES) {
    for (let index = 1; index <= M017_REQUESTS_PER_MODE; index += 1) {
      let sample: Omit<
        RequestRow,
        'id' | 'modeId' | 'index' | 'host' | 'orchestration' | 'model' | 'liveModel'
      >;
      if (mode.id === 'claude-native') {
        sample = await runClaudeNative(repoRoot, claude.path, workDir);
      } else if (mode.id === 'codex-native') {
        sample = await runCodexNative(repoRoot, codex.path, workDir);
      } else {
        sample = await runAcyclicMode(mode.host, workDir, doctorReason);
      }
      requests.push({
        id: `${mode.id}-${String(index).padStart(2, '0')}`,
        modeId: mode.id,
        index,
        host: mode.host,
        orchestration: mode.orchestration,
        model: 'capture-server',
        liveModel: false,
        ...sample,
      });
    }
  }

  const packet = {
    workOrder: 'M017',
    machineId: M017_MACHINE_ID,
    generator: M017_GENERATOR,
    metricSource: 'generated',
    label: M017_LABEL,
    model: 'capture-server',
    liveModel: false,
    generalEffectiveness: false,
    claim: M017_CLAIM,
    requestBudget: M017_REQUEST_BUDGET,
    requestsPerMode: M017_REQUESTS_PER_MODE,
    logicalWork: DELEGATE_TASK,
    modes: M017_MODES.map((mode) => ({
      ...mode,
      version: mode.host === 'claude' ? claude.versionText : codex.versionText,
      requests: M017_REQUESTS_PER_MODE,
    })),
    hosts: {
      claude: { path: claude.path, version: claude.versionText },
      codex: { path: codex.path, version: codex.versionText },
    },
    acyclicDoctor: doctor,
    requests,
    counts: countsFromRows(requests),
    notes: [
      'Driven through the capture-server mock model with scripted tool plans.',
      'This packet is a scripted-model pilot, not a live-model conclusion.',
      'A forty-request pilot cannot become a general effectiveness claim.',
    ],
  };
  writeJson(path.join(repoRoot, PACKET_REL), packet);
  return packet;
}

function requestRows(packet: Record<string, unknown>): Record<string, unknown>[] {
  if (!Array.isArray(packet.requests) || packet.requests.length === 0) {
    throw new Error('request rows are missing');
  }
  return packet.requests.filter(isRecord);
}

export function checkM017(repoRoot: string): void {
  const packet = requirePacket(repoRoot, PACKET_REL);
  if (packet.machineId !== M017_MACHINE_ID || packet.generator !== M017_GENERATOR) {
    throw new Error('M017 packet is not a generated Cloud VM result');
  }
  if (packet.metricSource !== 'generated') {
    throw new Error('M017 uses a hand-typed count');
  }
  if (packet.label !== M017_LABEL) {
    throw new Error('M017 packet is labelled as a live-model conclusion');
  }
  if (packet.liveModel === true || packet.model !== 'capture-server') {
    throw new Error('M017 packet is labelled as a live-model conclusion');
  }
  if (
    typeof packet.label === 'string' &&
    /live-model/i.test(packet.label) &&
    packet.label !== M017_LABEL
  ) {
    throw new Error('M017 packet is labelled as a live-model conclusion');
  }
  if (packet.generalEffectiveness === true) {
    throw new Error('M017 packet claims a general effectiveness result');
  }
  const claim = typeof packet.claim === 'string' ? packet.claim : '';
  if (
    /\bgeneral effectiveness\b/i.test(claim) &&
    !/\bnot a general effectiveness\b/i.test(claim) &&
    !/\bcannot become a general effectiveness\b/i.test(claim)
  ) {
    throw new Error('M017 packet claims a general effectiveness result');
  }
  if (!/\bnot a general effectiveness\b/i.test(claim)) {
    throw new Error('M017 packet claims a general effectiveness result');
  }
  if (!Array.isArray(packet.modes) || packet.modes.length !== M017_MODE_IDS.length) {
    throw new Error('mode is missing');
  }
  const modeIds = packet.modes
    .filter(isRecord)
    .map((row) => row.id)
    .filter((id): id is string => typeof id === 'string');
  if (M017_MODE_IDS.some((id) => !modeIds.includes(id))) {
    throw new Error('mode is missing');
  }
  const rows = requestRows(packet);
  if (rows.length !== M017_REQUEST_BUDGET) {
    throw new Error('request rows do not cover the forty-request pilot');
  }
  for (const modeId of M017_MODE_IDS) {
    const modeRows = rows.filter((row) => row.modeId === modeId);
    if (modeRows.length !== M017_REQUESTS_PER_MODE) {
      throw new Error('mode is missing');
    }
    for (const row of modeRows) {
      if (row.model !== 'capture-server' || row.liveModel !== false) {
        throw new Error('M017 packet is labelled as a live-model conclusion');
      }
      if (!Array.isArray(row.captureTurns)) {
        throw new Error('request rows are missing');
      }
    }
  }
  if (!isRecord(packet.counts)) {
    throw new Error('M017 uses a hand-typed count');
  }
  const typedRows = rows.map((row) => ({
    modeId: row.modeId,
    verdict: row.verdict,
  })) as Array<{ modeId: M017ModeId; verdict: RequestRow['verdict'] }>;
  const expected = countsFromRows(
    typedRows.map((row, index) => ({
      id: String(index),
      modeId: row.modeId,
      index,
      host: 'codex',
      orchestration: 'native',
      model: 'capture-server',
      liveModel: false,
      plannedTool: '',
      offeredTools: [],
      plannedResolution: '',
      captureTurns: [],
      mcpTranscript: [],
      completed: row.verdict === 'completed',
      verdict: row.verdict,
      ms: 0,
      cannotRunReason: null,
    })),
  );
  if (
    packet.counts.requests !== expected.requests ||
    packet.counts.completed !== expected.completed
  ) {
    throw new Error('M017 uses a hand-typed count');
  }
  if (
    packet.counts.failed !== expected.failed ||
    packet.counts.inconclusive !== expected.inconclusive ||
    packet.counts.cannotRun !== expected.cannotRun
  ) {
    throw new Error('M017 uses a hand-typed count');
  }
  if (!isRecord(packet.counts.byMode) || !isRecord(expected.byMode)) {
    throw new Error('M017 uses a hand-typed count');
  }
  for (const modeId of M017_MODE_IDS) {
    const left = packet.counts.byMode[modeId];
    const right = expected.byMode[modeId];
    if (!isRecord(left) || !isRecord(right)) {
      throw new Error('M017 uses a hand-typed count');
    }
    for (const key of ['requests', 'completed', 'failed', 'inconclusive', 'cannotRun']) {
      if (left[key] !== right[key]) {
        throw new Error('M017 uses a hand-typed count');
      }
    }
  }
}
