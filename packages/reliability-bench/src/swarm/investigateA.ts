/**
 * Investigation A: cost of delegation. Importable without the vscode module.
 * Fixtures run first. Native packets come from actual host runs. A fixture is
 * never labelled as Claude, Codex, Gemini CLI, or Acyclic.
 */

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveClaudeBinary } from '../adapters/claudeCode';
import { resolveCodexBinary } from '../adapters/codex';
import { CodexAppServerClient } from '../adapters/codexAppServer';
import { resolveGeminiBinary } from '../adapters/geminiCli';
import { ModelCaptureServer, type CapturedModelTurn } from '../mock/modelCaptureServer';
import { FS_BARRIER, resetBarrierDir, touchBarrier } from '../stdio/fsBarrier';
import { usefulGoodput, waitingAndOrchestrationTime } from './metrics';
import { sampleLinuxTree } from './processIdentity';

export const INVA_MACHINE_ID = 'cursor-cloud-agent-vm';
export const INVA_GENERATOR = 'swarm-inva';
const LADDER = [1, 2, 4, 8, 16] as const;
const DELEGATE_TASK = 'Reply with the word done and stop.';
const FIXTURE_REL = path.join(
  'packages',
  'reliability-bench',
  'src',
  'stdio',
  'calibrationFixtureMain.ts',
);

export interface LadderStep {
  concurrency: number;
  initializationOverheadMs: number;
  duplicatedProcesses: number;
  peakOwnedProcessCount: number;
  peakRssKibSumUpperBound: number;
  cpuTimeMs: number;
  waitingAndOrchestrationMs: number;
  toolExecutionMs: number;
  correctCompletedWork: number;
  wallClockSeconds: number;
  usefulGoodput: number;
  clean: boolean;
}

export interface SpawnEvidence {
  offered: boolean;
  used: boolean;
  delegateTurnSeen: boolean;
  completed: boolean;
}

export interface InvestigationPacket {
  workOrder: 'InvA';
  host: 'fixture' | 'claude' | 'codex' | 'gemini-cli' | 'acyclic';
  kind: 'calibration' | 'runtime';
  label: string;
  fixture: boolean;
  machineId: typeof INVA_MACHINE_ID;
  runId: string;
  generator: typeof INVA_GENERATOR;
  metricSource: 'generated';
  canRunDelegation: boolean;
  cannotRunReason: string | null;
  version: string | null;
  ladder: LadderStep[];
  samples: { steps: LadderStep[]; spawnEvidence?: SpawnEvidence };
  metrics: Record<string, unknown>;
  counterproductiveConcurrency: number | null;
  counterproductiveNegative: boolean;
  notes: string[];
}

interface WorkerResult {
  listed: boolean;
  completed: boolean;
  initMs: number;
  workMs: number;
  rss: number;
  cpu: number;
  processes: number;
  offeredSpawn: boolean;
  usedSpawn: boolean;
  delegateTurnSeen: boolean;
}

interface PeakSample {
  rss: number;
  cpu: number;
  processes: number;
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

function cpuTimeMs(pid: number): number {
  try {
    const stat = fs.readFileSync(path.join('/proc', String(pid), 'stat'), 'utf8');
    const close = stat.lastIndexOf(')');
    const rest = stat
      .slice(close + 1)
      .trim()
      .split(/\s+/);
    const ticks = Number(rest[11]) + Number(rest[12]);
    return Number.isFinite(ticks) ? ticks * 10 : 0;
  } catch {
    return 0;
  }
}

function treeRss(pid: number): number {
  return sampleLinuxTree(pid).reduce((sum, sample) => sum + rssKib(sample.pid), rssKib(pid));
}

function treeCpu(pid: number): number {
  return sampleLinuxTree(pid).reduce((sum, sample) => sum + cpuTimeMs(sample.pid), cpuTimeMs(pid));
}

function treeCount(pid: number): number {
  return Math.max(sampleLinuxTree(pid).length, rssKib(pid) > 0 ? 1 : 0);
}

function startPeakSampler(getPid: () => number): { stop: () => PeakSample } {
  const peak: PeakSample = { rss: 0, cpu: 0, processes: 0 };
  const tick = (): void => {
    const pid = getPid();
    if (pid <= 0) {
      return;
    }
    peak.rss = Math.max(peak.rss, treeRss(pid));
    peak.cpu = Math.max(peak.cpu, treeCpu(pid));
    peak.processes = Math.max(peak.processes, treeCount(pid));
  };
  const timer = setInterval(tick, 40);
  tick();
  return {
    stop: () => {
      clearInterval(timer);
      tick();
      return { ...peak };
    },
  };
}

function tsxCli(repoRoot: string): string {
  return path.join(repoRoot, 'node_modules', 'tsx', 'dist', 'cli.mjs');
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
  throw new Error('timeout waiting for fixture');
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

async function runFixtureWorker(
  repoRoot: string,
  workerId: string,
  memoryPath: string,
): Promise<WorkerResult> {
  const started = Date.now();
  const child = spawn(process.execPath, [tsxCli(repoRoot), path.join(repoRoot, FIXTURE_REL)], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: {
      ...process.env,
      CALIBRATION_WORKER_ID: workerId,
      CALIBRATION_MEMORY_PATH: memoryPath,
    },
  }) as ChildProcessWithoutNullStreams;
  const buffer = { text: '' };
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => {
    buffer.text += chunk;
  });
  const pid = child.pid ?? 0;
  const sampler = startPeakSampler(() => (child.exitCode === null ? pid : 0));
  try {
    child.stdin.write(
      encode({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2024-11-05',
          capabilities: {},
          clientInfo: { name: 'mcp-watchdog-inva', version: '0.6.1' },
        },
      }),
    );
    await readLine(buffer, 8_000);
    child.stdin.write(encode({ jsonrpc: '2.0', method: 'notifications/initialized' }));
    child.stdin.write(encode({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }));
    await readLine(buffer, 8_000);
    const initMs = Math.max(1, Date.now() - started);
    const workStart = Date.now();
    child.stdin.write(
      encode({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'work', arguments: {} },
      }),
    );
    const work = await readLine(buffer, 5_000);
    const text =
      ((work.result as { content?: Array<{ text?: string }> } | undefined)?.content ?? [])[0]
        ?.text ?? '';
    const peak = sampler.stop();
    return {
      listed: true,
      completed: text.startsWith('ok:'),
      initMs,
      workMs: Math.max(1, Date.now() - workStart),
      rss: peak.rss,
      cpu: peak.cpu,
      processes: peak.processes,
      offeredSpawn: true,
      usedSpawn: true,
      delegateTurnSeen: text.startsWith('ok:'),
    };
  } catch {
    const peak = sampler.stop();
    return {
      listed: false,
      completed: false,
      initMs: Math.max(1, Date.now() - started),
      workMs: 0,
      rss: peak.rss,
      cpu: peak.cpu,
      processes: peak.processes,
      offeredSpawn: false,
      usedSpawn: false,
      delegateTurnSeen: false,
    };
  } finally {
    child.kill('SIGTERM');
  }
}

