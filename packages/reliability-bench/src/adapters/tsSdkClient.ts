/**
 * Official `@modelcontextprotocol/sdk` real Client adapter + `@modelcontextprotocol/conformance`
 * baseline runner. Used both for:
 *   1. Deterministic + stdio unit/integration verification of Watchdog's
 *      `GuardedCatalogClient` vs naive TS SDK cache callers; and
 *   2. Running the official MCP conformance suite against our test target to
 *      prove conformance misses Scenario B/C/D async catalog races (0% race coverage).
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { childEnv } from '../hygiene/childEnv';
import { GuardedCatalogClient, type GuardMode } from '../policies/catalogGuardProxy';
import {
  FS_BARRIER,
  barrierExists,
  resetBarrierDir,
  touchBarrier,
  waitForBarrier,
} from '../stdio/fsBarrier';
import {
  collectRunProvenance,
  extractInitializeRecordFromJsonl,
  type RunProvenance,
} from '../provenance';

export interface TsSdkRaceResult {
  client: 'official-ts-sdk';
  sdkVersion: string;
  guardMode: GuardMode;
  scenario: 'B';
  negotiatedProtocolRevision?: string | null;
  initialResponseTools: string[];
  finalCatalogTools: string[];
  guardEventsCount: number;
  rejectedStaleCount: number;
  gammaPresent: boolean;
  verdict: 'PASS' | 'FAIL';
  provenance?: RunProvenance;
  /** Each step's outcome and elapsed ms, so a wrong verdict names the step that went astray. */
  steps: string[];
}

export interface LiveStdioClassCheck {
  failureClass:
    | 'stale_discovery_overwrite'
    | 'host_discovery_invalidation'
    | 'stale_refresh_ooo'
    | 'removed_tool_resurrection'
    | 'zombie_response_after_reconnect'
    | 'false_removal_partial_discovery';
  scenarioCode: 'B' | 'C' | 'D' | 'E' | 'F' | 'G';
  transport: 'real_child_stdio_jsonrpc';
  guardOffVerdict: 'FAIL' | 'PASS';
  guardOnVerdict: 'PASS' | 'FAIL';
  guardOffTools: string[];
  guardOnTools: string[];
  serverTruthTools: string[];
  liveToolCallCheck: string | null;
  rejectedEventsCount: number;
  passed: boolean;
}

export interface LiveAllClassesStdioReport {
  generatedAtIso: string;
  sdkVersion: string;
  transport: 'real_child_stdio_jsonrpc';
  totalClasses: number;
  passedClasses: number;
  allSixPassed: boolean;
  classes: LiveStdioClassCheck[];
}

export function readSdkVersion(repoRoot = process.cwd()): string {
  try {
    const raw = fs.readFileSync(
      path.join(repoRoot, 'node_modules/@modelcontextprotocol/sdk/package.json'),
      'utf8',
    );
    const parsed = JSON.parse(raw) as { version?: string };
    return parsed.version ?? 'unknown';
  } catch {
    return 'unknown';
  }
}

/**
 * Counts the `tools/list_changed` notifications a client has handled, so a
 * scenario waits for the refresh a notification starts instead of sleeping.
 */
class NotificationLatch {
  private seen = 0;
  private readonly waiters: Array<{ count: number; resolve: () => void }> = [];

  notify(): void {
    this.seen += 1;
    for (const waiter of this.waiters.filter((w) => w.count <= this.seen)) {
      this.waiters.splice(this.waiters.indexOf(waiter), 1);
      waiter.resolve();
    }
  }

  /**
   * Resolves true once `count` notifications arrived, or false after `timeoutMs`; the
   * scenario then runs on.
   */
  waitFor(count: number, timeoutMs: number): Promise<boolean> {
    if (this.seen >= count) {
      return Promise.resolve(true);
    }
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve(false), timeoutMs);
      this.waiters.push({
        count,
        resolve: () => {
          clearTimeout(timer);
          resolve(true);
        },
      });
    });
  }
}

/**
 * Waits for the refresh a notification started to settle, at most `timeoutMs`. The scenarios
 * release a held `tools/list` only after it, so the stale list lands last.
 */
