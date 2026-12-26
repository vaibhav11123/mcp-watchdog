/**
 * Live CAT-02 against Codex app-server with FS-barrier Scenario B.
 * Grades thread-scoped mcpServerStatus/list only — not model-facing tools.
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CodexAppServerClient } from '../adapters/codexAppServer';
import { buildCodexAppServerExtraArgs, resolveCodexBinary } from '../adapters/codex';
import { childEnv } from '../hygiene/childEnv';
import { extractInitializeRecordFromEvents } from '../provenance';
import {
  catalogRaceVerdict,
  scoreCatalogRaceGates,
  type BenchVerdict,
  type SeedGates,
} from '../gates';
import { ScheduleRecorder, type RecordedSchedule } from '../schedule';
import {
  FS_BARRIER,
  readEvents,
  readSharedCatalog,
  resetBarrierDir,
  touchBarrier,
  waitForBarrier,
} from '../stdio/fsBarrier';

export const SERVER_NAME = 'watchdog_agg';
const CONVERGENCE_DEADLINE_MS = 15_000;

interface ReachAck {
  listStarted: boolean;
  registered: boolean;
  /** Held tools/list released by the harness barrier (not by the fixture's hold timeout). */
  released: boolean;
  heldListReturned: boolean;
}

export interface LiveCodexCat02SeedResult {
  seed: number;
  threadId: string | null;
  statusBefore: unknown;
  statusAfter: unknown;
  toolsBefore: string[];
  toolsAfter: string[];
  gammaBefore: boolean;
  gammaAfter: boolean;
  gammaCallable: boolean | null;
  observationMethod: 'mcpServerStatus/list+threadId';
  observedHostFacing: boolean;
  reachAck: ReachAck;
  /** Shared fixture catalog after the run — independent of the host under test. */
  oracleTools?: string[];
  convergenceDeadlineMs?: number;
  convergedAtMs?: number | null;
  statusPolls?: Array<{ atMs: number; tools: string[] | null; error?: string }>;
  serverProcessCount?: number;
  harnessTimeline?: Array<{ step: string; atMs: number }>;
  serverEvents?: Array<Record<string, unknown>>;
  negotiatedProtocolRevision?: string | null;
  notificationMechanism?: string;
  schedule: RecordedSchedule | null;
  gates: SeedGates;
  verdict: BenchVerdict;
  notes: string[];
  stderrTail: string;
}

export interface LiveCodexCat02Report {
  card_id: string;
  claim_scope: 'live_codex_thread_scoped_status_catalog';
  claim: string;
  codex: { path: string; versionText: string };
  app_server_extra_args: string[];
  watchdog_sha: string | null;
  mcp_sdk_version: string | null;
  negotiated_protocol_revisions?: string[];
  notification_mechanism?: string;
  node_version: string;
  convergence_deadline_ms: number;
  sdk_note: string;
  os: string;
  watchdog_cwd: string;
  seeds: LiveCodexCat02SeedResult[];
  reproduction_rate: number | null;
  overall_verdict: BenchVerdict;
  artifact_caveat: string;
}

export function toolNamesFromStatus(data: unknown): string[] {
  if (!data || typeof data !== 'object') return [];
  const rows = (data as { data?: unknown }).data;
  if (!Array.isArray(rows)) return [];
  const names = new Set<string>();
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const tools = (row as { tools?: Record<string, unknown> }).tools;
    if (tools && typeof tools === 'object') {
      for (const k of Object.keys(tools)) names.add(k);
    }
  }
  return [...names].sort();
}

export function writeConfig(args: {
  codexHome: string;
  nodeBin: string;
  tsxCli: string;
  aggregatorEntry: string;
  repoRoot: string;
  barrierDir: string;
}): void {
  const { codexHome, nodeBin, tsxCli, aggregatorEntry, repoRoot, barrierDir } = args;
  const config = `# Isolated Codex home — barrier Scenario B (status-catalog claim)
[mcp_servers.${SERVER_NAME}]
command = ${JSON.stringify(nodeBin)}
args = [${JSON.stringify(tsxCli)}, ${JSON.stringify(aggregatorEntry)}]
cwd = ${JSON.stringify(repoRoot)}

[mcp_servers.${SERVER_NAME}.env]
RELIABILITY_BENCH_BARRIER_DIR = ${JSON.stringify(barrierDir)}
`;
  fs.writeFileSync(path.join(codexHome, 'config.toml'), config, 'utf8');
}