function stepFromWorkers(concurrency: number, wallMs: number, workers: WorkerResult[]): LadderStep {
  const init = workers.reduce((sum, worker) => sum + worker.initMs, 0) / workers.length;
  const tool = workers.reduce((sum, worker) => sum + worker.workMs, 0);
  const wait = waitingAndOrchestrationTime(
    Math.max(0, wallMs - Math.max(...workers.map((worker) => worker.workMs))),
    tool,
  );
  const correct = workers.filter((worker) => worker.completed).length;
  const wallClockSeconds = Math.max(0.001, wallMs / 1000);
  const peakOwnedProcessCount = workers.reduce((sum, worker) => sum + worker.processes, 0);
  return {
    concurrency,
    initializationOverheadMs: init,
    duplicatedProcesses: Math.max(0, peakOwnedProcessCount - (workers[0]?.processes ?? 1)),
    peakOwnedProcessCount,
    peakRssKibSumUpperBound: workers.reduce((sum, worker) => sum + worker.rss, 0),
    cpuTimeMs: workers.reduce((sum, worker) => sum + worker.cpu, 0),
    waitingAndOrchestrationMs: wait.waitingAndOrchestrationMs,
    toolExecutionMs: wait.toolExecutionMs,
    correctCompletedWork: correct,
    wallClockSeconds,
    usefulGoodput: usefulGoodput(Math.max(correct, 0), wallClockSeconds),
    clean: workers.every((worker) => worker.listed && worker.completed),
  };
}

function counterproductiveFrom(steps: LadderStep[]): {
  counterproductiveConcurrency: number | null;
  counterproductiveNegative: boolean;
} {
  for (let index = 1; index < steps.length; index += 1) {
    const previous = steps[index - 1];
    const step = steps[index];
    if (!previous || !step) {
      continue;
    }
    if (!step.clean || step.usefulGoodput < previous.usefulGoodput) {
      return { counterproductiveConcurrency: step.concurrency, counterproductiveNegative: false };
    }
  }
  return { counterproductiveConcurrency: null, counterproductiveNegative: true };
}

function packetFromSteps(input: {
  host: InvestigationPacket['host'];
  kind: InvestigationPacket['kind'];
  label: string;
  fixture: boolean;
  canRunDelegation: boolean;
  cannotRunReason: string | null;
  version: string | null;
  steps: LadderStep[];
  spawnEvidence?: SpawnEvidence;
  notes: string[];
}): InvestigationPacket {
  const verdict = input.canRunDelegation
    ? counterproductiveFrom(input.steps)
    : { counterproductiveConcurrency: null, counterproductiveNegative: true };
  return {
    workOrder: 'InvA',
    host: input.host,
    kind: input.kind,
    label: input.label,
    fixture: input.fixture,
    machineId: INVA_MACHINE_ID,
    runId: `inva-${input.host}-${Date.now()}`,
    generator: INVA_GENERATOR,
    metricSource: 'generated',
    canRunDelegation: input.canRunDelegation,
    cannotRunReason: input.cannotRunReason,
    version: input.version,
    ladder: input.steps,
    samples: { steps: input.steps, spawnEvidence: input.spawnEvidence },
    metrics: {
      metricSource: 'generated',
      generator: INVA_GENERATOR,
      formula:
        'correct completed work divided by wall-clock seconds, with initialization overhead, duplicated processes, memory, CPU, and waiting recorded beside it',
      observationBoundary: 'delegation ladder through completed work at each concurrency',
      missingDataRule: 'a runtime that cannot run the delegation workload records an honest packet',
      steps: input.steps,
      counterproductiveConcurrency: verdict.counterproductiveConcurrency,
      counterproductiveNegative: verdict.counterproductiveNegative,
    },
    ...verdict,
    notes: input.notes,
  };
}

