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
import { GuardedCatalogClient, type GuardMode } from '../policies/catalogGuardProxy';
import { FS_BARRIER, resetBarrierDir, touchBarrier, waitForBarrier } from '../stdio/fsBarrier';

export interface TsSdkRaceResult {
  client: 'official-ts-sdk';
  sdkVersion: string;
  guardMode: GuardMode;
  scenario: 'B';
  initialResponseTools: string[];
  finalCatalogTools: string[];
  guardEventsCount: number;
  rejectedStaleCount: number;
  gammaPresent: boolean;
  verdict: 'PASS' | 'FAIL';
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
  let guarded: GuardedCatalogClient | null = null;
  let naiveCatalog: string[] = [];

  const aggEnv = { RELIABILITY_BENCH_BARRIER_DIR: barrierDir };
  const transport =
    opts.guardMode === 'on'
      ? new StdioClientTransport({
          command: process.execPath,
          args: [tsxCli, proxyEntry],
          cwd: repoRoot,
          env: {
            ...process.env,
            RELIABILITY_BENCH_UPSTREAM_CMD: process.execPath,
            RELIABILITY_BENCH_UPSTREAM_ARGS_JSON: JSON.stringify([tsxCli, aggEntry]),
            RELIABILITY_BENCH_UPSTREAM_CWD: repoRoot,
            RELIABILITY_BENCH_UPSTREAM_ENV_JSON: JSON.stringify(aggEnv),
            RELIABILITY_BENCH_GUARD_MODE: 'on',
          },
        })
      : new StdioClientTransport({
          command: process.execPath,
          args: [tsxCli, aggEntry],
          cwd: repoRoot,
          env: { ...process.env, ...aggEnv },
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

    await waitForBarrier(barrierDir, FS_BARRIER.listStarted, 10_000);
    touchBarrier(barrierDir, FS_BARRIER.register);
    await waitForBarrier(barrierDir, FS_BARRIER.registeredAck, 5_000);
    await new Promise((r) => setTimeout(r, 150));
    touchBarrier(barrierDir, FS_BARRIER.releaseHold);

    const initialResponseTools = await initialListPromise;
    if (notifyPromise) {
      await notifyPromise;
    }

    const finalCatalogTools = guarded ? guarded.getCommittedTools() : naiveCatalog;
    const rejectedStaleCount = guarded
      ? guarded.events.filter((e) => e.type === 'guard.rejected_stale_generation').length
      : 0;
    const gammaPresent = finalCatalogTools.includes('gamma');

    void notifyCount;
    return {
      client: 'official-ts-sdk',
      sdkVersion,
      guardMode: opts.guardMode,
      scenario: 'B',
      initialResponseTools,
      finalCatalogTools,
      guardEventsCount: guarded?.events.length ?? 0,
      rejectedStaleCount,
      gammaPresent,
      verdict: gammaPresent ? 'PASS' : 'FAIL',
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
    const c = spawn(confBin, ['list'], { stdio: ['ignore', 'pipe', 'pipe'] });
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
