/**
 * Real Google Gemini CLI adapter (`gemini -p ... --output-format stream-json`).
 * Drives real released Gemini CLI against our zero-spend Gemini API capture
 * server (`ToolExposureSurface=direct` via `functionDeclarations`) using an
 * isolated HOME so user `~/.gemini` settings are never read or mutated.
 */

import { spawn } from 'node:child_process';
import { access } from 'node:fs/promises';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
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

export interface GeminiBinaryInfo {
  path: string;
  versionText: string;
}

export interface GeminiScenarioOptions {
  geminiBin?: string;
  scenario: 'B' | 'C' | 'D' | 'E';
  guardMode?: GuardMode;
  /** When true, Turn 1 mock model invokes `gamma` and verifies live MCP tools/call round-trip. */
  invokeGamma?: boolean;
  repoRoot?: string;
  seed?: number;
}

export interface GeminiScenarioResult {
  client: 'gemini-cli';
  versionText: string;
  binaryPath: string;
  scenario: 'B' | 'C' | 'D' | 'E';
  guardMode: GuardMode | 'none';
  observationMethod: 'gemini_streamGenerateContent_functionDeclarations';
  observedModelFacing: boolean;
  reachAck: {
    listStarted: boolean;
    registered: boolean;
    released: boolean;
    deltaRegistered?: boolean;
    removedBeta?: boolean;
  };
  turn1ModelTools: string[];
  turn1AllTools: string[];
  offeredTools: string[];
  turn2ModelTools: string[];
  allTurns: Array<{ turn: number; mcpToolNames: string[] }>;
  toolsListRpcCount: number;
  gammaInModelTurn2: boolean;
  deltaInModelTurn2: boolean;
  gammaInvokedLive: boolean;
  verdict: 'PASS' | 'FAIL' | 'INCONCLUSIVE' | 'HARNESS_ERROR';
  classification: 'target_behaved_correctly' | 'implementation_defect' | 'inconclusive';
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

export async function resolveGeminiBinary(
  preferredPath?: string,
  repoRoot = process.cwd(),
): Promise<GeminiBinaryInfo | null> {
  const candidates = [
    preferredPath,
    process.env.GEMINI_BIN,
    path.join(repoRoot, '.tools/gemini-pin/node_modules/.bin/gemini'),
    'gemini',
  ].filter((x): x is string => typeof x === 'string' && x.length > 0);

  for (const candidate of candidates) {
    if (candidate !== 'gemini' && !(await isExecutable(candidate))) continue;
    const ver = await runVersion(candidate);
    if (ver.code !== 0) continue;
    return { path: candidate, versionText: ver.out || 'unknown' };
  }
  return null;
}

export async function runGeminiCliScenario(
  opts: GeminiScenarioOptions,
): Promise<GeminiScenarioResult> {
  const repoRoot = opts.repoRoot ?? process.cwd();
  const seed = opts.seed ?? 1;
  const guardMode: GuardMode | 'none' = opts.guardMode ?? 'none';
  const binary = await resolveGeminiBinary(opts.geminiBin, repoRoot);
  if (!binary) {
    throw new Error('Gemini CLI binary not found (tried GEMINI_BIN, .tools/gemini-pin, gemini)');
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

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-gemini-'));
  const isolatedHome = path.join(tmpDir, 'home');
  const barrierDir = path.join(tmpDir, 'barrier');
  const guardLogPath = path.join(tmpDir, 'guard.log');
  fs.mkdirSync(path.join(isolatedHome, '.gemini'), { recursive: true });
  resetBarrierDir(barrierDir);

  if (opts.scenario !== 'B') {
    touchBarrier(barrierDir, FS_BARRIER.releaseHold);
  }
  if (opts.scenario === 'D') {
    touchBarrier(barrierDir, FS_BARRIER.holdList2);
  }

  const recorder = new ScheduleRecorder(seed, `gemini-${opts.scenario}`, 'gemini-cli');
  const reachAck: GeminiScenarioResult['reachAck'] = {
    listStarted: false,
    registered: false,
    released: opts.scenario !== 'B',
  };
  let turn1InjectedMutation = false;

  const capture = new ModelCaptureServer({
    toolCallPlans: opts.invokeGamma
      ? [
          { turn: 1, toolName: 'mcp_watchdog_test_alpha', matchSubstring: 'alpha', args: {} },
          { turn: 2, toolName: 'mcp_watchdog_test_gamma', matchSubstring: 'gamma', args: {} },
        ]
      : [{ turn: 1, toolName: 'mcp_watchdog_test_alpha', matchSubstring: 'alpha', args: {} }],
    onTurnRequest: async (turn) => {
      if (turn === 1 && opts.scenario !== 'B' && !turn1InjectedMutation) {
        turn1InjectedMutation = true;
        if (opts.scenario === 'E') {
          recorder.signal(FS_BARRIER.removeBeta);
          touchBarrier(barrierDir, FS_BARRIER.removeBeta);
          const rem = await waitForBarrier(barrierDir, FS_BARRIER.removedBetaAck, 5_000);
          reachAck.removedBeta = rem === 'signaled';
          reachAck.registered = Boolean(reachAck.removedBeta);
          await new Promise((r) => setTimeout(r, 400));
          return;
        }
        recorder.signal(FS_BARRIER.register);
        touchBarrier(barrierDir, FS_BARRIER.register);
        const reg = await waitForBarrier(barrierDir, FS_BARRIER.registeredAck, 5_000);
        reachAck.registered = reg === 'signaled';
        if (reachAck.registered) recorder.signal(FS_BARRIER.registeredAck);

        if (opts.scenario === 'D') {
          recorder.wait(FS_BARRIER.list2Started);
          const sawL2 = await waitForBarrier(barrierDir, FS_BARRIER.list2Started, 5_000);
          if (sawL2 === 'signaled') {
            recorder.signal(FS_BARRIER.list2Started);
            recorder.signal(FS_BARRIER.registerDelta);
            touchBarrier(barrierDir, FS_BARRIER.registerDelta);
            const dAck = await waitForBarrier(barrierDir, FS_BARRIER.deltaRegisteredAck, 5_000);
            reachAck.deltaRegistered = dAck === 'signaled';
            await new Promise((r) => setTimeout(r, 300));
            recorder.signal(FS_BARRIER.releaseHold2);
            touchBarrier(barrierDir, FS_BARRIER.releaseHold2);
            await new Promise((r) => setTimeout(r, 300));
          }
        } else {
          await new Promise((r) => setTimeout(r, 400));
        }
      }
    },
  });

  const { baseUrl } = await capture.start();
  const notes: string[] = [];

  try {
    const aggEnv = {
      RELIABILITY_BENCH_BARRIER_DIR: barrierDir,
      RELIABILITY_BENCH_WATCH_REGISTER: opts.scenario === 'B' ? '0' : '1',
    };
    const mcpEntry =
      guardMode === 'none'
        ? {
            command: process.execPath,
            args: [tsxCli, aggEntry],
            cwd: repoRoot,
            env: aggEnv,
            trust: true,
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
            trust: true,
          };

    fs.writeFileSync(
      path.join(isolatedHome, '.gemini', 'settings.json'),
      JSON.stringify(
        {
          security: { auth: { selectedType: 'gemini-api-key' } },
          mcpServers: { watchdog_test: mcpEntry },
        },
        null,
        2,
      ),
      'utf8',
    );

    const child = spawn(
      binary.path,
      [
        '-p',
        'run alpha then finish',
        '-m',
        'gemini-2.5-flash',
        '--output-format',
        'stream-json',
        '--skip-trust',
        '--yolo',
      ],
      {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: childEnv({
          extra: {
            HOME: isolatedHome,
            GEMINI_API_KEY: 'mock-key',
            GOOGLE_GEMINI_BASE_URL: baseUrl,
            GEMINI_CLI_TRUST_WORKSPACE: 'true',
            NO_COLOR: '1',
          },
        }),
      },
    );

    let stderr = '';
    child.stderr.on('data', (c: Buffer) => {
      stderr += c.toString('utf8');
    });

    if (opts.scenario === 'B') {
      recorder.wait(FS_BARRIER.listStarted);
      const listRes = await waitForBarrier(barrierDir, FS_BARRIER.listStarted, 25_000);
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
      const listRes = await waitForBarrier(barrierDir, FS_BARRIER.listStarted, 25_000);
      reachAck.listStarted = listRes === 'signaled';
    }

    const exitCode = await new Promise<number>((resolve) => {
      child.on('close', (code) => resolve(code ?? 1));
      setTimeout(() => {
        child.kill('SIGTERM');
        resolve(-1);
      }, 30_000);
    });
    notes.push(`exitCode=${exitCode}`);
    if (stderr.trim()) notes.push(`stderrTail=${stderr.trim().slice(-300)}`);

    const turns = capture.getTurns();
    const stripPrefix = (arr: readonly string[]): string[] =>
      arr.map((n) => n.replace(/^mcp_watchdog_test_/, '')).sort();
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
    const gammaInModelTurn2 = turn2.includes('gamma');
    const deltaInModelTurn2 = turn2.includes('delta');
    const betaInModelTurn2 = turn2.includes('beta');

    let verdict: GeminiScenarioResult['verdict'] = 'INCONCLUSIVE';
    let classification: GeminiScenarioResult['classification'] = 'inconclusive';
    const reachOk =
      reachAck.listStarted &&
      reachAck.registered &&
      reachAck.released &&
      notifySent &&
      (opts.scenario !== 'D' || Boolean(reachAck.deltaRegistered)) &&
      (opts.scenario !== 'E' || Boolean(reachAck.removedBeta));
    const callOk = !opts.invokeGamma || gammaInvokedLive;

    if (!observedModelFacing || !reachOk) {
      verdict = 'INCONCLUSIVE';
    } else if (opts.scenario === 'E') {
      verdict = !betaInModelTurn2 && turn2.includes('alpha') ? 'PASS' : 'FAIL';
      classification = verdict === 'PASS' ? 'target_behaved_correctly' : 'implementation_defect';
    } else if (opts.scenario === 'D') {
      verdict = gammaInModelTurn2 && deltaInModelTurn2 && callOk ? 'PASS' : 'FAIL';
      classification = verdict === 'PASS' ? 'target_behaved_correctly' : 'implementation_defect';
    } else {
      verdict = gammaInModelTurn2 && callOk ? 'PASS' : 'FAIL';
      classification = verdict === 'PASS' ? 'target_behaved_correctly' : 'implementation_defect';
    }

    const schedule = recorder.finish();
    const provenance = collectRunProvenance({
      repoRoot,
      clientName: 'gemini-cli',
      clientVersion: binary.versionText,
      clientFlags: ['--output-format', 'stream-json', '--yolo'],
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
            : 'missing_barrier_or_notify_acks'
          : undefined,
    });

    return {
      client: 'gemini-cli',
      versionText: binary.versionText,
      binaryPath: binary.path,
      scenario: opts.scenario,
      guardMode,
      observationMethod: 'gemini_streamGenerateContent_functionDeclarations',
      observedModelFacing,
      reachAck,
      turn1ModelTools: turn1,
      turn1AllTools: turns[0] ? [...turns[0].toolNames].sort() : [],
      offeredTools: [...new Set(turns.flatMap((turn) => turn.toolNames))].sort(),
      turn2ModelTools: turn2,
      allTurns: turns.map((t) => ({ turn: t.turn, mcpToolNames: stripPrefix(t.mcpToolNames) })),
      toolsListRpcCount,
      gammaInModelTurn2,
      deltaInModelTurn2,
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