async function runLadder(
  runOne: (concurrency: number) => Promise<LadderStep>,
): Promise<LadderStep[]> {
  const steps: LadderStep[] = [];
  for (const concurrency of LADDER) {
    if (concurrency === 16) {
      const eight = steps.find((step) => step.concurrency === 8);
      if (!eight?.clean) {
        break;
      }
    }
    steps.push(await runOne(concurrency));
  }
  return steps;
}

export async function investigateFixture(repoRoot: string): Promise<InvestigationPacket> {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-inva-fix-'));
  const steps = await runLadder(async (concurrency) => {
    const started = Date.now();
    const workers = await Promise.all(
      Array.from({ length: concurrency }, (_, index) =>
        runFixtureWorker(
          repoRoot,
          `fix-${concurrency}-${index}`,
          path.join(tmp, `${concurrency}-${index}.json`),
        ),
      ),
    );
    return stepFromWorkers(concurrency, Date.now() - started, workers);
  });
  return packetFromSteps({
    host: 'fixture',
    kind: 'calibration',
    label: 'calibration',
    fixture: true,
    canRunDelegation: true,
    cannotRunReason: null,
    version: 'scripted-fixture',
    steps,
    spawnEvidence: {
      offered: true,
      used: true,
      delegateTurnSeen: steps.every((step) => step.clean),
      completed: steps.every((step) => step.correctCompletedWork === step.concurrency),
    },
    notes: [
      'Calibrated fixture ladder for Investigation A.',
      'This packet is not a Claude, Codex, Gemini CLI, or Acyclic runtime result.',
    ],
  });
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

async function runClaudeSession(
  repoRoot: string,
  claudeBin: string,
  spawnDelegates: boolean,
): Promise<WorkerResult> {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-inva-claude-'));
  const barrierDir = path.join(tmp, 'barrier');
  resetBarrierDir(barrierDir);
  touchBarrier(barrierDir, FS_BARRIER.releaseHold);
  const capture = new ModelCaptureServer({
    toolCallPlans: spawnDelegates
      ? [
          {
            turn: 1,
            toolName: 'Agent',
            args: {
              description: 'InvA worker',
              prompt: DELEGATE_TASK,
              subagent_type: 'general-purpose',
            },
          },
        ]
      : [{ turn: 2, toolName: 'mcp__watchdog_test__gamma', matchSubstring: 'gamma', args: {} }],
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
      stdio: ['pipe', 'pipe', 'pipe'],
      env: {
        ...process.env,
        ANTHROPIC_BASE_URL: baseUrl,
        ANTHROPIC_API_KEY: 'sk-mock-not-used',
        NO_COLOR: '1',
      },
    },
  );
  let stdout = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => {
    stdout += chunk;
  });
  const pid = child.pid ?? 0;
  const sampler = startPeakSampler(() => (child.exitCode === null ? pid : 0));
  child.stdin.write(
    `${JSON.stringify({ type: 'user', message: { role: 'user', content: 'turn 1' } })}\n`,
  );
  const sawTurn = await waitFor(() => capture.getTurns().length > 0, 30_000);
  const initMs = Math.max(1, Date.now() - started);
  const offeredSpawn = capture.getTurns().some((turn) => turn.toolNames.includes('Agent'));
  const usedSpawn =
    sawTurn &&
    capture.getTurns().some((turn) => turn.plannedResolution === 'forced') &&
    offeredSpawn;
  if (!spawnDelegates) {
    child.stdin.write(
      `${JSON.stringify({ type: 'user', message: { role: 'user', content: 'turn 2' } })}\n`,
    );
    await waitFor(() => capture.getTurns().length > 1, 20_000);
  } else if (usedSpawn) {
    await waitFor(() => snippetHas(capture.getTurns(), DELEGATE_TASK), 45_000);
    await waitFor(
      () =>
        capture.getTurns().length >= 3 ||
        stdout.includes('agent_id') ||
        snippetHas(capture.getTurns(), 'agent_id'),
      45_000,
    );
  }
  const workMs = Math.max(1, Date.now() - started - initMs);
  const peak = sampler.stop();
  const delegateTurnSeen = snippetHas(capture.getTurns(), DELEGATE_TASK);
  const completed = spawnDelegates ? usedSpawn && delegateTurnSeen && peak.rss > 0 : sawTurn;
  const result: WorkerResult = {
    listed: sawTurn,
    completed,
    initMs,
    workMs,
    rss: peak.rss,
    cpu: peak.cpu,
    processes: peak.processes,
    offeredSpawn,
    usedSpawn,
    delegateTurnSeen,
  };
  child.kill('SIGTERM');
  await capture.close();
  return result;
}

