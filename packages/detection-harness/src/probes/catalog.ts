/**
 * Catalog-consistency probe: does the catalog a client is served match the
 * server's own truth once the catalog moves under an in-flight request?
 *
 * The two scenarios are the upstream reproductions already in this repo:
 *   - stale_overwrite   reproductions/MCP-002 (an in-flight tools/list returns
 *                       the pre-change catalog after a list_changed notification)
 *   - aborted_refresh   reproductions/MCP-004 (an in-flight refresh is abandoned,
 *                       so the served catalog stays at the startup snapshot)
 * `stable` is the negative control: nothing moves, so nothing may be flagged.
 *
 * Server truth is the barrier aggregator's own `catalog.json`, which is written
 * by the server and read by the harness: the oracle is independent of the
 * watchdog. Detection is the watchdog's own consistency check: the catalog the
 * client is holding, compared with a fresh authoritative listing.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { childEnv } from '../../../../packages/reliability-bench/src/hygiene/childEnv';
import {
  FS_BARRIER,
  readSharedCatalog,
  resetBarrierDir,
  touchBarrier,
  waitForBarrier,
} from '../../../../packages/reliability-bench/src/stdio/fsBarrier';
import type { CatalogScenario, CorpusEntry, ProbeOutcome } from '../types';

export const DEFAULT_CATALOG_TIMEOUT_MS = 8000;

export type CatalogEntry = Extract<CorpusEntry, { probe: 'catalog' }>;

export interface CatalogProbeOptions {
  timeoutMs?: number;
  /** Overrides the repo root (tests may point it elsewhere). */
  repoRoot?: string;
}

interface RaceResult {
  /** Tool names the client was left holding. */
  served: string[];
  /** Fresh authoritative listing from a second connection. */
  fresh: string[];
  /** Server truth read from the fixture's own catalog file. */
  truth: string[];
  /** Set when the scheduled race never reached its barriers. */
  inconclusive?: string;
}

const REPO_ROOT_FROM_HERE = path.resolve(__dirname, '../../../..');

export async function probeCatalog(
  entry: CatalogEntry,
  opts: CatalogProbeOptions = {},
): Promise<ProbeOutcome> {
  const repoRoot = opts.repoRoot ?? REPO_ROOT_FROM_HERE;
  const timeoutMs = opts.timeoutMs ?? entry.timeoutMs ?? DEFAULT_CATALOG_TIMEOUT_MS;
  const race = await runRace(entry.catalog, repoRoot, timeoutMs);

  if (race.inconclusive) {
    return {
      flagged: false,
      detail: `inconclusive: ${race.inconclusive}`,
      evidence: { scenario: entry.catalog, ...race },
    };
  }

  const divergence = !sameSet(race.served, race.fresh);
  const truthHeld = sameSet(race.fresh, race.truth);
  const flagged = divergence && truthHeld;
  const detail = flagged
    ? `served [${race.served.join(', ')}] but truth is [${race.truth.join(', ')}]`
    : `served catalog matches truth [${race.truth.join(', ')}]`;

  return {
    flagged,
    detail,
    causeId: flagged ? `catalog.${entry.catalog}` : undefined,
    evidence: { scenario: entry.catalog, ...race, truthHeld },
  };
}

