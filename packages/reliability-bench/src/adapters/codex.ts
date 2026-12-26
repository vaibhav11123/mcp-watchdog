/**
 * Process-based Codex adapter (MCP-002 & MCP-003).
 * Resolves a `codex` binary, probes feature-flag support, and runs both
 * thread-scoped status-catalog probes (`mcpServerStatus/list`) AND true
 * zero-spend model-facing tool-exposure capture (`POST /v1/responses`).
 */

import { spawn } from 'node:child_process';
import { access } from 'node:fs/promises';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { constants as fsConstants } from 'node:fs';
import { CodexAppServerClient } from './codexAppServer';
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

/** How (if at all) we can observe the model-facing tool catalog. */
export type HostFacingCatalogCapability =
  | 'unsupported'
  | 'status'
  | 'threadTools'
  | 'responses_api_capture'
  | 'experimental_control';

export interface CodexBinaryInfo {
  path: string;
  versionText: string;
  hostFacingCatalog: HostFacingCatalogCapability;
}

/** Capability matrix row for the Codex adapter (fixture vs live). */
export function codexHostFacingCapability(
  mode: 'live' | 'live-responses' | 'experimental-control' = 'live',
): HostFacingCatalogCapability {
  if (mode === 'experimental-control') return 'experimental_control';
  if (mode === 'live-responses') return 'responses_api_capture';
  return 'status';
}

async function isExecutable(p: string): Promise<boolean> {
  try {
    await access(p, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function runCapture(
  command: string,
  args: string[],
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'], env: childEnv() });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c: Buffer) => {
      stdout += c.toString('utf8');
    });
    child.stderr.on('data', (c: Buffer) => {
      stderr += c.toString('utf8');
    });
    child.on('close', (code) => {
      resolve({ code: code ?? 1, stdout, stderr });
    });
    child.on('error', () => {
      resolve({ code: 127, stdout, stderr });
    });
  });
}

/**
 * Probe whether `codex --enable mcp_tool_list_changed app-server` is accepted.
 * Older pins (e.g. 0.153.4) list the name in `features list` but reject --enable
 * on the app-server path with "Unknown feature flag".
 */
export async function codexSupportsMcpToolListChangedFlag(codexBin: string): Promise<boolean> {
  return new Promise((resolve) => {
    const child = spawn(codexBin, ['--enable', 'mcp_tool_list_changed', 'app-server', '--stdio'], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: childEnv(),
    });
    let err = '';
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      try {
        child.kill('SIGTERM');
      } catch {
        /* ignore */
      }
      resolve(ok);
    };
    child.stderr.on('data', (c: Buffer) => {
      err += c.toString('utf8');
      if (/Unknown feature flag:\s*mcp_tool_list_changed/i.test(err)) finish(false);
    });
    child.stdout.on('data', () => {
      finish(true);
    });
    child.on('error', () => finish(false));
    child.on('exit', () => {
      if (/Unknown feature flag:\s*mcp_tool_list_changed/i.test(err)) finish(false);
      else finish(false);
    });
    setTimeout(() => finish(true), 800);
  });
}

/** Extra argv before `app-server --stdio` for live CAT-02 / observe. */
export async function buildCodexAppServerExtraArgs(codexBin: string): Promise<string[]> {
  const args = ['-c', 'analytics.enabled=false'];
  if (await codexSupportsMcpToolListChangedFlag(codexBin)) {
    args.push('--enable', 'mcp_tool_list_changed');
  }
  return args;
}

async function codexInfoIfUsable(candidate: string): Promise<CodexBinaryInfo | null> {
  if (candidate !== 'codex' && !(await isExecutable(candidate))) return null;
  const ver = await runCapture(candidate, ['--version']);
  if (ver.code !== 0 && candidate === 'codex') return null;
  if (ver.code !== 0 && !(await isExecutable(candidate))) return null;
  return {
    path: candidate,
    versionText: (ver.stdout || ver.stderr || '').trim() || 'unknown',
    hostFacingCatalog: codexHostFacingCapability('live'),
  };
}

/** Resolve Codex CLI from PATH or CODEX_BIN. Returns null when unavailable. */
export async function resolveCodexBinary(preferredPath?: string): Promise<CodexBinaryInfo | null> {
  if (typeof preferredPath === 'string' && preferredPath.length > 0) {
    const preferred = await codexInfoIfUsable(preferredPath);
    if (preferred) return preferred;
  }

  const envBin = process.env.CODEX_BIN;
  if (typeof envBin === 'string' && envBin.length > 0) {
    // A set CODEX_BIN is authoritative. A missing path must not fall through to PATH.
    return (await isExecutable(envBin)) ? await codexInfoIfUsable(envBin) : null;
  }

  return codexInfoIfUsable('codex');
}