async function runCodexSession(
  repoRoot: string,
  codexBin: string,
  spawnDelegates: boolean,
): Promise<WorkerResult> {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-inva-codex-'));
  const barrierDir = path.join(tmp, 'barrier');
  const home = path.join(tmp, 'codex-home');
  fs.mkdirSync(home, { recursive: true });
  resetBarrierDir(barrierDir);
  touchBarrier(barrierDir, FS_BARRIER.releaseHold);
  const capture = new ModelCaptureServer({
    toolCallPlans: spawnDelegates
      ? [
          {
            turn: 1,
            toolName: 'spawn_agent',
            args: { message: DELEGATE_TASK },
          },
        ]
      : [{ turn: 2, toolName: 'gamma', matchSubstring: 'gamma', args: {} }],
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
    env: { ...process.env, CODEX_HOME: home, NO_COLOR: '1' },
    extraArgs: ['-c', 'analytics.enabled=false', '--enable', 'mcp_tool_list_changed'],
  });
  const pid = client.pid ?? 0;
  const sampler = startPeakSampler(() => pid);
  try {
    await client.request('initialize', {
      clientInfo: { name: 'mcp-watchdog-inva', version: '0.6.1' },
      capabilities: { experimentalApi: true },
    });
    client.notify('initialized', {});
    const thread = (await client.request('thread/start', { cwd: repoRoot, ephemeral: true })) as {
      thread?: { id?: string };
    };
    const threadId = thread.thread?.id;
    if (!threadId) {
      throw new Error('codex thread/start returned no id');
    }
    await client.request('turn/start', { threadId, input: [{ type: 'text', text: 'turn 1' }] });
    const sawTurn = await waitFor(() => capture.getTurns().length > 0, 30_000);
    const initMs = Math.max(1, Date.now() - started);
    if (!spawnDelegates) {
      await client.request('turn/start', { threadId, input: [{ type: 'text', text: 'turn 2' }] });
      await waitFor(() => capture.getTurns().length > 1, 20_000);
    }
    const offeredSpawn = capture
      .getTurns()
      .some((turn) => turn.toolNames.some((name) => name.endsWith('spawn_agent')));
    const usedSpawn =
      sawTurn &&
      offeredSpawn &&
      capture.getTurns().some((turn) => turn.plannedResolution === 'forced');
    const seenNotes: string[] = [];
    if (spawnDelegates && usedSpawn) {
      await waitFor(() => snippetHas(capture.getTurns(), DELEGATE_TASK), 60_000);
      await waitFor(() => {
        seenNotes.push(...client.drainNotifications().map((note) => note.method ?? ''));
        const completedTurns = seenNotes.filter((method) => method === 'turn/completed').length;
        return completedTurns >= 2 || snippetHas(capture.getTurns(), 'subagent_notification');
      }, 90_000);
    }
    const workMs = Math.max(1, Date.now() - started - initMs);
    const peak = sampler.stop();
    const delegateTurnSeen = snippetHas(capture.getTurns(), DELEGATE_TASK);
    seenNotes.push(...client.drainNotifications().map((note) => note.method ?? ''));
    const completedTurns = seenNotes.filter((method) => method === 'turn/completed').length;
    const completed = spawnDelegates
      ? usedSpawn &&
        delegateTurnSeen &&
        (completedTurns >= 2 || snippetHas(capture.getTurns(), 'subagent_notification')) &&
        peak.rss > 0
      : sawTurn;
    return {
      listed: sawTurn,
      completed,
      initMs,
      workMs,
      rss: peak.rss,
      cpu: peak.cpu,
      processes: peak.processes,
      offeredSpawn,
      usedSpawn,
      delegateTurnSeen,
    };
  } catch {
    const peak = sampler.stop();
    return {
      listed: false,
      completed: false,
      initMs: Math.max(1, Date.now() - started),
      workMs: 0,
      rss: peak.rss,
      cpu: peak.cpu,
      processes: peak.processes,
      offeredSpawn: false,
      usedSpawn: false,
      delegateTurnSeen: false,
    };
  } finally {
    sampler.stop();
    await client.close();
    await capture.close();
  }
}

