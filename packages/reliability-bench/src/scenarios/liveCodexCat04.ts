/**
 * Live EXP-CAT-04 (overlapping refresh) against Codex app-server.
 *
 * Hold the startup tools/list, register gamma + list_changed, release it, let
 * the host start its refresh and hold that too, register delta + list_changed
 * while the refresh is in flight, then release the older refresh response.
 * Every ordering step is a fixture ACK; sleeps are timeouts or poll intervals.
 * Grades thread-scoped mcpServerStatus/list against the shared fixture catalog.
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CodexAppServerClient } from '../adapters/codexAppServer';
import { resolveCodexBinary } from '../adapters/codex';
import { childEnv } from '../hygiene/childEnv';
import { extractInitializeRecordFromEvents } from '../provenance';
import type { BenchVerdict, SeedGates } from '../gates';
import { ScheduleRecorder, type RecordedSchedule } from '../schedule';
import {
  FS_BARRIER,
  readEvents,
  readSharedCatalog,
  resetBarrierDir,
  touchBarrier,
  waitForBarrier,
} from '../stdio/fsBarrier';
import { SERVER_NAME, toolNamesFromStatus, writeConfig } from './liveCodexCat02';
import { PrewarmGate, type PrewarmEvent, type PrewarmMode } from './prewarmGate';
import { ModelCaptureServer } from '../mock/modelCaptureServer';

const CONVERGENCE_DEADLINE_MS = 15_000;
/** Keep polling after convergence so a late stale apply shows up as a regression. */
const SETTLE_WINDOW_MS = 3_000;

function expectedTools(withDelta: boolean): string[] {
  return withDelta ? ['alpha', 'beta', 'delta', 'gamma'] : ['alpha', 'beta', 'gamma'];
}

export type CodexFlagMode = 'on' | 'off';

export interface Cat04Acks {
  list1Started: boolean;
  gammaRegistered: boolean;
  list1Released: boolean;
  list1Returned: boolean;
  list2Started: boolean;
  deltaRegistered: boolean;
  list2Released: boolean;
  list2Returned: boolean;
  /** Only required when the prewarm gate fails the connect during list#2. */
  prewarmFailed?: boolean;
}

export interface Cat04SeedResult {
  seed: number;
  attempt: 'primary' | 'replay';
  threadId: string | null;
  acks: Cat04Acks;
  holdTimedOut: boolean;
  oracleTools: string[];
  list2ReturnedTools: string[] | null;
  olderCatalogReleased: boolean;
  prewarmFailedDuringList2: boolean;
  prewarmEvents: PrewarmEvent[];
  statusPolls: Array<{ atMs: number; tools: string[] | null; error?: string }>;
  finalStatusTools: string[];
  convergedAtMs: number | null;
  staleOverwriteCount: number;
  unexpectedRemovals: string[];
  callable: Record<'gamma' | 'delta', { ok: boolean; detail: string }>;
  serverProcessCount: number;
  harnessTimeline: Array<{ step: string; atMs: number }>;
  serverEvents: Array<Record<string, unknown>>;
  negotiatedProtocolRevision?: string | null;
  notificationMechanism?: string;
  /** Present when the run takes one model turn after the status window. */
  modelTurn: Cat04ModelTurn | null;
  schedule: RecordedSchedule | null;
  gates: SeedGates;
  verdict: BenchVerdict;
  notes: string[];
  stderrTail: string;
}

export interface Cat04ModelTurn {
  turnCompleted: boolean;
  /** MCP tool names (fixture names) in each captured /v1/responses request body. */
  requests: Array<{
    atMs: number;
    tools: string[];
    rawWireNames: string[];
    allToolNames: string[];
  }>;
  /** Tools in the first captured request of the turn. */
  modelFacingTools: string[];
  missingFromModel: string[];
  statusAfterTurn: string[] | null;
  verdict: BenchVerdict;
  reason: string;
}