async function runRace(
  scenario: CatalogScenario,
  repoRoot: string,
  timeoutMs: number,
): Promise<RaceResult> {
  const tsxCli = path.join(repoRoot, 'node_modules', 'tsx', 'dist', 'cli.mjs');
  const aggregator = path.join(
    repoRoot,
    'packages',
    'reliability-bench',
    'src',
    'stdio',
    'barrierAggregatorMain.ts',
  );
  if (!fs.existsSync(tsxCli) || !fs.existsSync(aggregator)) {
    return {
      served: [],
      fresh: [],
      truth: [],
      inconclusive: 'barrier aggregator or tsx not installed (run npm install)',
    };
  }

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'watchdog-catalog-'));
  resetBarrierDir(dir);
  // The first tools/list holds only when nothing has released it yet, so a stable
  // run releases it up front and gets a live answer immediately.
  if (scenario !== 'stale_overwrite') touchBarrier(dir, FS_BARRIER.releaseHold);

  try {
    const client = await connect(dir, repoRoot, tsxCli, aggregator);
    let driven: DriveResult;
    try {
      driven = await drive(client, dir, scenario, timeoutMs);
    } finally {
      await client.close().catch(() => undefined);
    }
    if (!driven.served) {
      return { served: [], fresh: [], truth: [], inconclusive: driven.inconclusive };
    }
    const fresh = await freshListing(dir, repoRoot, tsxCli, aggregator);
    const truth = readSharedCatalog(dir)?.tools ?? [];
    return { served: driven.served, fresh, truth };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

interface DriveResult {
  /** Catalog the client is left holding, when the race reached its end. */
  served?: string[];
  /** Why the race could not be graded. A timeout is never counted as detection. */
  inconclusive?: string;
}

/** Run the scheduled race and return the catalog the client ends up holding. */
async function drive(
  client: Client,
  dir: string,
  scenario: CatalogScenario,
  timeoutMs: number,
): Promise<DriveResult> {
  if (scenario === 'stale_overwrite') {
    const held = client.listTools();
    if ((await waitForBarrier(dir, FS_BARRIER.listStarted, timeoutMs)) === 'timeout') {
      held.catch(() => undefined);
      return { inconclusive: 'in-flight tools/list never started' };
    }
    touchBarrier(dir, FS_BARRIER.register);
    if ((await waitForBarrier(dir, FS_BARRIER.registeredAck, timeoutMs)) === 'timeout') {
      held.catch(() => undefined);
      return { inconclusive: 'fixture never registered the new tool' };
    }
    touchBarrier(dir, FS_BARRIER.releaseHold);
    const stale = await held;
    return { served: names(stale.tools) };
  }

  const startup = names((await client.listTools()).tools);
  if (scenario === 'aborted_refresh') {
    touchBarrier(dir, FS_BARRIER.holdList2);
    const refresh = client.listTools();
    refresh.catch(() => undefined);
    if ((await waitForBarrier(dir, FS_BARRIER.list2Started, timeoutMs)) === 'timeout') {
      return { inconclusive: 'in-flight refresh never started' };
    }
    touchBarrier(dir, FS_BARRIER.registerDelta);
    if ((await waitForBarrier(dir, FS_BARRIER.deltaRegisteredAck, timeoutMs)) === 'timeout') {
      return { inconclusive: 'fixture never registered the second tool' };
    }
    // The host abandons the refresh; its catalog stays where it started.
    return { served: startup };
  }

  return { served: startup };
}

async function freshListing(
  dir: string,
  repoRoot: string,
  tsxCli: string,
  aggregator: string,
): Promise<string[]> {
  const client = await connect(dir, repoRoot, tsxCli, aggregator);
  try {
    return names((await client.listTools()).tools);
  } finally {
    await client.close().catch(() => undefined);
  }
}

async function connect(
  dir: string,
  repoRoot: string,
  tsxCli: string,
  aggregator: string,
): Promise<Client> {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [tsxCli, aggregator],
    cwd: repoRoot,
    env: childEnv({
      extra: {
        RELIABILITY_BENCH_BARRIER_DIR: dir,
        RELIABILITY_BENCH_WATCH_REGISTER: '1',
      },
    }),
  });
  const client = new Client({ name: 'detection-harness', version: '0.1.0' }, { capabilities: {} });
  await client.connect(transport);
  return client;
}

function names(tools: unknown): string[] {
  if (!Array.isArray(tools)) return [];
  return tools
    .map((tool) => (tool as { name?: unknown }).name)
    .filter((name): name is string => typeof name === 'string')
    .sort();
}

function sameSet(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((value, index) => value === b[index]);
}