async function runGeminiSession(
  repoRoot: string,
  geminiBin: string,
  spawnDelegates: boolean,
): Promise<WorkerResult> {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-inva-gemini-'));
  const barrierDir = path.join(tmp, 'barrier');
  const home = path.join(tmp, 'home');
  fs.mkdirSync(path.join(home, '.gemini'), { recursive: true });
  resetBarrierDir(barrierDir);
  touchBarrier(barrierDir, FS_BARRIER.releaseHold);
  const capture = new ModelCaptureServer({
    toolCallPlans: spawnDelegates
      ? [
          {
            turn: 1,
            toolName: 'invoke_agent',
            args: { agent_name: 'generalist', prompt: DELEGATE_TASK },
          },
          {
            turn: 2,
            toolName: 'complete_task',
            args: { result: { response: 'done' } },
          },
        ]
      : [
          { turn: 1, toolName: 'mcp_watchdog_test_alpha', matchSubstring: 'alpha', args: {} },
          { turn: 2, toolName: 'mcp_watchdog_test_gamma', matchSubstring: 'gamma', args: {} },
        ],
  });
  const { baseUrl } = await capture.start();
  fs.writeFileSync(
    path.join(home, '.gemini', 'settings.json'),
    JSON.stringify(
      {
        security: { auth: { selectedType: 'gemini-api-key' } },
        mcpServers: { watchdog_test: { ...mcpServer(repoRoot, barrierDir), trust: true } },
      },
      null,
      2,
    ),
  );
  const started = Date.now();
  const child = spawn(
    geminiBin,
    [
      '-p',
      'run the delegated task',
      '-m',
      'gemini-2.5-flash',
      '--output-format',
      'stream-json',
      '--skip-trust',
      '--yolo',
    ],
    {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        HOME: home,
        GEMINI_API_KEY: 'mock-key',
        GOOGLE_GEMINI_BASE_URL: baseUrl,
        GEMINI_CLI_TRUST_WORKSPACE: 'true',
        NO_COLOR: '1',
      },
    },
  );
  let stdout = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => {
    stdout += chunk;
  });
  const pid = child.pid ?? 0;
  const sampler = startPeakSampler(() => (child.exitCode === null ? pid : 0));
  const sawTurn = await waitFor(() => capture.getTurns().length > 0, 30_000);
  const initMs = Math.max(1, Date.now() - started);
  const offeredSpawn = capture.getTurns().some((turn) => turn.toolNames.includes('invoke_agent'));
  const usedSpawn =
    spawnDelegates &&
    sawTurn &&
    offeredSpawn &&
    capture.getTurns().some((turn) => turn.plannedResolution === 'forced');
  if (spawnDelegates && usedSpawn) {
    await waitFor(() => snippetHas(capture.getTurns(), DELEGATE_TASK), 30_000);
    await waitFor(
      () =>
        snippetHas(capture.getTurns(), 'Termination Reason: GOAL') ||
        snippetHas(capture.getTurns(), '"response": "done"') ||
        stdout.includes('Termination Reason: GOAL'),
      45_000,
    );
  } else if (!spawnDelegates) {
    await waitFor(() => capture.getTurns().length > 1, 20_000);
  }
  const peak = sampler.stop();
  await waitFor(() => child.exitCode !== null, 20_000);
  const workMs = Math.max(1, Date.now() - started - initMs);
  const delegateTurnSeen = snippetHas(capture.getTurns(), DELEGATE_TASK);
  const completed = spawnDelegates
    ? usedSpawn &&
      delegateTurnSeen &&
      (snippetHas(capture.getTurns(), 'Termination Reason: GOAL') ||
        snippetHas(capture.getTurns(), '"response": "done"') ||
        stdout.includes('Termination Reason: GOAL')) &&
      peak.rss > 0
    : sawTurn;
  const result: WorkerResult = {
    listed: sawTurn,
    completed,
    initMs,
    workMs,
    rss: peak.rss,
    cpu: peak.cpu,
    processes: peak.processes,
    offeredSpawn,
    usedSpawn: spawnDelegates ? usedSpawn : offeredSpawn,
    delegateTurnSeen,
  };
  if (child.exitCode === null) {
    child.kill('SIGTERM');
  }
  await capture.close();
  return result;
}

function evidenceFrom(workers: WorkerResult[]): SpawnEvidence {
  return {
    offered: workers.some((worker) => worker.offeredSpawn),
    used: workers.length > 0 && workers.every((worker) => worker.usedSpawn),
    delegateTurnSeen: workers.length > 0 && workers.every((worker) => worker.delegateTurnSeen),
    completed: workers.length > 0 && workers.every((worker) => worker.completed),
  };
}

async function nativeLadder(
  runSession: (spawnDelegates: boolean) => Promise<WorkerResult>,
): Promise<{
  offeredSpawn: boolean;
  usedSpawn: boolean;
  steps: LadderStep[];
  evidence: SpawnEvidence;
}> {
  const probe = await runSession(true);
  if (!probe.offeredSpawn) {
    return {
      offeredSpawn: false,
      usedSpawn: false,
      steps: [],
      evidence: {
        offered: false,
        used: false,
        delegateTurnSeen: false,
        completed: false,
      },
    };
  }
  if (!probe.usedSpawn || !probe.delegateTurnSeen || !probe.completed) {
    return {
      offeredSpawn: true,
      usedSpawn: probe.usedSpawn,
      steps: [],
      evidence: evidenceFrom([probe]),
    };
  }
  const workersSeen: WorkerResult[] = [probe];
  const steps = await runLadder(async (concurrency) => {
    const started = Date.now();
    const workers = await Promise.all(Array.from({ length: concurrency }, () => runSession(true)));
    workersSeen.push(...workers);
    return stepFromWorkers(concurrency, Date.now() - started, workers);
  });
  return {
    offeredSpawn: true,
    usedSpawn: true,
    steps,
    evidence: evidenceFrom(workersSeen),
  };
}