export interface Cat04Report {
  card_id: 'EXP-CAT-04-overlapping-refresh';
  claim_scope: 'live_codex_thread_scoped_status_catalog';
  model_facing: 'not_observed' | 'observed_one_turn';
  codex: { path: string; versionText: string };
  flag_mode: CodexFlagMode;
  prewarm_mode: PrewarmMode;
  with_delta: boolean;
  model_turn: boolean;
  app_server_extra_args: string[];
  watchdog_sha: string | null;
  /** Uncommitted changes under packages/ or scripts/ when the run started. */
  watchdog_dirty: boolean | null;
  mcp_sdk_version: string | null;
  negotiated_protocol_revisions?: string[];
  notification_mechanism?: string;
  node_version: string;
  os: string;
  convergence_deadline_ms: number;
  settle_window_ms: number;
  seeds: Cat04SeedResult[];
  overall_verdict: BenchVerdict;
  summary: string;
}

function extraArgsFor(mode: CodexFlagMode): string[] {
  const args = ['-c', 'analytics.enabled=false'];
  if (mode === 'on') args.push('--enable', 'mcp_tool_list_changed');
  return args;
}

function callResultText(result: unknown): string {
  const content = (result as { content?: Array<{ text?: unknown }> } | null)?.content;
  if (!Array.isArray(content)) return JSON.stringify(result ?? null).slice(0, 200);
  return content.map((c) => (typeof c.text === 'string' ? c.text : '')).join('');
}

/** Count poll-to-poll losses of tools that the oracle never removed. */
export function scoreStatusMonotonicity(
  polls: Array<{ tools: string[] | null }>,
  oracleTools: string[],
): { staleOverwriteCount: number; unexpectedRemovals: string[] } {
  let staleOverwriteCount = 0;
  const removed = new Set<string>();
  let prev: string[] | null = null;
  for (const p of polls) {
    if (!p.tools) continue;
    if (prev) {
      const lost = prev.filter((t) => oracleTools.includes(t) && !p.tools!.includes(t));
      if (lost.length > 0) {
        staleOverwriteCount += 1;
        for (const t of lost) removed.add(t);
      }
    }
    prev = p.tools;
  }
  return { staleOverwriteCount, unexpectedRemovals: [...removed].sort() };
}

export function gradeCat04Seed(r: {
  acks: Cat04Acks;
  holdTimedOut: boolean;
  oracleTools: string[];
  olderCatalogReleased: boolean;
  prewarmFailedDuringList2?: boolean;
  withDelta?: boolean;
  finalStatusTools: string[];
  staleOverwriteCount: number;
  callable: Record<'gamma' | 'delta', { ok: boolean }>;
}): { gates: SeedGates; verdict: BenchVerdict; reason: string } {
  const withDelta = r.withDelta ?? true;
  const required = Object.entries(r.acks).filter(([k]) => withDelta || k !== 'deltaRegistered');
  const reachOk = required.every(([, v]) => Boolean(v)) && !r.holdTimedOut;
  if (!reachOk) {
    const missing = required.filter(([, v]) => !v).map(([k]) => k);
    return {
      gates: {
        reach: 'not_reached',
        trigger: 'unknown',
        detect: 'unknown',
        replay: 'not_attempted',
        minimize: 'not_attempted',
        roadblock: 'unmet_precondition',
        blocking_precondition: r.holdTimedOut
          ? 'hold_released_by_timeout'
          : `missing_acks:${missing.join(',')}`,
      },
      verdict: 'INCONCLUSIVE',
      reason: r.holdTimedOut
        ? 'a held tools/list was released by fixture timeout'
        : `ordering not proven; missing ${missing.join(', ')}`,
    };
  }
  if (!expectedTools(withDelta).every((t) => r.oracleTools.includes(t))) {
    return {
      gates: {
        reach: 'reached',
        trigger: 'unknown',
        detect: 'oracle_error',
        replay: 'not_attempted',
        minimize: 'not_attempted',
        roadblock: 'oracle_error',
      },
      verdict: 'INCONCLUSIVE',
      reason: `oracle ${r.oracleTools.join(',')} lacks expected tools`,
    };
  }
  const missingAtDeadline = r.oracleTools.filter((t) => !r.finalStatusTools.includes(t));
  const notCallable = (withDelta ? (['gamma', 'delta'] as const) : (['gamma'] as const)).filter(
    (t) => !r.callable[t].ok,
  );
  const violated =
    missingAtDeadline.length > 0 || r.staleOverwriteCount > 0 || notCallable.length > 0;
  const trigger =
    r.olderCatalogReleased || r.prewarmFailedDuringList2 ? 'triggered' : 'not_triggered';
  if (violated) {
    const parts = [
      missingAtDeadline.length ? `status missing ${missingAtDeadline.join(',')} at deadline` : '',
      r.staleOverwriteCount ? `${r.staleOverwriteCount} status regression(s)` : '',
      notCallable.length ? `not callable: ${notCallable.join(',')}` : '',
    ].filter(Boolean);
    return {
      gates: {
        reach: 'reached',
        trigger,
        detect: 'detected',
        replay: 'not_attempted',
        minimize: 'not_attempted',
        roadblock: 'unknown',
        failure_fingerprint: `cat04:${missingAtDeadline.join('+') || 'none'}:${r.staleOverwriteCount}:${notCallable.join('+') || 'none'}`,
      },
      verdict: 'FAIL',
      reason: parts.join('; '),
    };
  }
  return {
    gates: {
      reach: 'reached',
      trigger,
      detect: 'missed',
      replay: 'not_attempted',
      minimize: 'not_attempted',
      roadblock: 'target_behaved_correctly',
    },
    verdict: 'PASS',
    reason: 'status converged to oracle; both tools callable; no regressions',
  };
}