export type LiveCodexBlocker =
  | 'missing_codex_binary'
  | 'host_facing_observe_unimplemented'
  | 'status_api_not_thread_bound'
  | 'scenario_drive_unimplemented'
  | 'barrier_ordering_unproven'
  | 'auth_or_runtime_error';

export interface LiveCodexEnvironmentProbe {
  atIso: string;
  watchdogShaHint: string | null;
  binary: CodexBinaryInfo | null;
  searched: string[];
  canObserveModelFacingCatalog: boolean;
  hostFacingCatalog: HostFacingCatalogCapability;
  blockers: LiveCodexBlocker[];
  liveCat02Verdict: 'INCONCLUSIVE';
  prerequisiteCommands: string[];
  notes: string[];
}

export async function probeLiveCodexEnvironment(opts?: {
  preferredPath?: string;
  extraSearchPaths?: string[];
}): Promise<LiveCodexEnvironmentProbe> {
  const searched = [
    opts?.preferredPath,
    process.env.CODEX_BIN,
    ...(opts?.extraSearchPaths ?? []),
    'codex',
  ].filter((x): x is string => typeof x === 'string' && x.length > 0);

  let binary: CodexBinaryInfo | null = null;
  for (const candidate of searched) {
    const resolved =
      candidate === 'codex' ? await resolveCodexBinary() : await resolveCodexBinary(candidate);
    if (resolved) {
      binary = resolved;
      break;
    }
  }

  const blockers: LiveCodexBlocker[] = [];
  if (!binary) blockers.push('missing_codex_binary');

  const hostFacingCatalog = codexHostFacingCapability('live');
  const canObserveModelFacingCatalog = false;
  if (binary) {
    blockers.push('barrier_ordering_unproven');
  }

  return {
    atIso: new Date().toISOString(),
    watchdogShaHint: process.env.WATCHDOG_SHA ?? null,
    binary,
    searched: [...new Set(searched)],
    canObserveModelFacingCatalog,
    hostFacingCatalog,
    blockers: [...new Set(blockers)],
    liveCat02Verdict: 'INCONCLUSIVE',
    prerequisiteCommands: [
      'npm install --prefix .tools/codex-pin @openai/codex@0.174.0',
      'export CODEX_BIN="$PWD/.tools/codex-pin/node_modules/@openai/codex/bin/codex.js"',
      'npm run reliability-bench -- --observe-codex-catalog',
      'npm run reliability-bench -- --live-codex EXP-CAT-02-stale-overwrite',
    ],
    notes: [
      'Fixture-host FAIL/PASS is not a Codex finding.',
      'Live --live-codex uses FS-barrier Scenario B; --differential captures Turn 1/2 /v1/responses tools.',
    ],
  };
}

export interface CodexModelScenarioOptions {
  codexBin: string;
  scenario: 'B' | 'C' | 'D' | 'E';
  enableListChangedFlag: boolean;
  guardMode?: GuardMode;
  /** When true, Turn 1 mock model invokes `gamma` and verifies live MCP tools/call round-trip. */
  invokeGamma?: boolean;
  repoRoot?: string;
  seed?: number;
}

export interface CodexModelScenarioResult {
  client: 'codex';
  versionText: string;
  binaryPath: string;
  enableListChangedFlag: boolean;
  scenario: 'B' | 'C' | 'D' | 'E';
  guardMode: GuardMode | 'none';
  observationMethod: 'openai_responses_api+mcpServerStatus';
  observedModelFacing: boolean;
  reachAck: {
    listStarted: boolean;
    registered: boolean;
    released: boolean;
    deltaRegistered?: boolean;
    removedBeta?: boolean;
  };
  statusCatalogTools: string[];
  turn1ModelTools: string[];
  turn1AllTools: string[];
  offeredTools: string[];
  turn2ModelTools: string[];
  allTurns: Array<{ turn: number; mcpToolNames: string[] }>;
  toolsListRpcCount: number;
  gammaInStatus: boolean;
  gammaInModelTurn2: boolean;
  deltaInModelTurn2: boolean;
  gammaInvokedLive: boolean;
  verdict: 'PASS' | 'FAIL' | 'INCONCLUSIVE' | 'HARNESS_ERROR';
  classification:
    | 'target_behaved_correctly'
    | 'implementation_defect'
    | 'product_limitation'
    | 'inconclusive';
  schedule: RecordedSchedule;
  aggregatorLog: string;
  guardLog: string;
  notes: string[];
  provenance?: RunProvenance;
}