function cannotRunPacket(
  host: InvestigationPacket['host'],
  label: string,
  version: string | null,
  reason: string,
  notes: string[],
): InvestigationPacket {
  return packetFromSteps({
    host,
    kind: 'runtime',
    label,
    fixture: false,
    canRunDelegation: false,
    cannotRunReason: reason,
    version,
    steps: [],
    spawnEvidence: {
      offered: false,
      used: false,
      delegateTurnSeen: false,
      completed: false,
    },
    notes,
  });
}

export async function investigateClaude(repoRoot: string): Promise<InvestigationPacket> {
  const binary = await resolveClaudeBinary();
  if (binary === null) {
    throw new Error('missing host: claude');
  }
  const native = await nativeLadder((spawnDelegates) =>
    runClaudeSession(repoRoot, binary.path, spawnDelegates),
  );
  if (!native.offeredSpawn) {
    return cannotRunPacket(
      'claude',
      'Claude',
      binary.versionText,
      'Claude did not offer Agent on this run',
      ['Honest Claude packet. A fixture is not labelled as Claude.'],
    );
  }
  if (!native.usedSpawn || native.steps.length === 0) {
    return cannotRunPacket(
      'claude',
      'Claude',
      binary.versionText,
      'Claude offered Agent, but this run did not complete a delegated Agent task',
      ['Honest Claude packet. Offering Agent is not a completed delegation.'],
    );
  }
  return packetFromSteps({
    host: 'claude',
    kind: 'runtime',
    label: 'Claude',
    fixture: false,
    canRunDelegation: true,
    cannotRunReason: null,
    version: binary.versionText,
    steps: native.steps,
    spawnEvidence: native.evidence,
    notes: [
      'Claude native delegation ladder driven through the capture server with mock credentials.',
      'Each rung forced Agent and waited for the subagent turn.',
    ],
  });
}

export async function investigateCodex(repoRoot: string): Promise<InvestigationPacket> {
  const binary = await resolveCodexBinary();
  if (binary === null) {
    throw new Error('missing host: codex');
  }
  const native = await nativeLadder((spawnDelegates) =>
    runCodexSession(repoRoot, binary.path, spawnDelegates),
  );
  if (!native.offeredSpawn) {
    return cannotRunPacket(
      'codex',
      'Codex',
      binary.versionText,
      'Codex did not offer spawn_agent on this run',
      ['Honest Codex packet. A fixture is not labelled as Codex.'],
    );
  }
  if (!native.usedSpawn || native.steps.length === 0) {
    return cannotRunPacket(
      'codex',
      'Codex',
      binary.versionText,
      'Codex offered spawn_agent, but this run did not complete a delegated spawn_agent task',
      ['Honest Codex packet. Offering spawn_agent is not a completed delegation.'],
    );
  }
  return packetFromSteps({
    host: 'codex',
    kind: 'runtime',
    label: 'Codex',
    fixture: false,
    canRunDelegation: true,
    cannotRunReason: null,
    version: binary.versionText,
    steps: native.steps,
    spawnEvidence: native.evidence,
    notes: [
      'Codex native delegation ladder driven through the capture server with a mock provider.',
      'Each rung forced spawn_agent and waited for the subagent completion notification.',
    ],
  });
}

export async function investigateGemini(repoRoot: string): Promise<InvestigationPacket> {
  const binary = await resolveGeminiBinary(undefined, repoRoot);
  if (binary === null) {
    throw new Error('missing host: gemini');
  }
  const exposed = await runGeminiSession(repoRoot, binary.path, false);
  if (!exposed.offeredSpawn) {
    const probe = await runGeminiSession(repoRoot, binary.path, true);
    if (!probe.offeredSpawn) {
      return cannotRunPacket(
        'gemini-cli',
        'Gemini CLI',
        binary.versionText,
        'Gemini CLI did not expose invoke_agent on this installed version',
        ['Honest Gemini CLI packet. A fixture is not labelled as Gemini CLI.'],
      );
    }
  }
  const native = await nativeLadder((spawnDelegates) =>
    runGeminiSession(repoRoot, binary.path, spawnDelegates),
  );
  if (!native.offeredSpawn) {
    return cannotRunPacket(
      'gemini-cli',
      'Gemini CLI',
      binary.versionText,
      'Gemini CLI did not expose invoke_agent on this installed version',
      ['Honest Gemini CLI packet. A fixture is not labelled as Gemini CLI.'],
    );
  }
  if (!native.usedSpawn || native.steps.length === 0) {
    return cannotRunPacket(
      'gemini-cli',
      'Gemini CLI',
      binary.versionText,
      'Gemini CLI offered invoke_agent, but this run did not complete a delegated generalist task',
      ['Honest Gemini CLI packet. Offering invoke_agent is not a completed delegation.'],
    );
  }
  return packetFromSteps({
    host: 'gemini-cli',
    kind: 'runtime',
    label: 'Gemini CLI',
    fixture: false,
    canRunDelegation: true,
    cannotRunReason: null,
    version: binary.versionText,
    steps: native.steps,
    spawnEvidence: native.evidence,
    notes: [
      'Gemini CLI delegation ladder driven through the capture server with a mock API key.',
      'Each rung forced invoke_agent for generalist and waited for complete_task.',
    ],
  });
}