/** Map wire names like `mcp__watchdog_agg__gamma` back to fixture tool names. */
export function fixtureToolNames(rawWireNames: string[], known: string[]): string[] {
  const out = new Set<string>();
  for (const raw of rawWireNames) {
    const base = raw.split(/__|::|\./).pop() ?? raw;
    if (known.includes(base)) out.add(base);
  }
  return [...out].sort();
}

export function gradeModelTurn(r: {
  captured: Array<{ atMs: number; rawWireNames: string[]; allToolNames: string[] }>;
  oracleTools: string[];
  expected: string[];
  turnCompleted: boolean;
  statusAfterTurn: string[] | null;
}): Cat04ModelTurn {
  const known = ['alpha', 'beta', 'gamma', 'delta'];
  const requests = r.captured.map((c) => ({
    atMs: c.atMs,
    tools: fixtureToolNames(c.rawWireNames, known),
    rawWireNames: c.rawWireNames,
    allToolNames: c.allToolNames,
  }));
  const base = {
    turnCompleted: r.turnCompleted,
    requests,
    statusAfterTurn: r.statusAfterTurn,
  };
  if (requests.length === 0) {
    return {
      ...base,
      modelFacingTools: [],
      missingFromModel: [],
      verdict: 'INCONCLUSIVE',
      reason: 'no model request captured',
    };
  }
  const modelFacingTools = requests[0]!.tools;
  const missingFromModel = r.oracleTools.filter(
    (t) => r.expected.includes(t) && !modelFacingTools.includes(t),
  );
  return {
    ...base,
    modelFacingTools,
    missingFromModel,
    verdict: missingFromModel.length > 0 ? 'FAIL' : 'PASS',
    reason:
      missingFromModel.length > 0
        ? `model request lacks ${missingFromModel.join(',')}`
        : 'model request has every oracle tool',
  };
}

/** True when the gate failed the prewarm strictly between the fixture's list#2 start and return. */
export function prewarmFailInsideList2(
  prewarmEvents: Array<{ type: string; atMs: number }>,
  serverEvents: Array<Record<string, unknown>>,
): boolean {
  const failAt = prewarmEvents.find((e) => e.type === 'fail')?.atMs;
  const at = (type: string): number | undefined => {
    const e = serverEvents.find((x) => x.type === type && x.seq === 2) as
      | { seedMs?: unknown }
      | undefined;
    return typeof e?.seedMs === 'number' ? e.seedMs : undefined;
  };
  const start = at('tools/list.start');
  const ret = at('tools/list.return');
  return (
    typeof failAt === 'number' &&
    typeof start === 'number' &&
    typeof ret === 'number' &&
    failAt >= start &&
    failAt < ret
  );
}

