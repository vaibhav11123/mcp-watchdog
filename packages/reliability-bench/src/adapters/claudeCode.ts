/**
 * Real Anthropic Claude Code CLI adapter (`claude --print --input-format stream-json`).
 * Drives real headless Claude Code sessions against a zero-spend Anthropic
 * Messages API capture server (`ToolExposureSurface=direct`) and our stdio
 * FS-barrier aggregator (directly or behind Watchdog's CatalogGuard proxy).
 */

import { spawn } from 'node:child_process';
import { access } from 'node:fs/promises';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { constants as fsConstants } from 'node:fs';
import { childEnv } from '../hygiene/childEnv';
import { ModelCaptureServer } from '../mock/modelCaptureServer';
import type { GuardMode } from '../policies/catalogGuardProxy';
import { ScheduleRecorder, type RecordedSchedule } from '../schedule';
import { FS_BARRIER, resetBarrierDir, touchBarrier, waitForBarrier } from '../stdio/fsBarrier';
import {
  collectRunProvenance,
  extractInitializeRecordFromJsonl,
  type RunProvenance,
} from '../provenance';

export interface ClaudeBinaryInfo {
  path: string;
  versionText: string;
}

export interface ClaudeScenarioOptions {
  claudeBin?: string;
  scenario: 'B' | 'C' | 'D' | 'E' | 'mid_tool_use';
  guardMode?: GuardMode;
  useBare?: boolean;
  /** When true, Turn 1 mock model invokes `gamma` and verifies live MCP tools/call round-trip. */
  invokeGamma?: boolean;
  repoRoot?: string;
  seed?: number;
}

export interface ClaudeScenarioResult {
  client: 'claude-code';
  versionText: string;
  binaryPath: string;
  scenario: 'B' | 'C' | 'D' | 'E' | 'mid_tool_use';
  guardMode: GuardMode | 'none';
  observationMethod: 'anthropic_messages_api+stream_json_init';
  observedModelFacing: boolean;
  reachAck: {
    listStarted: boolean;
    registered: boolean;
    released: boolean;
    deltaRegistered?: boolean;
    removedBeta?: boolean;
  };
  systemInitTools: string[][];
  turn1ModelTools: string[];
  turn1AllTools: string[];
  offeredTools: string[];
  turn2ModelTools: string[];
  allTurns: Array<{ turn: number; mcpToolNames: string[] }>;
  toolsListRpcCount: number;
  gammaInModelTurn1: boolean;
  gammaInModelTurn2: boolean;
  gammaInvokedLive: boolean;
  verdict: 'PASS' | 'FAIL' | 'INCONCLUSIVE' | 'HARNESS_ERROR';
  classification?:
    | 'implementation_defect'
    | 'product_limitation'
    | 'target_behaved_correctly'
    | 'inconclusive';
  schedule: RecordedSchedule;
  aggregatorLog: string;
  guardLog: string;
  notes: string[];
  provenance?: RunProvenance;
}