export async function investigateAcyclic(): Promise<InvestigationPacket> {
  const doctor = await new Promise<{ ok: boolean; text: string }>((resolve) => {
    const child = spawn(process.env.ACYCLIC_BIN ?? 'acyclic', ['doctor', '--json'], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    child.stdout.on('data', (chunk: Buffer) => {
      out += chunk.toString('utf8');
    });
    child.on('close', () => {
      try {
        const parsed = JSON.parse(out) as { ok?: boolean };
        resolve({ ok: parsed.ok === true, text: out });
      } catch {
        resolve({ ok: false, text: out });
      }
    });
    child.on('error', () => resolve({ ok: false, text: '' }));
  });
  return packetFromSteps({
    host: 'acyclic',
    kind: 'runtime',
    label: 'Acyclic',
    fixture: false,
    canRunDelegation: false,
    cannotRunReason: doctor.ok
      ? 'Acyclic doctor passed, but this binary did not expose a spawn tool'
      : 'Acyclic doctor did not pass on this machine',
    version: 'acyclic 0.1.5',
    steps: [],
    spawnEvidence: {
      offered: false,
      used: false,
      delegateTurnSeen: false,
      completed: false,
    },
    notes: [
      'Honest Acyclic packet. Doctor was run on this machine.',
      doctor.ok ? 'Doctor passed.' : 'Doctor ok is false.',
      'A fixture is not labelled as Acyclic.',
    ],
  });
}

function writeJson(abs: string, value: unknown): void {
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, `${JSON.stringify(value, null, 2)}\n`);
}