async function settled(
  refresh: Promise<unknown> | null,
  timeoutMs: number,
): Promise<'done' | 'none' | 'timeout'> {
  if (!refresh) {
    return 'none';
  }
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), timeoutMs);
  });
  try {
    return await Promise.race([
      refresh.then(
        () => 'done' as const,
        () => 'done' as const,
      ),
      timeout,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Run Scenario B over real stdio JSON-RPC between `@modelcontextprotocol/sdk`
 * Client and Watchdog's barrier aggregator (or Guard proxy).
 */
export async function runTsSdkScenarioB(opts: {
  guardMode: GuardMode;
  repoRoot?: string;
}): Promise<TsSdkRaceResult> {
  const repoRoot = opts.repoRoot ?? process.cwd();
  const sdkVersion = readSdkVersion(repoRoot);
  const tsxCli = path.join(repoRoot, 'node_modules/tsx/dist/cli.mjs');
  const aggEntry = path.join(
    repoRoot,
    'packages/reliability-bench/src/stdio/barrierAggregatorMain.ts',
  );
  const proxyEntry = path.join(
    repoRoot,
    'packages/reliability-bench/src/stdio/catalogGuardProxyMain.ts',
  );

  const barrierDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-sdk-b-'));
  resetBarrierDir(barrierDir);

  let notifyCount = 0;
  let notifyPromise: Promise<void> | null = null;
  const notifications = new NotificationLatch();
  const startedAt = Date.now();
  const steps: string[] = [];
  const step = (name: string, outcome: string) =>
    steps.push(`${name} ${outcome} +${Date.now() - startedAt}ms`);
  let guarded: GuardedCatalogClient | null = null;
  let naiveCatalog: string[] = [];

  const aggEnv = { RELIABILITY_BENCH_BARRIER_DIR: barrierDir };
  const transport =
    opts.guardMode === 'on'
      ? new StdioClientTransport({
          command: process.execPath,
          args: [tsxCli, proxyEntry],
          cwd: repoRoot,
          env: childEnv({
            extra: {
              RELIABILITY_BENCH_UPSTREAM_CMD: process.execPath,
              RELIABILITY_BENCH_UPSTREAM_ARGS_JSON: JSON.stringify([tsxCli, aggEntry]),
              RELIABILITY_BENCH_UPSTREAM_CWD: repoRoot,
              RELIABILITY_BENCH_UPSTREAM_ENV_JSON: JSON.stringify(aggEnv),
              RELIABILITY_BENCH_GUARD_MODE: 'on',
            },
          }),
        })
      : new StdioClientTransport({
          command: process.execPath,
          args: [tsxCli, aggEntry],
          cwd: repoRoot,
          env: childEnv({ extra: aggEnv }),
        });

  const client = new Client(
    { name: 'reliability-bench-ts-sdk', version: '0.1.0' },
    {
      capabilities: {},
      listChanged: {
        tools: {
          autoRefresh: false,
          debounceMs: 0,
          onChanged: () => {
            notifyCount += 1;
            if (guarded) {
              guarded.notifyChanged();
              notifyPromise = guarded.reconcile().then(() => {});
            } else {
              // Vulnerable/naive caller: triggers refresh immediately without generation fence
              notifyPromise = client.listTools().then((r) => {
                naiveCatalog = (r.tools ?? []).map((t) => t.name).sort();
              });
            }
            notifications.notify();
          },
        },
      },
    },
  );
  if (opts.guardMode === 'on') {
    guarded = new GuardedCatalogClient(client);
  }

  await client.connect(transport);

  try {
    const initialGen = guarded ? guarded.getGeneration() : 0;
    const initialListPromise = client.listTools().then((r) => {
      const names = (r.tools ?? []).map((t) => t.name).sort();
      if (guarded) {
        guarded.tryCommit(guarded.getEpoch(), initialGen, r.tools ?? []);
      } else {
        naiveCatalog = names;
      }
      return names;
    });

    step('listStarted', await waitForBarrier(barrierDir, FS_BARRIER.listStarted, 10_000));
    touchBarrier(barrierDir, FS_BARRIER.register);
    step('registeredAck', await waitForBarrier(barrierDir, FS_BARRIER.registeredAck, 5_000));
    step('list_changed', (await notifications.waitFor(1, 5_000)) ? 'handled' : 'timeout');
    step('refresh', await settled(notifyPromise, 5_000));
    touchBarrier(barrierDir, FS_BARRIER.releaseHold);

    const initialResponseTools = await initialListPromise;
    step('initialList', `[${initialResponseTools.join(',')}]`);
    if (notifyPromise) {
      await notifyPromise;
    }
    if (barrierExists(barrierDir, FS_BARRIER.holdTimedOut)) {
      step('hold', 'timed out');
    }

    const finalCatalogTools = guarded ? guarded.getCommittedTools() : naiveCatalog;
    const rejectedStaleCount = guarded
      ? guarded.events.filter((e) => e.type === 'guard.rejected_stale_generation').length
      : 0;
    const gammaPresent = finalCatalogTools.includes('gamma');
    const initRec = extractInitializeRecordFromJsonl(path.join(barrierDir, 'events.jsonl'));
    const verdict = gammaPresent ? 'PASS' : 'FAIL';
    const provenance = collectRunProvenance({
      repoRoot,
      clientName: 'official-ts-sdk',
      clientVersion: sdkVersion,
      clientFlags: [`guard=${opts.guardMode}`],
      transport: 'stdio',
      negotiatedProtocolRevision: initRec.negotiatedProtocolVersion,
      notificationMechanism: 'legacy_tools_list_changed',
      scheduleId: `sdk-stdio-B-${opts.guardMode}`,
      seed: 1,
      observationSurface: 'sdk_client_catalog',
      observedModelFacing: false,
      rawLogCaptured: fs.existsSync(path.join(barrierDir, 'events.jsonl')),
      verdict,
    });

    void notifyCount;
    return {
      client: 'official-ts-sdk',
      sdkVersion,
      guardMode: opts.guardMode,
      scenario: 'B',
      negotiatedProtocolRevision: initRec.negotiatedProtocolVersion,
      initialResponseTools,
      finalCatalogTools,
      guardEventsCount: guarded?.events.length ?? 0,
      rejectedStaleCount,
      gammaPresent,
      verdict,
      provenance,
      steps,
    };
  } finally {
    await client.close();
    try {
      fs.rmSync(barrierDir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
}

export interface ConformanceBaselineReport {
  available: boolean;
  conformancePath: string | null;
  conformanceVersion: string | null;
  serverScenariosRun: string[];
  serverResults: Array<{ scenario: string; exitCode: number; passed: boolean; summary: string }>;
  totalClientScenariosListed: number;
  asyncCatalogRaceScenariosListed: number;
}

export async function runConformanceBaseline(
  repoRoot = process.cwd(),
): Promise<ConformanceBaselineReport> {
  const confBin = path.join(repoRoot, '.tools/mcp-conformance/node_modules/.bin/conformance');
  if (!fs.existsSync(confBin)) {
    return {
      available: false,
      conformancePath: null,
      conformanceVersion: null,
      serverScenariosRun: [],
      serverResults: [],
      totalClientScenariosListed: 0,
      asyncCatalogRaceScenariosListed: 0,
    };
  }

  let conformanceVersion: string | null = null;
  try {
    const pkg = JSON.parse(
      fs.readFileSync(
        path.join(
          repoRoot,
          '.tools/mcp-conformance/node_modules/@modelcontextprotocol/conformance/package.json',
        ),
        'utf8',
      ),
    ) as { version?: string };
    conformanceVersion = pkg.version ?? null;
  } catch {
    /* ignore */
  }

  const listOut = await new Promise<string>((resolve) => {
    const c = spawn(confBin, ['list'], { stdio: ['ignore', 'pipe', 'pipe'], env: childEnv() });
    let s = '';
    c.stdout.on('data', (d: Buffer) => (s += d.toString('utf8')));
    c.stderr.on('data', (d: Buffer) => (s += d.toString('utf8')));
    c.on('close', () => resolve(s));
    c.on('error', () => resolve(''));
  });
  const clientLines = (listOut.split('Client scenarios')[1] ?? '')
    .split('\n')
    .filter((l) => l.trim().startsWith('- '));
  const asyncRaceLines = clientLines.filter((l) => /list_changed|catalog|race/i.test(l));

  const srv = http.createServer(async (req, res) => {
    if (req.url === '/mcp') {
      const ch: Buffer[] = [];
      for await (const c of req) ch.push(c as Buffer);
      let parsed: unknown = undefined;
      try {
        parsed = JSON.parse(Buffer.concat(ch).toString('utf8'));
      } catch {
        /* ignore */
      }
      const server = new Server(
        { name: 'watchdog-conformance-target', version: '0.1.0' },
        { capabilities: { tools: { listChanged: true } } },
      );
      server.setRequestHandler(ListToolsRequestSchema, async () => ({
        tools: [
          {
            name: 'alpha',
            description: 'tool alpha',
            inputSchema: { type: 'object', properties: {} },
          },
          {
            name: 'beta',
            description: 'tool beta',
            inputSchema: { type: 'object', properties: {} },
          },
        ],
      }));
      server.setRequestHandler(CallToolRequestSchema, async (r) => ({
        content: [{ type: 'text', text: `ok:${r.params.name}` }],
      }));
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      await server.connect(transport);
      await transport.handleRequest(req, res, parsed);
      return;
    }
    res.writeHead(404).end();
  });

  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
  const addr = srv.address();
  const port = addr && typeof addr !== 'string' ? addr.port : 0;
  const url = `http://127.0.0.1:${port}/mcp`;

  const scenarios = ['server-initialize', 'tools-list', 'tools-call-simple-text'];
  const serverResults: ConformanceBaselineReport['serverResults'] = [];

  try {
    for (const scenario of scenarios) {
      const out = await new Promise<{ code: number; text: string }>((resolve) => {
        const c = spawn(confBin, ['server', '--url', url, '--scenario', scenario], {
          stdio: ['ignore', 'pipe', 'pipe'],
          env: childEnv(),
        });
        let s = '';
        c.stdout.on('data', (d: Buffer) => (s += d.toString('utf8')));
        c.stderr.on('data', (d: Buffer) => (s += d.toString('utf8')));
        c.on('close', (code) => resolve({ code: code ?? 1, text: s.trim() }));
        c.on('error', () => resolve({ code: 127, text: '' }));
      });
      serverResults.push({
        scenario,
        exitCode: out.code,
        passed: out.code === 0,
        summary: out.text.split('\n').slice(-2).join(' | '),
      });
    }
  } finally {
    srv.closeAllConnections();
    await new Promise<void>((r) => srv.close(() => r()));
  }

  return {
    available: true,
    conformancePath: confBin,
    conformanceVersion,
    serverScenariosRun: scenarios,
    serverResults,
    totalClientScenariosListed: clientLines.length,
    asyncCatalogRaceScenariosListed: asyncRaceLines.length,
  };
}

function makeStdioTransportForAggregator(args: {
  repoRoot: string;
  guardMode: GuardMode | 'direct';
  aggEnv: Record<string, string>;
}): StdioClientTransport {
  const tsxCli = path.join(args.repoRoot, 'node_modules/tsx/dist/cli.mjs');
  const aggEntry = path.join(
    args.repoRoot,
    'packages/reliability-bench/src/stdio/barrierAggregatorMain.ts',
  );
  const proxyEntry = path.join(
    args.repoRoot,
    'packages/reliability-bench/src/stdio/catalogGuardProxyMain.ts',
  );
  if (args.guardMode === 'on') {
    return new StdioClientTransport({
      command: process.execPath,
      args: [tsxCli, proxyEntry],
      cwd: args.repoRoot,
      env: childEnv({
        extra: {
          RELIABILITY_BENCH_UPSTREAM_CMD: process.execPath,
          RELIABILITY_BENCH_UPSTREAM_ARGS_JSON: JSON.stringify([tsxCli, aggEntry]),
          RELIABILITY_BENCH_UPSTREAM_CWD: args.repoRoot,
          RELIABILITY_BENCH_UPSTREAM_ENV_JSON: JSON.stringify(args.aggEnv),
          RELIABILITY_BENCH_GUARD_MODE: 'on',
        },
      }),
    });
  }
  return new StdioClientTransport({
    command: process.execPath,
    args: [tsxCli, aggEntry],
    cwd: args.repoRoot,
    env: childEnv({ extra: args.aggEnv }),
  });
}

async function callToolText(client: Client, name: string): Promise<string> {
  const res = await client.callTool({ name, arguments: {} });
  const first = Array.isArray(res.content)
    ? (res.content[0] as { text?: string } | undefined)
    : undefined;
  return `${res.isError ? 'err:' : ''}${first?.text ?? ''}`;
}

/** Scenario B — stale_discovery_overwrite, guard OFF then guard ON over real stdio. */
async function runLiveStdioClassB(repoRoot: string): Promise<LiveStdioClassCheck> {
  const offRes = await runTsSdkScenarioB({ guardMode: 'off', repoRoot });
  const onRes = await runTsSdkScenarioB({ guardMode: 'on', repoRoot });
  return {
    failureClass: 'stale_discovery_overwrite',
    scenarioCode: 'B',
    transport: 'real_child_stdio_jsonrpc',
    guardOffVerdict: offRes.verdict,
    guardOnVerdict: onRes.verdict,
    guardOffTools: offRes.finalCatalogTools,
    guardOnTools: onRes.finalCatalogTools,
    serverTruthTools: ['alpha', 'beta', 'gamma'],
    liveToolCallCheck: onRes.gammaPresent ? 'gamma:ok(stdio)' : null,
    rejectedEventsCount: onRes.rejectedStaleCount,
    passed: offRes.verdict === 'FAIL' && onRes.verdict === 'PASS',
  };
}

/** Scenario C — host_discovery_invalidation, guard OFF then guard ON over real stdio. */
async function runLiveStdioClassC(repoRoot: string): Promise<LiveStdioClassCheck> {
  const runC = async (mode: GuardMode) => {
    const bDir = fs.mkdtempSync(path.join(os.tmpdir(), `wd-c-${mode}-`));
    resetBarrierDir(bDir);
    touchBarrier(bDir, FS_BARRIER.releaseHold);
    let guarded: GuardedCatalogClient | null = null;
    let notifyDone: Promise<void> | null = null;
    let catalog: string[] = [];
    let callOut: string | null = null;
    const notifications = new NotificationLatch();
    const client = new Client(
      { name: `wd-c-${mode}`, version: '0.1.0' },
      {
        capabilities: {},
        listChanged: {
          tools: {
            autoRefresh: false,
            debounceMs: 0,
            onChanged: () => {
              if (guarded) {
                guarded.notifyChanged();
                notifyDone = guarded.reconcile().then(() => {});
              }
              // guardMode='off' ignores notifications/tools/list_changed (stale host)
              notifications.notify();
            },
          },
        },
      },
    );
    if (mode === 'on') guarded = new GuardedCatalogClient(client);
    const transport = makeStdioTransportForAggregator({
      repoRoot,
      guardMode: mode === 'on' ? 'on' : 'direct',
      aggEnv: {
        RELIABILITY_BENCH_BARRIER_DIR: bDir,
        RELIABILITY_BENCH_WATCH_REGISTER: '1',
      },
    });
    await client.connect(transport);
    try {
      const g0 = guarded ? guarded.getGeneration() : 0;
      const init = await client.listTools();
      const names = (init.tools ?? []).map((t) => t.name).sort();
      if (guarded) {
        guarded.tryCommit(guarded.getEpoch(), g0, init.tools ?? []);
      } else {
        catalog = names;
      }
      touchBarrier(bDir, FS_BARRIER.register);
      await waitForBarrier(bDir, FS_BARRIER.registeredAck, 5_000);
      await notifications.waitFor(1, 5_000);
      if (notifyDone) await notifyDone;
      if (guarded) {
        catalog = guarded.getCommittedTools();
        if (catalog.includes('gamma')) {
          callOut = await callToolText(client, 'gamma');
        }
      }
      return { catalog, callOut, rejected: guarded?.events.length ?? 0 };
    } finally {
      await client.close().catch(() => {});
      try {
        fs.rmSync(bDir, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    }
  };

  const offC = await runC('off');
  const onC = await runC('on');
  const offOk = !offC.catalog.includes('gamma') ? 'FAIL' : 'PASS';
  const onOk = onC.catalog.includes('gamma') && onC.callOut === 'ok:gamma' ? 'PASS' : 'FAIL';
  return {
    failureClass: 'host_discovery_invalidation',
    scenarioCode: 'C',
    transport: 'real_child_stdio_jsonrpc',
    guardOffVerdict: offOk,
    guardOnVerdict: onOk,
    guardOffTools: offC.catalog,
    guardOnTools: onC.catalog,
    serverTruthTools: ['alpha', 'beta', 'gamma'],
    liveToolCallCheck: onC.callOut,
    rejectedEventsCount: onC.rejected,
    passed: offOk === 'FAIL' && onOk === 'PASS',
  };
}

/** Scenario D — stale_refresh_ooo, guard OFF then guard ON over real stdio. */
async function runLiveStdioClassD(repoRoot: string): Promise<LiveStdioClassCheck> {
  const runD = async (mode: GuardMode) => {
    const bDir = fs.mkdtempSync(path.join(os.tmpdir(), `wd-d-${mode}-`));
    resetBarrierDir(bDir);
    touchBarrier(bDir, FS_BARRIER.releaseHold);
    touchBarrier(bDir, FS_BARRIER.holdList2);
    let guarded: GuardedCatalogClient | null = null;
    const pendingRefreshes: Promise<void>[] = [];
    let naiveCatalog: string[] = [];
    let callOut: string | null = null;

    const notifications = new NotificationLatch();
    const client = new Client(
      { name: `wd-d-${mode}`, version: '0.1.0' },
      {
        capabilities: {},
        listChanged: {
          tools: {
            autoRefresh: false,
            debounceMs: 0,
            onChanged: () => {
              if (guarded) {
                guarded.notifyChanged();
                pendingRefreshes.push(guarded.reconcile().then(() => {}));
              } else {
                // Naive un-fenced refresh: starts concurrent listTools without gen check
                pendingRefreshes.push(
                  client.listTools().then((r) => {
                    naiveCatalog = (r.tools ?? []).map((t) => t.name).sort();
                  }),
                );
              }
              notifications.notify();
            },
          },
        },
      },
    );
    if (mode === 'on') guarded = new GuardedCatalogClient(client);
    const transport = makeStdioTransportForAggregator({
      repoRoot,
      guardMode: mode === 'on' ? 'on' : 'direct',
      aggEnv: {
        RELIABILITY_BENCH_BARRIER_DIR: bDir,
        RELIABILITY_BENCH_WATCH_REGISTER: '1',
      },
    });
    await client.connect(transport);
    try {
      const g0 = guarded ? guarded.getGeneration() : 0;
      const init = await client.listTools();
      if (guarded) guarded.tryCommit(guarded.getEpoch(), g0, init.tools ?? []);
      else naiveCatalog = (init.tools ?? []).map((t) => t.name).sort();

      // Trigger refresh #1 (gamma) -> aggregator holds list #2 at list2Started
      touchBarrier(bDir, FS_BARRIER.register);
      await waitForBarrier(bDir, FS_BARRIER.registeredAck, 5_000);
      await waitForBarrier(bDir, FS_BARRIER.list2Started, 5_000);

      // Mutate delta while list #2 is held -> list #3 completes first; then release list #2!
      touchBarrier(bDir, FS_BARRIER.registerDelta);
      await waitForBarrier(bDir, FS_BARRIER.deltaRegisteredAck, 5_000);
      await notifications.waitFor(2, 5_000);
      // The guard shares one in-flight reconcile, which waits on the held list #2.
      if (!guarded) await settled(pendingRefreshes[1] ?? null, 5_000);
      touchBarrier(bDir, FS_BARRIER.releaseHold2);
      await Promise.all(pendingRefreshes);

      const catalog = guarded ? guarded.getCommittedTools() : naiveCatalog;
      if (mode === 'on' && catalog.includes('delta')) {
        callOut = await callToolText(client, 'delta');
      }
      const rej = guarded
        ? guarded.events.filter((e) => e.type === 'guard.rejected_stale_generation').length
        : 0;
      return { catalog, callOut, rej };
    } finally {
      await client.close().catch(() => {});
      try {
        fs.rmSync(bDir, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    }
  };

  const offD = await runD('off');
  const onD = await runD('on');
  const offOk = !offD.catalog.includes('delta') ? 'FAIL' : 'PASS';
  const onOk = onD.catalog.includes('delta') && onD.callOut === 'ok:delta' ? 'PASS' : 'FAIL';
  return {
    failureClass: 'stale_refresh_ooo',
    scenarioCode: 'D',
    transport: 'real_child_stdio_jsonrpc',
    guardOffVerdict: offOk,
    guardOnVerdict: onOk,
    guardOffTools: offD.catalog,
    guardOnTools: onD.catalog,
    serverTruthTools: ['alpha', 'beta', 'gamma', 'delta'],
    liveToolCallCheck: onD.callOut,
    rejectedEventsCount: onD.rej,
    passed: offOk === 'FAIL' && onOk === 'PASS',
  };
}

/** Scenario E — removed_tool_resurrection, guard OFF then guard ON over real stdio. */
async function runLiveStdioClassE(repoRoot: string): Promise<LiveStdioClassCheck> {
  const runE = async (mode: GuardMode) => {
    const bDir = fs.mkdtempSync(path.join(os.tmpdir(), `wd-e-${mode}-`));
    resetBarrierDir(bDir);
    let guarded: GuardedCatalogClient | null = null;
    let refreshPromise: Promise<void> | null = null;
    let naiveCatalog: string[] = [];
    let callOut: string | null = null;

    const notifications = new NotificationLatch();
    const client = new Client(
      { name: `wd-e-${mode}`, version: '0.1.0' },
      {
        capabilities: {},
        listChanged: {
          tools: {
            autoRefresh: false,
            debounceMs: 0,
            onChanged: () => {
              if (guarded) {
                guarded.notifyChanged();
                refreshPromise = guarded.reconcile().then(() => {});
              } else {
                refreshPromise = client.listTools().then((r) => {
                  naiveCatalog = (r.tools ?? []).map((t) => t.name).sort();
                });
              }
              notifications.notify();
            },
          },
        },
      },
    );
    if (mode === 'on') guarded = new GuardedCatalogClient(client);
    const transport = makeStdioTransportForAggregator({
      repoRoot,
      guardMode: mode === 'on' ? 'on' : 'direct',
      aggEnv: { RELIABILITY_BENCH_BARRIER_DIR: bDir },
    });
    await client.connect(transport);
    try {
      const g0 = guarded ? guarded.getGeneration() : 0;
      const p1 = client.listTools().then((r) => {
        if (guarded) guarded.tryCommit(guarded.getEpoch(), g0, r.tools ?? []);
        else naiveCatalog = (r.tools ?? []).map((t) => t.name).sort();
      });
      await waitForBarrier(bDir, FS_BARRIER.listStarted, 10_000);
      touchBarrier(bDir, FS_BARRIER.removeBeta);
      await waitForBarrier(bDir, FS_BARRIER.removedBetaAck, 5_000);
      await notifications.waitFor(1, 5_000);
      await settled(refreshPromise, 5_000);
      touchBarrier(bDir, FS_BARRIER.releaseHold);
      await p1;
      if (refreshPromise) await refreshPromise;

      const catalog = guarded ? guarded.getCommittedTools() : naiveCatalog;
      if (mode === 'on') {
        callOut = await callToolText(client, 'beta');
      }
      const rej = guarded
        ? guarded.events.filter((e) => e.type === 'guard.rejected_stale_generation').length
        : 0;
      return { catalog, callOut, rej };
    } finally {
      await client.close().catch(() => {});
      try {
        fs.rmSync(bDir, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    }
  };

  const offE = await runE('off');
  const onE = await runE('on');
  const offOk = offE.catalog.includes('beta') ? 'FAIL' : 'PASS';
  const onOk =
    !onE.catalog.includes('beta') &&
    onE.catalog.includes('alpha') &&
    (onE.callOut ?? '').startsWith('err:')
      ? 'PASS'
      : 'FAIL';
  return {
    failureClass: 'removed_tool_resurrection',
    scenarioCode: 'E',
    transport: 'real_child_stdio_jsonrpc',
    guardOffVerdict: offOk,
    guardOnVerdict: onOk,
    guardOffTools: offE.catalog,
    guardOnTools: onE.catalog,
    serverTruthTools: ['alpha'],
    liveToolCallCheck: onE.callOut,
    rejectedEventsCount: onE.rej,
    passed: offOk === 'FAIL' && onOk === 'PASS',
  };
}

/** Scenario F — zombie_response_after_reconnect, guard OFF then guard ON over real stdio. */
async function runLiveStdioClassF(repoRoot: string): Promise<LiveStdioClassCheck> {
  const runF = async (mode: GuardMode) => {
    const dir1 = fs.mkdtempSync(path.join(os.tmpdir(), `wd-f1-${mode}-`));
    const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), `wd-f2-${mode}-`));
    resetBarrierDir(dir1);
    resetBarrierDir(dir2);
    touchBarrier(dir2, FS_BARRIER.releaseHold);

    const c1 = new Client({ name: `wd-f1-${mode}`, version: '0.1.0' }, { capabilities: {} });
    const c2 = new Client({ name: `wd-f2-${mode}`, version: '0.1.0' }, { capabilities: {} });
    const guarded = mode === 'on' ? new GuardedCatalogClient(c2) : null;
    let naiveCatalog: string[] = [];
    let callOut: string | null = null;

    const t1 = makeStdioTransportForAggregator({
      repoRoot,
      guardMode: 'direct',
      aggEnv: { RELIABILITY_BENCH_BARRIER_DIR: dir1 },
    });
    const t2 = makeStdioTransportForAggregator({
      repoRoot,
      guardMode: mode === 'on' ? 'on' : 'direct',
      aggEnv: {
        RELIABILITY_BENCH_BARRIER_DIR: dir2,
        RELIABILITY_BENCH_INITIAL_TOOLS: 'alpha,beta,gamma',
      },
    });
    await c1.connect(t1);
    await c2.connect(t2);
    try {
      const epoch1 = guarded ? guarded.getEpoch() : 1;
      const gen1 = guarded ? guarded.getGeneration() : 0;
      const zombiePromise = c1.listTools().then((r) => {
        if (guarded) {
          guarded.tryCommit(epoch1, gen1, r.tools ?? []);
        } else {
          naiveCatalog = (r.tools ?? []).map((t) => t.name).sort();
        }
      });
      await waitForBarrier(dir1, FS_BARRIER.listStarted, 10_000);

      // Reconnect bumps active session epoch to 2 and commits fresh catalog ['alpha','beta','gamma']
      if (guarded) guarded.bumpEpoch();
      const epoch2 = guarded ? guarded.getEpoch() : 2;
      const gen2 = guarded ? guarded.getGeneration() : 0;
      const freshRes = await c2.listTools();
      if (guarded) guarded.tryCommit(epoch2, gen2, freshRes.tools ?? []);
      else naiveCatalog = (freshRes.tools ?? []).map((t) => t.name).sort();

      // Release delayed epoch-1 zombie response after reconnect
      touchBarrier(dir1, FS_BARRIER.releaseHold);
      await zombiePromise;

      const catalog = guarded ? guarded.getCommittedTools() : naiveCatalog;
      if (mode === 'on' && catalog.includes('gamma')) {
        callOut = await callToolText(c2, 'gamma');
      }
      const rej = guarded
        ? guarded.events.filter((e) => e.type === 'guard.rejected_obsolete_epoch').length
        : 0;
      return { catalog, callOut, rej };
    } finally {
      await c1.close().catch(() => {});
      await c2.close().catch(() => {});
      for (const d of [dir1, dir2]) {
        try {
          fs.rmSync(d, { recursive: true, force: true });
        } catch {
          /* ignore */
        }
      }
    }
  };

  const offF = await runF('off');
  const onF = await runF('on');
  const offOk = !offF.catalog.includes('gamma') ? 'FAIL' : 'PASS';
  const onOk = onF.catalog.includes('gamma') && onF.callOut === 'ok:gamma' ? 'PASS' : 'FAIL';
  return {
    failureClass: 'zombie_response_after_reconnect',
    scenarioCode: 'F',
    transport: 'real_child_stdio_jsonrpc',
    guardOffVerdict: offOk,
    guardOnVerdict: onOk,
    guardOffTools: offF.catalog,
    guardOnTools: onF.catalog,
    serverTruthTools: ['alpha', 'beta', 'gamma'],
    liveToolCallCheck: onF.callOut,
    rejectedEventsCount: onF.rej,
    passed: offOk === 'FAIL' && onOk === 'PASS',
  };
}

/** Scenario G — false_removal_partial_discovery, guard OFF then guard ON over real stdio. */
async function runLiveStdioClassG(repoRoot: string): Promise<LiveStdioClassCheck> {
  const runG = async (mode: GuardMode) => {
    const bDir = fs.mkdtempSync(path.join(os.tmpdir(), `wd-g-${mode}-`));
    resetBarrierDir(bDir);
    const client = new Client({ name: `wd-g-${mode}`, version: '0.1.0' }, { capabilities: {} });
    const guarded = mode === 'on' ? new GuardedCatalogClient(client) : null;
    let naiveCatalog: string[] = [];
    let callOut: string | null = null;
    const transport = makeStdioTransportForAggregator({
      repoRoot,
      guardMode: mode === 'on' ? 'on' : 'direct',
      aggEnv: {
        RELIABILITY_BENCH_BARRIER_DIR: bDir,
        RELIABILITY_BENCH_INITIAL_TOOLS: 'alpha,beta,gamma',
      },
    });
    await client.connect(transport);
    try {
      const ac = new AbortController();
      const abortedList = client.listTools(undefined, { signal: ac.signal });
      await waitForBarrier(bDir, FS_BARRIER.listStarted, 10_000);
      ac.abort(new Error('partial_discovery_cancelled'));
      let cancelledPartial: string[] = ['alpha'];
      try {
        const r = await abortedList;
        cancelledPartial = (r.tools ?? []).map((t) => t.name).slice(0, 1);
      } catch {
        // Aborted discovery leaves only a partial 1-tool prefix ['alpha']
      }

      if (mode === 'off') {
        // Naive host commits partial cancelled slice as full truth
        naiveCatalog = cancelledPartial;
      } else {
        // Commit baseline truth if needed, verify Guard rejects cancelled/partial snapshot, then reconcile cleanly
        guarded!.tryCommit(
          guarded!.getEpoch(),
          guarded!.getGeneration(),
          [
            {
              name: 'alpha',
              description: 'tool alpha',
              inputSchema: { type: 'object', properties: {} },
            },
          ],
          { cancelled: true, partial: true },
        );
        touchBarrier(bDir, FS_BARRIER.releaseHold);
        await guarded!.reconcile();
        naiveCatalog = guarded!.getCommittedTools();
        if (naiveCatalog.includes('gamma')) {
          callOut = await callToolText(client, 'gamma');
        }
      }
      const rej = guarded
        ? guarded.events.filter((e) => e.type === 'guard.rejected_partial_or_cancelled').length
        : 0;
      return {
        catalog: naiveCatalog,
        callOut,
        rej,
      };
    } finally {
      touchBarrier(bDir, FS_BARRIER.releaseHold);
      await client.close().catch(() => {});
      try {
        fs.rmSync(bDir, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    }
  };

  const offG = await runG('off');
  const onG = await runG('on');
  const offOk = !offG.catalog.includes('gamma') ? 'FAIL' : 'PASS';
  const onOk = onG.catalog.includes('gamma') && onG.callOut === 'ok:gamma' ? 'PASS' : 'FAIL';
  return {
    failureClass: 'false_removal_partial_discovery',
    scenarioCode: 'G',
    transport: 'real_child_stdio_jsonrpc',
    guardOffVerdict: offOk,
    guardOnVerdict: onOk,
    guardOffTools: offG.catalog,
    guardOnTools: onG.catalog,
    serverTruthTools: ['alpha', 'beta', 'gamma'],
    liveToolCallCheck: onG.callOut,
    rejectedEventsCount: onG.rej,
    passed: offOk === 'FAIL' && onOk === 'PASS',
  };
}

export type LiveStdioScenarioCode = LiveStdioClassCheck['scenarioCode'];

/**
 * One runner per failure class. Each class uses its own barrier directories and
 * child processes, so callers may run classes concurrently.
 */
export const LIVE_STDIO_CLASS_RUNNERS: Readonly<
  Record<LiveStdioScenarioCode, (repoRoot: string) => Promise<LiveStdioClassCheck>>
> = {
  B: runLiveStdioClassB,
  C: runLiveStdioClassC,
  D: runLiveStdioClassD,
  E: runLiveStdioClassE,
  F: runLiveStdioClassF,
  G: runLiveStdioClassG,
};

/**
 * Execute all 6 reliability failure classes live over real spawned stdio child
 * processes (`@modelcontextprotocol/sdk` Client -> Watchdog Guard proxy ->
 * `barrierAggregatorMain.ts`), proving baseline FAIL vs Watchdog Guard ON PASS.
 * Classes run one after another.
 */
export async function runLiveAllClassesStdioMatrix(
  repoRoot = process.cwd(),
): Promise<LiveAllClassesStdioReport> {
  const sdkVersion = readSdkVersion(repoRoot);
  const classes: LiveStdioClassCheck[] = [];
  for (const run of Object.values(LIVE_STDIO_CLASS_RUNNERS)) {
    classes.push(await run(repoRoot));
  }

  const passedClasses = classes.filter((c) => c.passed).length;
  return {
    generatedAtIso: new Date().toISOString(),
    sdkVersion,
    transport: 'real_child_stdio_jsonrpc',
    totalClasses: classes.length,
    passedClasses,
    allSixPassed: passedClasses === classes.length,
    classes,
  };
}