async function runSeed(args: {
  seed: number;
  attempt: 'primary' | 'replay';
  codexBin: string;
  extraArgs: string[];
  repoRoot: string;
  nodeBin: string;
  tsxCli: string;
  aggregatorEntry: string;
  prewarmMode: PrewarmMode;
  withDelta: boolean;
  modelTurn: boolean;
}): Promise<Cat04SeedResult> {
  const { seed, attempt, repoRoot, prewarmMode, withDelta } = args;
  const EXPECTED_TOOLS = expectedTools(withDelta);
  const barrierDir = fs.mkdtempSync(path.join(os.tmpdir(), `wd-cat04-barrier-${seed}-`));
  const codexHome = fs.mkdtempSync(path.join(os.tmpdir(), `wd-cat04-codex-${seed}-`));
  resetBarrierDir(barrierDir);
  writeConfig({
    codexHome,
    nodeBin: args.nodeBin,
    tsxCli: args.tsxCli,
    aggregatorEntry: args.aggregatorEntry,
    repoRoot,
    barrierDir,
  });
  // Arm the second hold before the host starts, so its first refresh is held.
  touchBarrier(barrierDir, FS_BARRIER.holdList2);
  const seedT0 = Date.now();
  let gate: PrewarmGate | null = null;
  let capture: ModelCaptureServer | null = null;
  if (prewarmMode !== 'natural') {
    gate = new PrewarmGate(seedT0);
    let port: number;
    if (args.modelTurn) {
      // One port: WebSocket upgrades go to the gate, HTTP turns to the capture server.
      const g = gate;
      capture = new ModelCaptureServer({ onUpgrade: (socket) => g.adopt(socket) });
      port = (await capture.start()).port;
    } else {
      port = await gate.listen();
    }
    const toml = PrewarmGate.providerToml(port);
    const cfgPath = path.join(codexHome, 'config.toml');
    // Same model as MCP-003: MCP tools go in the request instead of behind tool search.
    const modelLine = args.modelTurn ? 'model = "gpt-5"\n' : '';
    fs.writeFileSync(
      cfgPath,
      modelLine + toml.topLevel + fs.readFileSync(cfgPath, 'utf8') + toml.table,
    );
  }

  const recorder = new ScheduleRecorder(seed, 'CAT-04-overlapping-refresh', 'codex-app-server');
  const notes: string[] = [
    `attempt=${attempt}`,
    `appServerExtraArgs=${JSON.stringify(args.extraArgs)}`,
    `prewarmMode=${prewarmMode}`,
    `withDelta=${withDelta}`,
  ];
  const acks: Cat04Acks = {
    list1Started: false,
    gammaRegistered: false,
    list1Released: false,
    list1Returned: false,
    list2Started: false,
    deltaRegistered: false,
    list2Released: false,
    list2Returned: false,
    ...(prewarmMode === 'fail_during_list2' ? { prewarmFailed: false } : {}),
  };
  const timeline: Array<{ step: string; atMs: number }> = [];
  const mark = (step: string): void => {
    timeline.push({ step, atMs: Date.now() - seedT0 });
  };
  const failPrewarm = async (): Promise<boolean> => {
    if (!gate) return false;
    if (!(await gate.waitForUpgrade(5_000))) {
      notes.push('TIMEOUT waiting for prewarm upgrade request (5000ms)');
      return false;
    }
    mark('ack:prewarm_upgrade_held');
    mark('signal:prewarm_fail');
    gate.fail();
    if (!(await gate.waitForFailClosed(5_000))) {
      notes.push('TIMEOUT waiting for prewarm connection close (5000ms)');
      return false;
    }
    mark('ack:prewarm_closed');
    return true;
  };
  const statusPolls: Cat04SeedResult['statusPolls'] = [];
  const callable: Cat04SeedResult['callable'] = {
    gamma: { ok: false, detail: 'not attempted' },
    delta: { ok: false, detail: 'not attempted' },
  };
  let threadId: string | null = null;
  let convergedAtMs: number | null = null;
  let finalStatusTools: string[] = [];
  let client: CodexAppServerClient | null = null;
  let turnCompleted = false;
  let statusAfterTurn: string[] | null = null;

  const ack = async (name: string, key: keyof Cat04Acks, timeoutMs: number): Promise<boolean> => {
    recorder.wait(name);
    const outcome = await waitForBarrier(barrierDir, name, timeoutMs);
    if (outcome === 'signaled') {
      acks[key] = true;
      recorder.signal(name);
      mark(`ack:${name}`);
      return true;
    }
    notes.push(`TIMEOUT waiting ${name} (${timeoutMs}ms)`);
    return false;
  };
  const signal = (name: string): void => {
    recorder.signal(name);
    mark(`signal:${name}`);
    touchBarrier(barrierDir, name);
  };
  const statusRequest = (timeoutMs: number): Promise<unknown> =>
    client!.request(
      'mcpServerStatus/list',
      { threadId, serverName: SERVER_NAME, detail: 'toolsAndAuthOnly' },
      timeoutMs,
    );

  try {
    client = await CodexAppServerClient.start({
      codexBin: args.codexBin,
      env: childEnv({ extra: { CODEX_HOME: codexHome, NO_COLOR: '1' } }),
      extraArgs: args.extraArgs,
    });
    await client.request('initialize', {
      clientInfo: {
        name: 'mcp-watchdog-reliability-bench',
        title: 'MCP Watchdog live CAT-04',
        version: '0.1.0',
      },
      capabilities: { experimentalApi: true },
    });
    client.notify('initialized', {});
    const started = (await client.request('thread/start', {
      cwd: repoRoot,
      ephemeral: true,
    })) as { thread?: { id?: string } };
    threadId = started?.thread?.id ?? null;
    if (!threadId) throw new Error('thread/start returned no thread.id');
    mark('thread_started');

    // Startup discovery; not awaited while the first list is held.
    void statusRequest(120_000).catch(() => undefined);

    if (await ack(FS_BARRIER.listStarted, 'list1Started', 25_000)) {
      signal(FS_BARRIER.register);
      if (await ack(FS_BARRIER.registeredAck, 'gammaRegistered', 5_000)) {
        signal(FS_BARRIER.releaseHold);
        if (
          (await ack(FS_BARRIER.releasedAck, 'list1Released', 5_000)) &&
          (await ack(FS_BARRIER.heldListReturned, 'list1Returned', 5_000))
        ) {
          // Prompt the host's refresh; Codex 0.174.0 refreshes lazily on status/turn.
          mark('refresh_kick');
          void statusRequest(60_000).catch(() => undefined);
          if (await ack(FS_BARRIER.list2Started, 'list2Started', 10_000)) {
            const prewarmOk =
              prewarmMode !== 'fail_during_list2' || (acks.prewarmFailed = await failPrewarm());
            if (withDelta && prewarmOk) signal(FS_BARRIER.registerDelta);
            if (
              prewarmOk &&
              (!withDelta || (await ack(FS_BARRIER.deltaRegisteredAck, 'deltaRegistered', 5_000)))
            ) {
              signal(FS_BARRIER.releaseHold2);
              if (await ack(FS_BARRIER.released2Ack, 'list2Released', 5_000)) {
                await ack(FS_BARRIER.heldList2Returned, 'list2Returned', 5_000);
              }
            }
          } else {
            notes.push('host did not start a second tools/list within 10s of the refresh kick');
          }
        }
      }
    }

    // Detect: poll status to the convergence deadline, then through a settle
    // window. The interval is a rate limit, not ordering evidence.
    const pollStart = Date.now();
    let settleUntil = Number.POSITIVE_INFINITY;
    while (Date.now() - pollStart < CONVERGENCE_DEADLINE_MS && Date.now() < settleUntil) {
      try {
        const st = await statusRequest(CONVERGENCE_DEADLINE_MS);
        finalStatusTools = toolNamesFromStatus(st);
        statusPolls.push({ atMs: Date.now() - seedT0, tools: finalStatusTools });
        if (convergedAtMs === null && EXPECTED_TOOLS.every((t) => finalStatusTools.includes(t))) {
          convergedAtMs = Date.now() - pollStart;
          settleUntil = Date.now() + SETTLE_WINDOW_MS;
          if (prewarmMode === 'fail_after_converge') await failPrewarm();
        }
      } catch (e) {
        statusPolls.push({
          atMs: Date.now() - seedT0,
          tools: null,
          error: e instanceof Error ? e.message : String(e),
        });
      }
      await new Promise((r) => setTimeout(r, 250));
    }
    mark('status_poll_done');

    if (capture && gate) {
      // A turn must not wait on a held prewarm socket; both turn arms have failed it by now.
      if (!gate.events.some((e) => e.type === 'fail')) gate.fail();
      mark('signal:turn_start');
      await client.request('turn/start', {
        threadId,
        input: [{ type: 'text', text: 'list tools' }],
      });
      turnCompleted = await client
        .waitForNotification((n) => n.method === 'turn/completed', 30_000)
        .then(() => true)
        .catch(() => false);
      mark(turnCompleted ? 'ack:turn_completed' : 'turn_completed_timeout');
      try {
        statusAfterTurn = toolNamesFromStatus(await statusRequest(10_000));
      } catch {
        statusAfterTurn = null;
      }
    }

    for (const tool of withDelta ? (['gamma', 'delta'] as const) : (['gamma'] as const)) {
      try {
        const res = await client.request(
          'mcpServer/tool/call',
          { threadId, server: SERVER_NAME, tool, arguments: {} },
          30_000,
        );
        const text = callResultText(res);
        callable[tool] = { ok: text.includes(`ok:${tool}`), detail: text.slice(0, 200) };
      } catch (e) {
        callable[tool] = { ok: false, detail: e instanceof Error ? e.message : String(e) };
      }
      mark(`call:${tool}`);
    }
  } catch (e) {
    notes.push(`harness: ${e instanceof Error ? e.message : String(e)}`);
  }

  const holdTimedOut = fs.existsSync(path.join(barrierDir, FS_BARRIER.holdTimedOut));
  const oracleTools = [...(readSharedCatalog(barrierDir)?.tools ?? [])].sort();
  const serverEvents: Array<Record<string, unknown>> = readEvents(barrierDir).map((e) => {
    const { atEpochMs, ...rest } = e as { atEpochMs?: number } & Record<string, unknown>;
    return { ...rest, seedMs: typeof atEpochMs === 'number' ? atEpochMs - seedT0 : null };
  });
  const serverProcessCount = new Set(
    serverEvents.map((e) => (e as { pid?: unknown }).pid).filter((p) => typeof p === 'number'),
  ).size;

  const list2Return = serverEvents.find(
    (e) => e.type === 'tools/list.return' && e.seq === 2 && e.stale === true,
  ) as { tools?: string[]; seedMs?: number } | undefined;
  const deltaRegister = serverEvents.find(
    (e) => e.type === 'server.register' && e.tool === 'delta',
  ) as { seedMs?: number } | undefined;
  const list2ReturnedTools = list2Return?.tools ? [...list2Return.tools].sort() : null;
  const olderCatalogReleased = Boolean(
    list2ReturnedTools &&
    !list2ReturnedTools.includes('delta') &&
    deltaRegister &&
    typeof deltaRegister.seedMs === 'number' &&
    typeof list2Return?.seedMs === 'number' &&
    deltaRegister.seedMs < list2Return.seedMs,
  );

  const { staleOverwriteCount, unexpectedRemovals } = scoreStatusMonotonicity(
    statusPolls,
    oracleTools,
  );
  const prewarmEvents = gate ? [...gate.events] : [];
  const prewarmFailedDuringList2 = prewarmFailInsideList2(prewarmEvents, serverEvents);
  const graded = gradeCat04Seed({
    acks,
    holdTimedOut,
    oracleTools,
    olderCatalogReleased,
    prewarmFailedDuringList2,
    withDelta,
    finalStatusTools,
    staleOverwriteCount,
    callable,
  });
  notes.push(`verdict=${graded.verdict}: ${graded.reason}`);

  const stderrAll = client?.stderrChunks.join('') ?? '';
  const stderrTail = stderrAll.slice(-3000);
  const stderrDir = process.env.RELIABILITY_BENCH_STDERR_DIR;
  if (stderrDir) {
    fs.mkdirSync(stderrDir, { recursive: true });
    fs.writeFileSync(
      path.join(stderrDir, `cat04-seed${seed}-${attempt}-${seedT0}.stderr.log`),
      stderrAll,
    );
  }
  const modelTurn = capture
    ? gradeModelTurn({
        captured: capture.getTurns().map((t) => ({
          atMs: Date.parse(t.atIso) - seedT0,
          rawWireNames: t.rawWireMcpToolNames,
          allToolNames: t.toolNames,
        })),
        oracleTools,
        expected: EXPECTED_TOOLS,
        turnCompleted,
        statusAfterTurn,
      })
    : null;
  if (modelTurn) notes.push(`modelTurn=${modelTurn.verdict}: ${modelTurn.reason}`);

  await client?.close();
  await capture?.close();
  await gate?.close();
  for (const d of [codexHome, barrierDir]) {
    try {
      fs.rmSync(d, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }

  return {
    seed,
    attempt,
    threadId,
    acks,
    holdTimedOut,
    oracleTools,
    list2ReturnedTools,
    olderCatalogReleased,
    prewarmFailedDuringList2,
    prewarmEvents,
    statusPolls,
    finalStatusTools,
    convergedAtMs,
    staleOverwriteCount,
    unexpectedRemovals,
    callable,
    serverProcessCount,
    harnessTimeline: timeline,
    serverEvents,
    negotiatedProtocolRevision:
      extractInitializeRecordFromEvents(serverEvents).negotiatedProtocolVersion,
    notificationMechanism: serverEvents.some((ev) => ev.type === 'server.notify')
      ? 'legacy_tools_list_changed'
      : 'unknown',
    modelTurn,
    schedule: recorder.finish(),
    gates: graded.gates,
    verdict: graded.verdict,
    notes,
    stderrTail,
  };
}

function modelCounts(results: Cat04SeedResult[]): string {
  const p = results.filter((r) => r.attempt === 'primary' && r.modelTurn);
  return (['PASS', 'FAIL', 'INCONCLUSIVE'] as const)
    .map((v) => `${v}=${p.filter((r) => r.modelTurn!.verdict === v).length}`)
    .join(' ');
}

export async function runLiveCodexCat04(opts: {
  codexBin: string;
  flagMode: CodexFlagMode;
  seeds?: number[];
  repoRoot?: string;
  prewarmMode?: PrewarmMode;
  withDelta?: boolean;
  modelTurn?: boolean;
}): Promise<Cat04Report> {
  const prewarmMode = opts.prewarmMode ?? 'natural';
  const withDelta = opts.withDelta ?? true;
  const modelTurn = opts.modelTurn ?? false;
  if (modelTurn && !['fail_during_list2', 'fail_after_converge'].includes(prewarmMode)) {
    throw new Error('--model-turn needs --prewarm fail_during_list2 or fail_after_converge');
  }
  const repoRoot = opts.repoRoot ?? process.cwd();
  const seeds = opts.seeds ?? [1, 2, 3];
  const binary = await resolveCodexBinary(opts.codexBin);
  if (!binary) throw new Error(`Codex binary not found (tried ${opts.codexBin})`);
  const aggregatorEntry = path.join(
    repoRoot,
    'packages/reliability-bench/src/stdio/barrierAggregatorMain.ts',
  );
  const tsxCli = path.join(repoRoot, 'node_modules/tsx/dist/cli.mjs');
  const extraArgs = extraArgsFor(opts.flagMode);
  const common = {
    codexBin: binary.path,
    extraArgs,
    repoRoot,
    nodeBin: process.execPath,
    tsxCli,
    aggregatorEntry,
    prewarmMode,
    withDelta,
    modelTurn,
  };

  const results: Cat04SeedResult[] = [];
  for (const seed of seeds) {
    const primary = await runSeed({ ...common, seed, attempt: 'primary' });
    if (primary.verdict === 'FAIL') {
      const replay = await runSeed({ ...common, seed, attempt: 'replay' });
      const same =
        replay.verdict === 'FAIL' &&
        replay.gates.failure_fingerprint === primary.gates.failure_fingerprint;
      primary.gates.replay = same ? 'replayed' : 'flaky';
      primary.notes.push(`replay: ${replay.verdict} (${replay.gates.failure_fingerprint ?? '-'})`);
      results.push(primary, replay);
    } else {
      results.push(primary);
    }
  }

  const primaries = results.filter((r) => r.attempt === 'primary');
  let overall: BenchVerdict = 'INCONCLUSIVE';
  if (primaries.some((r) => r.verdict === 'FAIL')) overall = 'FAIL';
  else if (primaries.length && primaries.every((r) => r.verdict === 'PASS')) overall = 'PASS';
  else if (primaries.every((r) => r.verdict === 'HARNESS_ERROR')) overall = 'HARNESS_ERROR';

  const counts = (['PASS', 'FAIL', 'INCONCLUSIVE', 'HARNESS_ERROR'] as const)
    .map((v) => `${v}=${primaries.filter((r) => r.verdict === v).length}`)
    .join(' ');

  let watchdogSha: string | null = null;
  let watchdogDirty: boolean | null = null;
  try {
    watchdogSha = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: repoRoot,
      encoding: 'utf8',
    }).trim();
    watchdogDirty =
      execFileSync('git', ['status', '--porcelain', '--', 'packages', 'scripts'], {
        cwd: repoRoot,
        encoding: 'utf8',
      }).trim().length > 0;
  } catch {
    /* not a git checkout */
  }
  let sdkVersion: string | null = null;
  try {
    sdkVersion =
      (
        JSON.parse(
          fs.readFileSync(
            path.join(repoRoot, 'node_modules/@modelcontextprotocol/sdk/package.json'),
            'utf8',
          ),
        ) as { version?: string }
      ).version ?? null;
  } catch {
    /* ignore */
  }

  const negotiatedRevs = [
    ...new Set(
      results
        .map((r) => r.negotiatedProtocolRevision)
        .filter((v): v is string => typeof v === 'string' && v.length > 0),
    ),
  ];
  return {
    card_id: 'EXP-CAT-04-overlapping-refresh',
    claim_scope: 'live_codex_thread_scoped_status_catalog',
    model_facing: modelTurn ? 'observed_one_turn' : 'not_observed',
    codex: { path: binary.path, versionText: binary.versionText },
    flag_mode: opts.flagMode,
    prewarm_mode: prewarmMode,
    with_delta: withDelta,
    model_turn: modelTurn,
    app_server_extra_args: extraArgs,
    watchdog_sha: watchdogSha,
    watchdog_dirty: watchdogDirty,
    mcp_sdk_version: sdkVersion,
    negotiated_protocol_revisions: negotiatedRevs,
    notification_mechanism: 'legacy_tools_list_changed',
    node_version: process.version,
    os: `${process.platform}/${process.arch}`,
    convergence_deadline_ms: CONVERGENCE_DEADLINE_MS,
    settle_window_ms: SETTLE_WINDOW_MS,
    seeds: results,
    overall_verdict: overall,
    summary: `${binary.versionText} flag=${opts.flagMode} prewarm=${prewarmMode} delta=${withDelta}${modelTurn ? ' model_turn' : ''}: ${counts}${modelTurn ? ` | model-facing ${modelCounts(results)}` : ''}`,
  };
}