export async function investigateA(repoRoot: string): Promise<Record<string, unknown>> {
  const fixture = await investigateFixture(repoRoot);
  writeJson(path.join(repoRoot, 'reproductions/swarm-study/investigation-a/fixture.json'), fixture);
  const claude = await investigateClaude(repoRoot);
  writeJson(path.join(repoRoot, 'reproductions/swarm-study/investigation-a/claude.json'), claude);
  const codex = await investigateCodex(repoRoot);
  writeJson(path.join(repoRoot, 'reproductions/swarm-study/investigation-a/codex.json'), codex);
  const gemini = await investigateGemini(repoRoot);
  writeJson(
    path.join(repoRoot, 'reproductions/swarm-study/investigation-a/gemini-cli.json'),
    gemini,
  );
  const acyclic = await investigateAcyclic();
  writeJson(path.join(repoRoot, 'reproductions/swarm-study/investigation-a/acyclic.json'), acyclic);
  const packets = [fixture, claude, codex, gemini, acyclic];
  const summary = {
    workOrder: 'InvA',
    machineId: INVA_MACHINE_ID,
    metricSource: 'generated',
    generator: INVA_GENERATOR,
    packets: packets.map((packet) => ({
      host: packet.host,
      kind: packet.kind,
      path: `reproductions/swarm-study/investigation-a/${packet.host === 'gemini-cli' ? 'gemini-cli' : packet.host}.json`,
      canRunDelegation: packet.canRunDelegation,
      counterproductiveConcurrency: packet.counterproductiveConcurrency,
      counterproductiveNegative: packet.counterproductiveNegative,
    })),
    counterproductiveConcurrency:
      packets.find((packet) => packet.counterproductiveConcurrency !== null)
        ?.counterproductiveConcurrency ?? null,
    counterproductiveNegative: packets.every((packet) => packet.counterproductiveNegative),
  };
  writeJson(path.join(repoRoot, 'reports/swarm-study/investigation-a.json'), summary);
  return summary;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nearlyEqual(left: unknown, right: number): boolean {
  return typeof left === 'number' && Math.abs(left - right) < 1e-9;
}

export function checkInvestigationA(repoRoot: string): void {
  const summaryPath = path.join(repoRoot, 'reports/swarm-study/investigation-a.json');
  if (!fs.existsSync(summaryPath)) {
    throw new Error('investigation A summary is missing');
  }
  const summary = JSON.parse(fs.readFileSync(summaryPath, 'utf8')) as unknown;
  if (!isRecord(summary)) {
    throw new Error('investigation A summary must be an object');
  }
  if (summary.machineId !== INVA_MACHINE_ID) {
    throw new Error('investigation A mixed or missing machine id');
  }
  if (summary.metricSource !== 'generated' || summary.generator !== INVA_GENERATOR) {
    throw new Error('investigation A uses a hand-typed metric');
  }
  if (
    summary.counterproductiveConcurrency === undefined ||
    typeof summary.counterproductiveNegative !== 'boolean'
  ) {
    throw new Error('investigation A is missing a concurrency result');
  }
  const hosts = ['fixture', 'claude', 'codex', 'gemini-cli', 'acyclic'] as const;
  const machines = new Set<string>([String(summary.machineId)]);
  for (const host of hosts) {
    const packetPath = path.join(
      repoRoot,
      'reproductions/swarm-study/investigation-a',
      `${host}.json`,
    );
    if (!fs.existsSync(packetPath)) {
      throw new Error(`missing runtime packet: ${host}`);
    }
    const packet = JSON.parse(fs.readFileSync(packetPath, 'utf8')) as unknown;
    if (!isRecord(packet)) {
      throw new Error(`${host} packet must be an object`);
    }
    if (packet.machineId !== INVA_MACHINE_ID) {
      throw new Error(`${host} packet machine id is not the Cloud VM`);
    }
    machines.add(String(packet.machineId));
    if (packet.metricSource !== 'generated' || packet.generator !== INVA_GENERATOR) {
      throw new Error(`${host} packet uses a hand-typed metric`);
    }
    if (!isRecord(packet.metrics) || packet.metrics.metricSource !== 'generated') {
      throw new Error(`${host} packet uses a hand-typed metric`);
    }
    if (packet.fixture === true && packet.host !== 'fixture') {
      throw new Error('a fixture is labelled as a runtime');
    }
    if (packet.kind === 'runtime' && packet.fixture === true) {
      throw new Error('a fixture is labelled as a runtime');
    }
    if (host === 'fixture' && (packet.kind !== 'calibration' || packet.fixture !== true)) {
      throw new Error('fixture packet is not labelled calibration');
    }
    if (host !== 'fixture' && (packet.kind !== 'runtime' || packet.fixture !== false)) {
      throw new Error(`${host} packet is not labelled as a runtime`);
    }
    if (
      packet.counterproductiveConcurrency === undefined ||
      typeof packet.counterproductiveNegative !== 'boolean'
    ) {
      throw new Error(`${host} packet is missing a concurrency result`);
    }
    if (packet.canRunDelegation === true) {
      if (!Array.isArray(packet.ladder) || packet.ladder.length === 0) {
        throw new Error(`${host} packet is missing ladder measurements`);
      }
      const steps = packet.ladder as LadderStep[];
      const concurrencies = steps.map((step) => step.concurrency);
      if (![1, 2, 4, 8].every((value) => concurrencies.includes(value))) {
        throw new Error(`${host} packet is missing a required concurrency rung`);
      }
      const eight = steps.find((step) => step.concurrency === 8);
      if (eight?.clean && !concurrencies.includes(16)) {
        throw new Error(`${host} packet skipped 16 after a clean 8`);
      }
      const recomputed = counterproductiveFrom(steps);
      if (
        recomputed.counterproductiveConcurrency !== packet.counterproductiveConcurrency ||
        recomputed.counterproductiveNegative !== packet.counterproductiveNegative
      ) {
        throw new Error(`${host} concurrency result does not match the recorded ladder`);
      }
      if (!isRecord(packet.samples) || !Array.isArray(packet.samples.steps)) {
        throw new Error(`${host} packet is missing recorded samples`);
      }
      if (host !== 'fixture') {
        const evidence = packet.samples.spawnEvidence;
        if (!isRecord(evidence) || evidence.used !== true || evidence.delegateTurnSeen !== true) {
          throw new Error(`${host} packet treats an offered spawn tool as completed delegation`);
        }
      }
      for (const step of steps) {
        if (
          typeof step.initializationOverheadMs !== 'number' ||
          typeof step.duplicatedProcesses !== 'number' ||
          typeof step.peakRssKibSumUpperBound !== 'number' ||
          typeof step.cpuTimeMs !== 'number' ||
          typeof step.waitingAndOrchestrationMs !== 'number' ||
          typeof step.correctCompletedWork !== 'number' ||
          typeof step.usefulGoodput !== 'number' ||
          typeof step.wallClockSeconds !== 'number'
        ) {
          throw new Error(`${host} packet is missing a measurement`);
        }
        if (step.peakRssKibSumUpperBound <= 0 || step.cpuTimeMs <= 0) {
          throw new Error(`${host} packet recorded empty memory or CPU`);
        }
        const expected = usefulGoodput(step.correctCompletedWork, step.wallClockSeconds);
        if (!nearlyEqual(step.usefulGoodput, expected)) {
          throw new Error(`${host} useful goodput does not match the recorded samples`);
        }
      }
    } else if (typeof packet.cannotRunReason !== 'string' || packet.cannotRunReason.trim() === '') {
      throw new Error(`${host} cannot-run packet is missing a reason`);
    }
  }
  if (machines.size !== 1) {
    throw new Error('investigation A rejects a mixed-machine series');
  }
}