function gradeBarrierSeed(args: {
  observedHostFacing: boolean;
  reachOk: boolean;
  oracleHasGamma: boolean;
  toolsMid: string[];
  toolsAfter: string[];
  gammaCallable: boolean | null;
  notes: string[];
}): { gates: SeedGates; verdict: BenchVerdict } {
  if (args.reachOk && !args.oracleHasGamma) {
    const gates = scoreCatalogRaceGates({
      staleOverwriteDetected: 'inconclusive',
      notificationReachedClient: 'inconclusive',
      hostRequestedUpdatedCatalog: 'inconclusive',
      hostFacingAvailable: args.observedHostFacing,
    });
    gates.blocking_precondition = 'fixture_oracle';
    gates.diagnostic_evidence = 'shared fixture catalog lacks gamma — fixture did not apply';
    args.notes.push('Oracle lacks gamma — INCONCLUSIVE (fixture, not host)');
    return { gates, verdict: 'INCONCLUSIVE' };
  }
  if (!args.reachOk) {
    const gates = scoreCatalogRaceGates({
      staleOverwriteDetected: 'inconclusive',
      notificationReachedClient: 'inconclusive',
      hostRequestedUpdatedCatalog: 'inconclusive',
      barrierTimeout: true,
      hostFacingAvailable: args.observedHostFacing,
    });
    gates.blocking_precondition = 'barrier_reach';
    gates.diagnostic_evidence =
      'list_started/registered/released/held_list_returned ACKs incomplete';
    args.notes.push('Reach incomplete — INCONCLUSIVE (no status-catalog FAIL)');
    return { gates, verdict: 'INCONCLUSIVE' };
  }

  if (!args.observedHostFacing) {
    const gates = scoreCatalogRaceGates({
      staleOverwriteDetected: 'inconclusive',
      notificationReachedClient: true,
      hostRequestedUpdatedCatalog: true,
      hostFacingAvailable: false,
    });
    args.notes.push('Reach OK but status catalog unobservable');
    return { gates, verdict: 'INCONCLUSIVE' };
  }

  const midHas = args.toolsMid.includes('gamma');
  const afterHas = args.toolsAfter.includes('gamma');
  // Dual-snapshot Detect: fresher mid-hold catalog overwritten by post-release stale apply.
  let staleOverwriteDetected: boolean | 'inconclusive';
  if (midHas && !afterHas) {
    staleOverwriteDetected = true;
    args.notes.push(
      'STATUS-CATALOG FAIL: mid-hold had gamma, post-release status lost it (stale overwrite)',
    );
  } else if (!afterHas) {
    staleOverwriteDetected = true;
    args.notes.push(
      'STATUS-CATALOG FAIL candidate: after barrier Reach, status lacks gamma (server registered it)',
    );
    if (args.gammaCallable) {
      args.notes.push('DIAGNOSTIC: gamma callable while absent from status catalog');
    }
  } else {
    staleOverwriteDetected = false;
    args.notes.push(
      midHas
        ? 'status catalog kept gamma mid→post — PASS for status-catalog claim'
        : 'status catalog contains gamma after barrier race — PASS for status-catalog claim',
    );
  }

  const gates = scoreCatalogRaceGates({
    staleOverwriteDetected,
    notificationReachedClient: true,
    hostRequestedUpdatedCatalog: true,
    hostFacingAvailable: true,
  });
  gates.diagnostic_evidence = `toolsMid=${args.toolsMid.join(',') || '(none)'}; toolsAfter=${args.toolsAfter.join(',') || '(none)'}; gammaCallable=${String(args.gammaCallable)}`;
  const verdict = catalogRaceVerdict({
    hostFacingAvailable: true,
    staleOverwriteDetected,
    expectFail: true,
  });
  return { gates, verdict };
}