/**
 * Drive a real Codex CLI binary through `app-server` with a local
 * `[model_providers.mock_provider]` pointing at `ModelCaptureServer` so we
 * capture exact `POST /v1/responses` `body.tools` (`ToolExposureSurface=direct`).
 */
export async function runCodexModelScenario(
  opts: CodexModelScenarioOptions,
): Promise<CodexModelScenarioResult> {
  const repoRoot = opts.repoRoot ?? process.cwd();
  const seed = opts.seed ?? 1;
  const guardMode: GuardMode | 'none' = opts.guardMode ?? 'none';
  const binary = await resolveCodexBinary(opts.codexBin);
  if (!binary) {
    throw new Error(`Codex binary not found: ${opts.codexBin}`);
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

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-cx-model-'));
  const codexHome = path.join(tmpDir, 'codex-home');
  const barrierDir = path.join(tmpDir, 'barrier');
  const guardLogPath = path.join(tmpDir, 'guard.log');
  fs.mkdirSync(codexHome, { recursive: true });
  resetBarrierDir(barrierDir);

  if (opts.scenario !== 'B') {
    touchBarrier(barrierDir, FS_BARRIER.releaseHold);
  }
  if (opts.scenario === 'D') {
    touchBarrier(barrierDir, FS_BARRIER.holdList2);
  }

  const capture = new ModelCaptureServer({
    toolCallPlans: opts.invokeGamma
      ? [{ turn: 2, toolName: 'gamma', matchSubstring: 'gamma', args: {} }]
      : undefined,
  });
  const { openAiBaseUrl } = await capture.start();
  const recorder = new ScheduleRecorder(
    seed,
    `codex-${opts.scenario}-${opts.enableListChangedFlag ? 'flag' : 'default'}`,
    'codex-app-server',
  );
  const notes: string[] = [];
  const reachAck: CodexModelScenarioResult['reachAck'] = {
    listStarted: false,
    registered: false,
    released: opts.scenario !== 'B',
  };
  let client: CodexAppServerClient | null = null;

  try {
    const aggEnv = {
      RELIABILITY_BENCH_BARRIER_DIR: barrierDir,
      RELIABILITY_BENCH_WATCH_REGISTER: opts.scenario === 'B' ? '0' : '1',
    };
    const mcpCommand = process.execPath;
    const mcpArgs = guardMode === 'none' ? [tsxCli, aggEntry] : [tsxCli, proxyEntry];
    const mcpEnv: Record<string, string> =
      guardMode === 'none'
        ? aggEnv
        : {
            RELIABILITY_BENCH_UPSTREAM_CMD: process.execPath,
            RELIABILITY_BENCH_UPSTREAM_ARGS_JSON: JSON.stringify([tsxCli, aggEntry]),
            RELIABILITY_BENCH_UPSTREAM_CWD: repoRoot,
            RELIABILITY_BENCH_UPSTREAM_ENV_JSON: JSON.stringify(aggEnv),
            RELIABILITY_BENCH_GUARD_MODE: guardMode,
            RELIABILITY_BENCH_GUARD_LOG: guardLogPath,
          };

    const envLines = Object.entries(mcpEnv)
      .map(([k, v]) => `${k} = ${JSON.stringify(v)}`)
      .join('\n');

    fs.writeFileSync(
      path.join(codexHome, 'config.toml'),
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
command = ${JSON.stringify(mcpCommand)}
args = [${mcpArgs.map((a) => JSON.stringify(a)).join(', ')}]
cwd = ${JSON.stringify(repoRoot)}

[mcp_servers.watchdog_test.tools.alpha]
approval_mode = "approve"

[mcp_servers.watchdog_test.tools.gamma]
approval_mode = "approve"

[mcp_servers.watchdog_test.env]
${envLines}
`,
      'utf8',
    );

    const extraArgs = ['-c', 'analytics.enabled=false'];
    if (opts.enableListChangedFlag) {
      extraArgs.push('--enable', 'mcp_tool_list_changed');
    }

    client = await CodexAppServerClient.start({
      codexBin: binary.path,
      env: childEnv({ extra: { CODEX_HOME: codexHome, NO_COLOR: '1' } }),
      extraArgs,
    });
    await client.request('initialize', {
      clientInfo: { name: 'mcp-watchdog-bench', version: '0.1.0' },
      capabilities: { experimentalApi: true },
    });
    client.notify('initialized', {});
    const started = (await client.request('thread/start', {
      cwd: repoRoot,
      ephemeral: true,
    })) as { thread?: { id?: string } };
    const threadId = started?.thread?.id;
    if (!threadId) throw new Error('thread/start returned no thread.id');

    if (opts.scenario === 'B') {
      recorder.wait(FS_BARRIER.listStarted);
      const listRes = await waitForBarrier(barrierDir, FS_BARRIER.listStarted, 15_000);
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
      const listRes = await waitForBarrier(barrierDir, FS_BARRIER.listStarted, 15_000);
      reachAck.listStarted = listRes === 'signaled';
    }

    await client
      .waitForNotification(
        (n) =>
          n.method === 'mcpServer/startupStatus/updated' &&
          typeof n.params === 'object' &&
          n.params !== null &&
          (n.params as { name?: string; status?: string }).name === 'watchdog_test' &&
          (n.params as { status?: string }).status === 'ready',
        10_000,
      )
      .catch(() => {});

    // Turn 1
    await client.request('turn/start', { threadId, input: [{ type: 'text', text: 'turn 1' }] });
    await client.waitForNotification((n) => n.method === 'turn/completed', 10_000).catch(() => {});

    if (opts.scenario === 'E') {
      recorder.signal(FS_BARRIER.removeBeta);
      touchBarrier(barrierDir, FS_BARRIER.removeBeta);
      const remRes = await waitForBarrier(barrierDir, FS_BARRIER.removedBetaAck, 5_000);
      reachAck.removedBeta = remRes === 'signaled';
      reachAck.registered = reachAck.removedBeta;
      await new Promise((r) => setTimeout(r, 800));
    } else if (opts.scenario === 'C' || opts.scenario === 'D') {
      recorder.signal(FS_BARRIER.register);
      touchBarrier(barrierDir, FS_BARRIER.register);
      const regRes = await waitForBarrier(barrierDir, FS_BARRIER.registeredAck, 5_000);
      reachAck.registered = regRes === 'signaled';
      if (reachAck.registered) recorder.signal(FS_BARRIER.registeredAck);

      if (opts.scenario === 'D') {
        // Codex --enable mcp_tool_list_changed refreshes lazily when status or turn/start runs.
        // Kick mcpServerStatus/list concurrently while watching for tools/list #2 (held at holdList2),
        // then inject delta + list_changed during that held refresh!
        const appClient = client;
        const statusKick = appClient
          .request('mcpServerStatus/list', {
            threadId,
            serverName: 'watchdog_test',
            detail: 'toolsAndAuthOnly',
          })
          .catch(() => null);
        const sawL2 = await waitForBarrier(barrierDir, FS_BARRIER.list2Started, 8_000);
        if (sawL2 === 'signaled') {
          recorder.signal(FS_BARRIER.list2Started);
          recorder.signal(FS_BARRIER.registerDelta);
          touchBarrier(barrierDir, FS_BARRIER.registerDelta);
          const dAck = await waitForBarrier(barrierDir, FS_BARRIER.deltaRegisteredAck, 5_000);
          reachAck.deltaRegistered = dAck === 'signaled';
          await new Promise((r) => setTimeout(r, 400));
          recorder.signal(FS_BARRIER.releaseHold2);
          touchBarrier(barrierDir, FS_BARRIER.releaseHold2);
          await statusKick;
          await new Promise((r) => setTimeout(r, 400));
        } else {
          // Fallback: release holdList2 so Turn 2 never hangs if client refreshes on turn/start instead
          const turnKick = appClient
            .request('turn/start', { threadId, input: [{ type: 'text', text: 'trigger refresh' }] })
            .then(() => appClient.waitForNotification((n) => n.method === 'turn/completed', 20_000))
            .catch(() => {});
          const sawL2Turn = await waitForBarrier(barrierDir, FS_BARRIER.list2Started, 8_000);
          if (sawL2Turn === 'signaled') {
            recorder.signal(FS_BARRIER.list2Started);
            recorder.signal(FS_BARRIER.registerDelta);
            touchBarrier(barrierDir, FS_BARRIER.registerDelta);
            const dAck = await waitForBarrier(barrierDir, FS_BARRIER.deltaRegisteredAck, 5_000);
            reachAck.deltaRegistered = dAck === 'signaled';
            await new Promise((r) => setTimeout(r, 400));
          }
          recorder.signal(FS_BARRIER.releaseHold2);
          touchBarrier(barrierDir, FS_BARRIER.releaseHold2);
          await turnKick;
          await new Promise((r) => setTimeout(r, 400));
        }
      } else {
        await new Promise((r) => setTimeout(r, 800));
      }
    }

    // Status catalog snapshot (secondary comparison signal)
    const status = (await client.request('mcpServerStatus/list', {
      threadId,
      serverName: 'watchdog_test',
      detail: 'toolsAndAuthOnly',
    })) as { data?: Array<{ tools?: Record<string, unknown> }> };
    const statusCatalogTools = Object.keys(status?.data?.[0]?.tools ?? {}).sort();

    // Turn 2
    await client.request('turn/start', { threadId, input: [{ type: 'text', text: 'turn 2' }] });
    await client.waitForNotification((n) => n.method === 'turn/completed', 20_000).catch(() => {});

    const turns = capture.getTurns();
    const turn1ModelTools = turns[0] ? [...turns[0].mcpToolNames].sort() : [];
    const lastTurn = turns[turns.length - 1];
    const turn2ModelTools = lastTurn ? [...lastTurn.mcpToolNames].sort() : [];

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
    const gammaInStatus = statusCatalogTools.includes('gamma');
    const gammaInModelTurn2 = turn2ModelTools.includes('gamma');
    const deltaInModelTurn2 = turn2ModelTools.includes('delta');
    const betaInModelTurn2 = turn2ModelTools.includes('beta');
    const reachOk =
      reachAck.listStarted &&
      reachAck.registered &&
      reachAck.released &&
      notifySent &&
      (opts.scenario !== 'D' || Boolean(reachAck.deltaRegistered)) &&
      (opts.scenario !== 'E' || Boolean(reachAck.removedBeta));

    let verdict: CodexModelScenarioResult['verdict'] = 'INCONCLUSIVE';
    let classification: CodexModelScenarioResult['classification'] = 'inconclusive';
    const wantDelta = opts.scenario === 'D';
    const hasTools =
      opts.scenario === 'E'
        ? !betaInModelTurn2 && turn2ModelTools.includes('alpha')
        : gammaInModelTurn2 && (!wantDelta || deltaInModelTurn2);
    const callOk = !opts.invokeGamma || gammaInvokedLive;

    if (!observedModelFacing || !reachOk) {
      verdict = 'INCONCLUSIVE';
    } else if (hasTools && callOk) {
      verdict = 'PASS';
      classification = 'target_behaved_correctly';
    } else {
      verdict = 'FAIL';
      classification = opts.enableListChangedFlag ? 'implementation_defect' : 'product_limitation';
      notes.push(
        opts.enableListChangedFlag
          ? `Turn 2 POST /v1/responses tools=[${turn2ModelTools.join(', ')}] (invokeOk=${callOk})`
          : `mcp_tool_list_changed off by default; Turn 2 POST /v1/responses tools stayed [${turn2ModelTools.join(', ')}]`,
      );
    }

    const schedule = recorder.finish();
    const provenance = collectRunProvenance({
      repoRoot,
      clientName: 'codex',
      clientVersion: binary.versionText,
      clientFlags: [...extraArgs],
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
      client: 'codex',
      versionText: binary.versionText,
      binaryPath: binary.path,
      enableListChangedFlag: opts.enableListChangedFlag,
      scenario: opts.scenario,
      guardMode,
      observationMethod: 'openai_responses_api+mcpServerStatus',
      observedModelFacing,
      reachAck,
      statusCatalogTools,
      turn1ModelTools,
      turn1AllTools: turns[0] ? [...turns[0].toolNames].sort() : [],
      offeredTools: [...new Set(turns.flatMap((turn) => turn.toolNames))].sort(),
      turn2ModelTools,
      allTurns: turns.map((t) => ({ turn: t.turn, mcpToolNames: [...t.mcpToolNames].sort() })),
      toolsListRpcCount,
      gammaInStatus,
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
    await client?.close();
    await capture.close();
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
}