async function isExecutable(p: string): Promise<boolean> {
  try {
    await access(p, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function runVersion(cmd: string): Promise<{ code: number; out: string }> {
  return new Promise((resolve) => {
    const child = spawn(cmd, ['--version'], { stdio: ['ignore', 'pipe', 'pipe'], env: childEnv() });
    let out = '';
    child.stdout.on('data', (c: Buffer) => {
      out += c.toString('utf8');
    });
    child.stderr.on('data', (c: Buffer) => {
      out += c.toString('utf8');
    });
    child.on('close', (code) => resolve({ code: code ?? 1, out: out.trim() }));
    child.on('error', () => resolve({ code: 127, out: '' }));
  });
}

export async function resolveClaudeBinary(
  preferredPath?: string,
): Promise<ClaudeBinaryInfo | null> {
  const candidates = [
    preferredPath,
    process.env.CLAUDE_BIN,
    path.join(os.homedir(), '.local', 'bin', 'claude'),
    'claude',
  ].filter((x): x is string => typeof x === 'string' && x.length > 0);

  for (const candidate of candidates) {
    if (candidate !== 'claude' && !(await isExecutable(candidate))) continue;
    const ver = await runVersion(candidate);
    if (ver.code !== 0) continue;
    return {
      path: candidate,
      versionText: ver.out || 'unknown',
    };
  }
  return null;
}

export async function runClaudeCodeScenario(
  opts: ClaudeScenarioOptions,
): Promise<ClaudeScenarioResult> {
  const repoRoot = opts.repoRoot ?? process.cwd();
  const seed = opts.seed ?? 1;
  const guardMode: GuardMode | 'none' = opts.guardMode ?? 'none';
  const binary = await resolveClaudeBinary(opts.claudeBin);
  if (!binary) {
    throw new Error('Claude Code binary not found (tried CLAUDE_BIN, ~/.local/bin/claude, claude)');
  }

  const tsxCli = path.join(repoRoot, 'node_modules/tsx/dist/cli.mjs');
  const aggEntry = path.join(
    repoRoot,
    'packages/reliability-bench/src/stdio/barrierAggregatorMain.ts',
  );
  const proxyEntry = path.join(
    repoRoot,
    'packages/reliability-bench/src/stdio/catalogGuardProxyMain.ts',
  );

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-claude-'));
  const barrierDir = path.join(tmpDir, 'barrier');
  resetBarrierDir(barrierDir);
  if (opts.scenario !== 'B') {
    touchBarrier(barrierDir, FS_BARRIER.releaseHold);
  }
  if (opts.scenario === 'D') {
    touchBarrier(barrierDir, FS_BARRIER.holdList2);
  }

  const guardLogPath = path.join(tmpDir, 'guard.log');
  const capture = new ModelCaptureServer({
    toolCallPlans:
      opts.scenario === 'mid_tool_use'
        ? [{ turn: 1, toolName: 'mcp__watchdog_test__alpha', matchSubstring: 'alpha', args: {} }]
        : opts.invokeGamma
          ? [{ turn: 2, toolName: 'mcp__watchdog_test__gamma', matchSubstring: 'gamma', args: {} }]
          : undefined,
    onTurnRequest: async (turn) => {
      if (opts.scenario === 'mid_tool_use' && turn === 1) {
        recorder.signal(FS_BARRIER.register);
        touchBarrier(barrierDir, FS_BARRIER.register);
      }
    },
  });
  const { baseUrl } = await capture.start();

  const recorder = new ScheduleRecorder(seed, `claude-${opts.scenario}`, 'claude-code');
  const notes: string[] = [];
  const reachAck: ClaudeScenarioResult['reachAck'] = {
    listStarted: false,
    registered: false,
    released: false,
  };
  const systemInitTools: string[][] = [];

  try {
    const aggEnv = {
      RELIABILITY_BENCH_BARRIER_DIR: barrierDir,
      RELIABILITY_BENCH_WATCH_REGISTER:
        opts.scenario === 'C' || opts.scenario === 'D' || opts.scenario === 'E' ? '1' : '0',
    };
    const mcpEntry =
      guardMode === 'none'
        ? {
            command: process.execPath,
            args: [tsxCli, aggEntry],
            cwd: repoRoot,
            env: aggEnv,
          }
        : {
            command: process.execPath,
            args: [tsxCli, proxyEntry],
            cwd: repoRoot,
            env: {
              RELIABILITY_BENCH_UPSTREAM_CMD: process.execPath,
              RELIABILITY_BENCH_UPSTREAM_ARGS_JSON: JSON.stringify([tsxCli, aggEntry]),
              RELIABILITY_BENCH_UPSTREAM_CWD: repoRoot,
              RELIABILITY_BENCH_UPSTREAM_ENV_JSON: JSON.stringify(aggEnv),
              RELIABILITY_BENCH_GUARD_MODE: guardMode,
              RELIABILITY_BENCH_GUARD_LOG: guardLogPath,
            },
          };

    const mcpCfgPath = path.join(tmpDir, 'mcp.json');
    fs.writeFileSync(
      mcpCfgPath,
      JSON.stringify({ mcpServers: { watchdog_test: mcpEntry } }, null, 2),
      'utf8',
    );

    const cliArgs = [
      ...(opts.useBare !== false ? ['--bare'] : []),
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
    ];

    const child = spawn(binary.path, cliArgs, {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: childEnv({
        extra: {
          ANTHROPIC_BASE_URL: baseUrl,
          ANTHROPIC_API_KEY: 'sk-mock-not-used',
          NO_COLOR: '1',
        },
      }),
    });

    const parsedEvents: Array<Record<string, unknown>> = [];
    const rl = readline.createInterface({ input: child.stdout });
    rl.on('line', (line) => {
      if (!line.trim()) return;
      try {
        const parsed = JSON.parse(line) as Record<string, unknown>;
        parsedEvents.push(parsed);
        if (parsed.type === 'system' && Array.isArray(parsed.tools)) {
          systemInitTools.push(
            parsed.tools
              .filter((t): t is string => typeof t === 'string' && t.includes('watchdog_test'))
              .sort(),
          );
        }
      } catch {
        /* ignore non-JSON stdout */
      }
    });

    let stderr = '';
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });

    const waitResultsCount = async (count: number, timeoutMs = 15_000): Promise<boolean> => {
      const t0 = Date.now();
      while (Date.now() - t0 < timeoutMs) {
        if (parsedEvents.filter((e) => e.type === 'result').length >= count) return true;
        await new Promise((r) => setTimeout(r, 100));
      }
      return false;
    };

    try {
      child.stdin.write(
        `${JSON.stringify({ type: 'user', message: { role: 'user', content: 'turn 1' } })}\n`,
      );

      if (opts.scenario === 'B') {
        recorder.wait(FS_BARRIER.listStarted);
        const listRes = await waitForBarrier(barrierDir, FS_BARRIER.listStarted, 20_000);
        if (listRes === 'signaled') {
          reachAck.listStarted = true;
          recorder.signal(FS_BARRIER.listStarted);
          recorder.signal(FS_BARRIER.register);
          touchBarrier(barrierDir, FS_BARRIER.register);
          const regRes = await waitForBarrier(barrierDir, FS_BARRIER.registeredAck, 5_000);
          reachAck.registered = regRes === 'signaled';
          if (reachAck.registered) recorder.signal(FS_BARRIER.registeredAck);
          await new Promise((r) => setTimeout(r, 600));
          recorder.signal(FS_BARRIER.releaseHold);
          touchBarrier(barrierDir, FS_BARRIER.releaseHold);
          reachAck.released = true;
        }
      } else {
        const listRes = await waitForBarrier(barrierDir, FS_BARRIER.listStarted, 20_000);
        reachAck.listStarted = listRes === 'signaled';
        reachAck.released = true;
      }

      await waitResultsCount(1, 15_000);

      if (opts.scenario === 'C') {
        recorder.signal(FS_BARRIER.register);
        touchBarrier(barrierDir, FS_BARRIER.register);
        const regRes = await waitForBarrier(barrierDir, FS_BARRIER.registeredAck, 5_000);
        reachAck.registered = regRes === 'signaled';
        if (reachAck.registered) recorder.signal(FS_BARRIER.registeredAck);
        await new Promise((r) => setTimeout(r, 1_000));
      } else if (opts.scenario === 'D') {
        recorder.signal(FS_BARRIER.register);
        touchBarrier(barrierDir, FS_BARRIER.register);
        const regRes = await waitForBarrier(barrierDir, FS_BARRIER.registeredAck, 5_000);
        reachAck.registered = regRes === 'signaled';
        if (reachAck.registered) recorder.signal(FS_BARRIER.registeredAck);
        const sawL2 = await waitForBarrier(barrierDir, FS_BARRIER.list2Started, 6_000);
        if (sawL2 === 'signaled') {
          recorder.signal(FS_BARRIER.list2Started);
          recorder.signal(FS_BARRIER.registerDelta);
          touchBarrier(barrierDir, FS_BARRIER.registerDelta);
          const dAck = await waitForBarrier(barrierDir, FS_BARRIER.deltaRegisteredAck, 5_000);
          reachAck.deltaRegistered = dAck === 'signaled';
          await new Promise((r) => setTimeout(r, 400));
          recorder.signal(FS_BARRIER.releaseHold2);
          touchBarrier(barrierDir, FS_BARRIER.releaseHold2);
        } else {
          touchBarrier(barrierDir, FS_BARRIER.releaseHold2);
        }
        // Claude Code debounces subsequent refreshes by ~1.0s; wait 2.0s before Turn 2.
        await new Promise((r) => setTimeout(r, 2_000));
      } else if (opts.scenario === 'E') {
        recorder.signal(FS_BARRIER.removeBeta);
        touchBarrier(barrierDir, FS_BARRIER.removeBeta);
        const remRes = await waitForBarrier(barrierDir, FS_BARRIER.removedBetaAck, 5_000);
        reachAck.removedBeta = remRes === 'signaled';
        reachAck.registered = reachAck.removedBeta;
        await new Promise((r) => setTimeout(r, 2_000));
      } else if (opts.scenario === 'mid_tool_use') {
        const regRes = await waitForBarrier(barrierDir, FS_BARRIER.registeredAck, 5_000);
        reachAck.registered = regRes === 'signaled';
        if (reachAck.registered) recorder.signal(FS_BARRIER.registeredAck);
        await new Promise((r) => setTimeout(r, 1_500));
      }

      if (opts.scenario !== 'mid_tool_use') {
        child.stdin.write(
          `${JSON.stringify({ type: 'user', message: { role: 'user', content: 'turn 2' } })}\n`,
        );
        await waitResultsCount(2, 25_000);
      } else {
        // Send second user message too so we see both continuation and next turn.
        child.stdin.write(
          `${JSON.stringify({ type: 'user', message: { role: 'user', content: 'turn 2' } })}\n`,
        );
        await waitResultsCount(2, 25_000);
      }

      child.stdin.end();
      await new Promise((r) => setTimeout(r, 300));
    } finally {
      rl.close();
      child.kill('SIGTERM');
    }

    if (stderr.trim()) {
      notes.push(`stderrTail=${stderr.trim().slice(-400)}`);
    }

    const turns = capture.getTurns();
    const stripPrefix = (arr: readonly string[]): string[] =>
      arr.map((n) => n.replace(/^mcp__watchdog_test__/, '')).sort();
    const turn1 = turns[0] ? stripPrefix(turns[0].mcpToolNames) : [];
    const lastTurn = turns[turns.length - 1];
    const turn2 = lastTurn ? stripPrefix(lastTurn.mcpToolNames) : [];

    let aggLog = '';
    try {
      aggLog = fs.readFileSync(path.join(barrierDir, 'debug.log'), 'utf8').trim();
    } catch {
      /* ignore */
    }
    let guardLog = '';
    try {
      guardLog = fs.readFileSync(guardLogPath, 'utf8').trim();
    } catch {
      /* ignore */
    }
    let toolsListRpcCount = 0;
    let gammaCallLogged = false;
    let notifySent = false;
    const eventsPath = path.join(barrierDir, 'events.jsonl');
    const initRecord = extractInitializeRecordFromJsonl(eventsPath);
    try {
      const evLines = fs.readFileSync(eventsPath, 'utf8').split('\n').filter(Boolean);
      toolsListRpcCount = evLines.filter((l) => l.includes('"tools/list.start"')).length;
      gammaCallLogged = evLines.some((l) => l.includes('"tools/call"') && l.includes('"gamma"'));
      notifySent = evLines.some((l) => l.includes('"server.notify"'));
    } catch {
      /* ignore */
    }
    const gammaOutputInTurn2 = turns.some((t) => t.turn >= 2 && t.bodySnippet.includes('ok:gamma'));
    const gammaInvokedLive = gammaCallLogged && gammaOutputInTurn2;

    const observedModelFacing = turns.length > 0;
    const gamma1 = turn1.includes('gamma');
    const gamma2 = turn2.includes('gamma');
    const delta2 = turn2.includes('delta');
    const beta2 = turn2.includes('beta');
    const reachOk =
      reachAck.listStarted &&
      (opts.scenario === 'mid_tool_use' ||
        (reachAck.registered &&
          notifySent &&
          (opts.scenario !== 'D' || Boolean(reachAck.deltaRegistered)) &&
          (opts.scenario !== 'E' || Boolean(reachAck.removedBeta))));
    const callOk = !opts.invokeGamma || gammaInvokedLive;

    let verdict: ClaudeScenarioResult['verdict'] = 'INCONCLUSIVE';
    let classification: ClaudeScenarioResult['classification'] = 'inconclusive';
    if (!observedModelFacing || !reachOk) {
      verdict = 'INCONCLUSIVE';
    } else if (opts.scenario === 'E') {
      if (!beta2 && turn2.includes('alpha')) {
        verdict = 'PASS';
        classification = 'target_behaved_correctly';
      } else {
        verdict = 'FAIL';
        classification = 'implementation_defect';
        notes.push(
          `Scenario E removed beta remained in Turn 2 POST /v1/messages tools=[${turn2.join(', ')}]; tools/list RPC count=${toolsListRpcCount}.`,
        );
      }
    } else if (opts.scenario === 'D') {
      if (gamma2 && delta2 && callOk) {
        verdict = 'PASS';
        classification = 'target_behaved_correctly';
      } else {
        verdict = 'FAIL';
        classification = 'implementation_defect';
        notes.push(
          `Scenario D Turn 2 POST /v1/messages tools=[${turn2.join(', ')}] (expected gamma+delta); tools/list RPC count=${toolsListRpcCount}.`,
        );
      }
    } else if (gamma2 && callOk) {
      verdict = 'PASS';
      classification = 'target_behaved_correctly';
    } else {
      verdict = 'FAIL';
      classification = 'implementation_defect';
      notes.push(
        `Model-facing Turn 2 POST /v1/messages tools remained [${turn2.join(', ')}]; tools/list RPC count=${toolsListRpcCount} (invokeOk=${callOk}).`,
      );
    }

    const schedule = recorder.finish();
    const provenance = collectRunProvenance({
      repoRoot,
      clientName: 'claude-code',
      clientVersion: binary.versionText,
      clientFlags: cliArgs.filter((a) => !a.startsWith('/')),
      transport: 'stdio',
      negotiatedProtocolRevision: initRecord.negotiatedProtocolVersion,
      notificationMechanism: notifySent ? 'legacy_tools_list_changed' : 'unknown',
      scheduleId: schedule.scenario,
      seed,
      observationSurface: 'model_facing_http',
      observedModelFacing,
      rawLogCaptured: Boolean(aggLog || fs.existsSync(eventsPath)),
      verdict,
      inconclusiveReason:
        verdict === 'INCONCLUSIVE'
          ? !observedModelFacing
            ? 'no_model_facing_request_captured'
            : !notifySent
              ? 'notification_not_proven_emitted'
              : 'missing_barrier_acks'
          : undefined,
    });

    return {
      client: 'claude-code',
      versionText: binary.versionText,
      binaryPath: binary.path,
      scenario: opts.scenario,
      guardMode,
      observationMethod: 'anthropic_messages_api+stream_json_init',
      observedModelFacing,
      reachAck,
      systemInitTools,
      turn1ModelTools: turn1,
      turn1AllTools: turns[0] ? [...turns[0].toolNames].sort() : [],
      offeredTools: [...new Set(turns.flatMap((turn) => turn.toolNames))].sort(),
      turn2ModelTools: turn2,
      allTurns: turns.map((t) => ({ turn: t.turn, mcpToolNames: stripPrefix(t.mcpToolNames) })),
      toolsListRpcCount,
      gammaInModelTurn1: gamma1,
      gammaInModelTurn2: gamma2,
      gammaInvokedLive,
      verdict,
      classification,
      schedule,
      aggregatorLog: aggLog,
      guardLog,
      notes,
      provenance,
    };
  } finally {
    await capture.close();
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
}