export async function runLiveCodexCat02(opts: {
  cardId?: string;
  seeds?: number[];
  codexBin?: string;
  repoRoot?: string;
}): Promise<LiveCodexCat02Report> {
  const cardId = opts.cardId ?? 'EXP-CAT-02-stale-overwrite';
  const seeds = opts.seeds ?? [1, 2, 3];
  const repoRoot = opts.repoRoot ?? process.cwd();
  const preferred =
    opts.codexBin ||
    process.env.CODEX_BIN ||
    path.join(repoRoot, '.tools/codex-pin/node_modules/@openai/codex/bin/codex.js');
  const binary = await resolveCodexBinary(preferred);
  if (!binary) {
    throw new Error(`Codex binary not found (tried ${preferred})`);
  }

  const aggregatorEntry = path.join(
    repoRoot,
    'packages/reliability-bench/src/stdio/barrierAggregatorMain.ts',
  );
  if (!fs.existsSync(aggregatorEntry)) {
    throw new Error(`aggregator entry missing: ${aggregatorEntry}`);
  }
  const nodeBin = process.execPath;
  const tsxCli = path.join(repoRoot, 'node_modules/tsx/dist/cli.mjs');
  if (!fs.existsSync(tsxCli)) {
    throw new Error(`tsx CLI missing: ${tsxCli}`);
  }

  const appServerExtraArgs = await buildCodexAppServerExtraArgs(binary.path);
  const results: LiveCodexCat02SeedResult[] = [];

  for (const seed of seeds) {
    const barrierDir = fs.mkdtempSync(path.join(os.tmpdir(), `wd-barrier-${seed}-`));
    const codexHome = fs.mkdtempSync(path.join(os.tmpdir(), `wd-codex-cat02-${seed}-`));
    resetBarrierDir(barrierDir);
    writeConfig({
      codexHome,
      nodeBin,
      tsxCli,
      aggregatorEntry,
      repoRoot,
      barrierDir,
    });

    const recorder = new ScheduleRecorder(seed, 'CAT-02-B-barrier', 'codex-app-server');
    const notes: string[] = [];
    let client: CodexAppServerClient | null = null;
    const reachAck: ReachAck = {
      listStarted: false,
      registered: false,
      released: false,
      heldListReturned: false,
    };
    const seedT0 = Date.now();
    const timeline: Array<{ step: string; atMs: number }> = [];
    const mark = (step: string): void => {
      timeline.push({ step, atMs: Date.now() - seedT0 });
    };

    try {
      client = await CodexAppServerClient.start({
        codexBin: binary.path,
        env: childEnv({ extra: { CODEX_HOME: codexHome, NO_COLOR: '1' } }),
        extraArgs: appServerExtraArgs,
      });
      notes.push(`appServerExtraArgs=${JSON.stringify(appServerExtraArgs)}`);

      await client.request('initialize', {
        clientInfo: {
          name: 'mcp-watchdog-reliability-bench',
          title: 'MCP Watchdog live CAT-02 barrier',
          version: '0.1.0',
        },
        capabilities: { experimentalApi: true },
      });
      client.notify('initialized', {});

      const started = (await client.request('thread/start', {
        cwd: repoRoot,
        ephemeral: true,
      })) as { thread?: { id?: string } };
      const threadId = started?.thread?.id ?? null;
      if (!threadId) {
        notes.push('thread/start returned no thread.id');
        results.push({
          seed,
          threadId: null,
          statusBefore: null,
          statusAfter: null,
          toolsBefore: [],
          toolsAfter: [],
          gammaBefore: false,
          gammaAfter: false,
          gammaCallable: null,
          observationMethod: 'mcpServerStatus/list+threadId',
          observedHostFacing: false,
          reachAck,
          schedule: recorder.finish(),
          gates: scoreCatalogRaceGates({
            staleOverwriteDetected: 'inconclusive',
            notificationReachedClient: 'inconclusive',
            hostRequestedUpdatedCatalog: 'inconclusive',
            hostFacingAvailable: false,
          }),
          verdict: 'INCONCLUSIVE',
          notes,
          stderrTail: client.stderrChunks.join('').slice(-4000),
        });
        continue;
      }
      notes.push(`threadId=${threadId}`);
      notes.push(`barrierDir=${barrierDir}`);

      // Brief ready wait — preserve Codex ~30s tools/list startup budget.
      try {
        await client.waitForNotification(
          (n) =>
            n.method === 'mcpServer/startupStatus/updated' &&
            Boolean(
              n.params &&
              typeof n.params === 'object' &&
              (n.params as { name?: string; status?: string }).name === SERVER_NAME &&
              (n.params as { status?: string }).status === 'ready',
            ),
          8_000,
        );
        notes.push('mcpServer ready');
      } catch {
        notes.push('no ready notification in 8s; kicking discovery');
      }

      // Kick discovery; do not await while list may be held.
      void client
        .request(
          'mcpServer/tool/call',
          { threadId, server: SERVER_NAME, tool: 'alpha', arguments: {} },
          120_000,
        )
        .then(() => notes.push('alpha call settled'))
        .catch((e) => notes.push(`alpha call: ${e instanceof Error ? e.message : String(e)}`));

      void client
        .request(
          'mcpServerStatus/list',
          { threadId, serverName: SERVER_NAME, detail: 'toolsAndAuthOnly' },
          120_000,
        )
        .catch(() => undefined);

      recorder.wait(FS_BARRIER.listStarted);
      const listOutcome = await waitForBarrier(barrierDir, FS_BARRIER.listStarted, 25_000);
      if (listOutcome === 'timeout') {
        notes.push('TIMEOUT waiting list_started — Codex may not have issued tools/list');
      } else {
        reachAck.listStarted = true;
        recorder.signal(FS_BARRIER.listStarted);
        mark('ack:list_started');
        notes.push('ACK list_started');
      }

      let statusMid: unknown = null;
      let toolsMid: string[] = [];

      if (reachAck.listStarted) {
        // Finish Reach well under Codex tools/list startup timeout (~30s).
        recorder.signal(FS_BARRIER.register);
        touchBarrier(barrierDir, FS_BARRIER.register);
        const regOutcome = await waitForBarrier(barrierDir, FS_BARRIER.registeredAck, 5_000);
        if (regOutcome === 'timeout') {
          notes.push('TIMEOUT waiting registered_ack');
        } else {
          reachAck.registered = true;
          recorder.signal(FS_BARRIER.registeredAck);
          mark('ack:registered');
          notes.push('ACK registered_ack (gamma + list_changed)');
        }

        // Dual-snapshot Detect: mid pull while held — hard-capped so we
        // still release well under Codex ~30s tools/list startup timeout.
        mark('mid_status_request');
        try {
          statusMid = await Promise.race([
            client.request(
              'mcpServerStatus/list',
              { threadId, serverName: SERVER_NAME, detail: 'toolsAndAuthOnly' },
              3_000,
            ),
            new Promise((_, reject) =>
              setTimeout(() => reject(new Error('mid-hold status soft-timeout 3s')), 3_000),
            ),
          ]);
          toolsMid = toolNamesFromStatus(statusMid);
          notes.push(`status mid-hold (post-notify) tools=${toolsMid.join(',') || '(none)'}`);
        } catch (e) {
          notes.push(`status mid-hold: ${e instanceof Error ? e.message : String(e)}`);
        }
        mark('mid_status_done');

        mark('release_signal');
        recorder.signal(FS_BARRIER.releaseHold);
        touchBarrier(barrierDir, FS_BARRIER.releaseHold);
        const relAck = await waitForBarrier(barrierDir, FS_BARRIER.releasedAck, 5_000);
        const timedOut = fs.existsSync(path.join(barrierDir, FS_BARRIER.holdTimedOut));
        if (relAck === 'signaled' && !timedOut) {
          reachAck.released = true;
          mark('ack:list_hold_released');
          notes.push('ACK list_hold_released (held tools/list released by barrier, not timeout)');
        } else {
          notes.push(
            `release not ACKed by barrier (ack=${relAck}, holdTimedOut=${String(timedOut)})`,
          );
        }
        const returned = await waitForBarrier(barrierDir, FS_BARRIER.heldListReturned, 5_000);
        if (returned === 'signaled') {
          reachAck.heldListReturned = true;
          mark('ack:held_list_returned');
          notes.push('ACK held_list_returned (stale [alpha,beta] handed to transport)');
        } else {
          notes.push('TIMEOUT waiting held_list_returned');
        }
      }

      // Detect: poll thread-scoped status until gamma appears or the deadline
      // passes. Polling interval is a rate limit, not ordering evidence.
      const statusBefore: unknown = statusMid;
      const toolsBefore: string[] = toolsMid;
      let statusAfter: unknown = null;
      let toolsAfter: string[] = [];
      let convergedAtMs: number | null = null;
      const statusPolls: Array<{ atMs: number; tools: string[] | null; error?: string }> = [];
      const pollStart = Date.now();
      while (Date.now() - pollStart < CONVERGENCE_DEADLINE_MS) {
        try {
          statusAfter = await client.request(
            'mcpServerStatus/list',
            { threadId, serverName: SERVER_NAME, detail: 'toolsAndAuthOnly' },
            CONVERGENCE_DEADLINE_MS,
          );
          toolsAfter = toolNamesFromStatus(statusAfter);
          statusPolls.push({ atMs: Date.now() - seedT0, tools: toolsAfter });
          if (toolsAfter.includes('gamma')) {
            convergedAtMs = Date.now() - pollStart;
            break;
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
      notes.push(
        `status post-release tools=${toolsAfter.join(',') || '(none)'} polls=${statusPolls.length} convergedAtMs=${String(convergedAtMs)}`,
      );

      const oracle = readSharedCatalog(barrierDir);
      const oracleTools = [...(oracle?.tools ?? [])].sort();
      notes.push(`oracle (shared fixture catalog) tools=${oracleTools.join(',') || '(missing)'}`);

      let gammaCallable: boolean | null = null;
      try {
        await client.request(
          'mcpServer/tool/call',
          { threadId, server: SERVER_NAME, tool: 'gamma', arguments: {} },
          30_000,
        );
        gammaCallable = true;
        notes.push('gamma callable=true');
      } catch (e) {
        gammaCallable = false;
        notes.push(`gamma callable=false (${e instanceof Error ? e.message : String(e)})`);
      }
      mark('gamma_call_done');

      const observedHostFacing =
        toolsAfter.length > 0 ||
        toolsBefore.length > 0 ||
        (Array.isArray((statusAfter as { data?: unknown } | null)?.data) &&
          ((statusAfter as { data: unknown[] }).data?.length ?? 0) > 0);

      const serverEvents = readEvents(barrierDir).map((e) => {
        const { atEpochMs, ...rest } = e as { atEpochMs?: number } & Record<string, unknown>;
        return {
          ...rest,
          seedMs: typeof atEpochMs === 'number' ? atEpochMs - seedT0 : null,
        };
      });
      const serverPids = [...new Set(serverEvents.map((e) => (e as { pid?: unknown }).pid))].filter(
        (p): p is number => typeof p === 'number',
      );
      try {
        const dbg = fs.readFileSync(path.join(barrierDir, 'debug.log'), 'utf8');
        notes.push(`agg_debug:\n${dbg.trim()}`);
      } catch {
        notes.push('agg_debug: (missing)');
      }
      notes.push(`server processes spawned by host=${serverPids.length}`);

      const reachOk =
        reachAck.listStarted &&
        reachAck.registered &&
        reachAck.released &&
        reachAck.heldListReturned;
      const graded = gradeBarrierSeed({
        observedHostFacing,
        reachOk,
        oracleHasGamma: oracleTools.includes('gamma'),
        toolsMid,
        toolsAfter,
        gammaCallable,
        notes,
      });

      const schedule = recorder.finish();
      const rawEvents = serverEvents as Array<Record<string, unknown>>;
      const initRec = extractInitializeRecordFromEvents(rawEvents);
      const notifySent = rawEvents.some((ev) => ev.type === 'server.notify');
      results.push({
        seed,
        threadId,
        statusBefore,
        statusAfter,
        toolsBefore,
        toolsAfter,
        gammaBefore: toolsBefore.includes('gamma'),
        gammaAfter: toolsAfter.includes('gamma'),
        gammaCallable,
        observationMethod: 'mcpServerStatus/list+threadId',
        observedHostFacing,
        reachAck,
        oracleTools,
        convergenceDeadlineMs: CONVERGENCE_DEADLINE_MS,
        convergedAtMs,
        statusPolls,
        serverProcessCount: serverPids.length,
        harnessTimeline: timeline,
        serverEvents,
        negotiatedProtocolRevision: initRec.negotiatedProtocolVersion,
        notificationMechanism: notifySent ? 'legacy_tools_list_changed' : 'unknown',
        schedule,
        gates: graded.gates,
        verdict: graded.verdict,
        notes,
        stderrTail: client.stderrChunks.join('').slice(-4000),
      });
    } catch (e) {
      notes.push(e instanceof Error ? e.message : String(e));
      results.push({
        seed,
        threadId: null,
        statusBefore: null,
        statusAfter: null,
        toolsBefore: [],
        toolsAfter: [],
        gammaBefore: false,
        gammaAfter: false,
        gammaCallable: null,
        observationMethod: 'mcpServerStatus/list+threadId',
        observedHostFacing: false,
        reachAck,
        schedule: recorder.finish(),
        gates: scoreCatalogRaceGates({
          staleOverwriteDetected: 'inconclusive',
          notificationReachedClient: 'inconclusive',
          hostRequestedUpdatedCatalog: 'inconclusive',
          hostFacingAvailable: false,
        }),
        verdict: 'HARNESS_ERROR',
        notes,
        stderrTail: client?.stderrChunks.join('').slice(-4000) ?? '',
      });
    } finally {
      await client?.close();
      try {
        fs.rmSync(codexHome, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
      try {
        fs.rmSync(barrierDir, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    }
  }

  const graded = results.filter((r) => r.verdict === 'FAIL' || r.verdict === 'PASS');
  const fails = graded.filter((r) => r.verdict === 'FAIL').length;
  const reproduction_rate = graded.length ? fails / graded.length : null;

  let overall_verdict: BenchVerdict = 'INCONCLUSIVE';
  if (results.every((r) => r.verdict === 'HARNESS_ERROR')) {
    overall_verdict = 'HARNESS_ERROR';
  } else if (results.length && results.every((r) => r.verdict === 'FAIL')) {
    overall_verdict = 'FAIL';
  } else if (results.length && results.every((r) => r.verdict === 'PASS')) {
    overall_verdict = 'PASS';
  } else if (graded.length && fails === graded.length) {
    overall_verdict = 'FAIL';
  } else if (graded.length && fails === 0) {
    overall_verdict = 'PASS';
  }

  const anyFail = results.some((r) => r.verdict === 'FAIL');
  const anyPass = results.some((r) => r.verdict === 'PASS');
  let claim: string;
  if (
    anyFail &&
    !results.some((r) => r.verdict === 'INCONCLUSIVE' || r.verdict === 'HARNESS_ERROR')
  ) {
    claim =
      'Codex status-catalog finding: barrier Reach held and thread-scoped status lacked gamma after register+list_changed. NOT a model-facing tool claim.';
  } else if (anyPass && !anyFail && overall_verdict === 'PASS') {
    claim =
      'Codex status-catalog PASS under barrier Scenario B (status showed gamma). Model-facing still unproven.';
  } else {
    claim =
      'CAT-02 status-catalog INCONCLUSIVE or mixed — see seed Reach ACKs. Not a model-facing claim. Fixtures are not this result.';
  }

  let watchdogSha: string | null = null;
  try {
    watchdogSha = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: repoRoot,
      encoding: 'utf8',
    }).trim();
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
    card_id: cardId,
    claim_scope: 'live_codex_thread_scoped_status_catalog',
    claim,
    codex: { path: binary.path, versionText: binary.versionText },
    app_server_extra_args: appServerExtraArgs,
    watchdog_sha: watchdogSha,
    mcp_sdk_version: sdkVersion,
    negotiated_protocol_revisions: negotiatedRevs,
    notification_mechanism: 'legacy_tools_list_changed',
    node_version: process.version,
    convergence_deadline_ms: CONVERGENCE_DEADLINE_MS,
    sdk_note: 'barrier Scenario B; grade mcpServerStatus/list+threadId only',
    os: `${process.platform}/${process.arch}`,
    watchdog_cwd: repoRoot,
    seeds: results,
    reproduction_rate,
    overall_verdict,
    artifact_caveat:
      'Thread-scoped status catalog (mcpServerStatus/list + threadId) only. The model-facing tool list is not observed by this run.',
  };
}
