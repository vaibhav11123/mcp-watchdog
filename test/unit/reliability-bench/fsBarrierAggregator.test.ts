import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { LIVE_STDIO_CLASS_RUNNERS } from '../../../packages/reliability-bench/src/adapters/tsSdkClient';
import {
  FS_BARRIER,
  barrierExists,
  readEvents,
  readSharedCatalog,
  resetBarrierDir,
  touchBarrier,
  waitForBarrier,
} from '../../../packages/reliability-bench/src/stdio/fsBarrier';

describe('FS barrier Scenario B aggregator', () => {
  it('holds first tools/list stale while register+list_changed happens mid-flight', async () => {
    const barrierDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-fs-barrier-'));
    resetBarrierDir(barrierDir);
    const repoRoot = process.cwd();
    const entry = path.join(
      repoRoot,
      'packages/reliability-bench/src/stdio/barrierAggregatorMain.ts',
    );
    const tsxCli = path.join(repoRoot, 'node_modules/tsx/dist/cli.mjs');

    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [tsxCli, entry],
      cwd: repoRoot,
      env: {
        ...process.env,
        RELIABILITY_BENCH_BARRIER_DIR: barrierDir,
      },
    });
    const client = new Client({ name: 'barrier-unit', version: '0.1.0' }, { capabilities: {} });
    await client.connect(transport);

    try {
      const heldList = client.listTools();

      expect(await waitForBarrier(barrierDir, FS_BARRIER.listStarted, 10_000)).toBe('signaled');

      touchBarrier(barrierDir, FS_BARRIER.register);
      expect(await waitForBarrier(barrierDir, FS_BARRIER.registeredAck, 10_000)).toBe('signaled');

      touchBarrier(barrierDir, FS_BARRIER.releaseHold);
      const first = await heldList;
      const firstNames = first.tools.map((t) => t.name).sort();
      expect(firstNames).toEqual(['alpha', 'beta']);
      expect(firstNames).not.toContain('gamma');

      const second = await client.listTools();
      const secondNames = second.tools.map((t) => t.name).sort();
      expect(secondNames).toContain('gamma');
      expect(secondNames).toEqual(['alpha', 'beta', 'gamma']);
    } finally {
      await client.close();
      try {
        fs.rmSync(barrierDir, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    }
  }, 60_000);

  it('shares catalog truth and a single hold across processes on one barrier dir', async () => {
    const barrierDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-fs-barrier-mp-'));
    resetBarrierDir(barrierDir);
    const repoRoot = process.cwd();
    const entry = path.join(
      repoRoot,
      'packages/reliability-bench/src/stdio/barrierAggregatorMain.ts',
    );
    const tsxCli = path.join(repoRoot, 'node_modules/tsx/dist/cli.mjs');
    const connect = async (name: string): Promise<Client> => {
      const transport = new StdioClientTransport({
        command: process.execPath,
        args: [tsxCli, entry],
        cwd: repoRoot,
        env: { ...process.env, RELIABILITY_BENCH_BARRIER_DIR: barrierDir },
      });
      const c = new Client({ name, version: '0.1.0' }, { capabilities: {} });
      await c.connect(transport);
      return c;
    };
    const first = await connect('barrier-mp-1');
    let second: Client | null = null;
    try {
      const heldList = first.listTools();
      expect(await waitForBarrier(barrierDir, FS_BARRIER.listStarted, 10_000)).toBe('signaled');
      touchBarrier(barrierDir, FS_BARRIER.register);
      expect(await waitForBarrier(barrierDir, FS_BARRIER.registeredAck, 10_000)).toBe('signaled');

      // A second connection opened after the mutation must see shared truth and not hold.
      second = await connect('barrier-mp-2');
      const secondNames = (await second.listTools()).tools.map((t) => t.name).sort();
      expect(secondNames).toEqual(['alpha', 'beta', 'gamma']);

      touchBarrier(barrierDir, FS_BARRIER.releaseHold);
      expect(await waitForBarrier(barrierDir, FS_BARRIER.releasedAck, 10_000)).toBe('signaled');
      const firstNames = (await heldList).tools.map((t) => t.name).sort();
      expect(firstNames).toEqual(['alpha', 'beta']);
      expect(barrierExists(barrierDir, FS_BARRIER.heldListReturned)).toBe(true);
      expect(barrierExists(barrierDir, FS_BARRIER.holdTimedOut)).toBe(false);
      expect(readSharedCatalog(barrierDir)?.tools).toEqual(['alpha', 'beta', 'gamma']);

      const events = readEvents(barrierDir);
      const pids = new Set(events.map((e) => e.pid));
      expect(pids.size).toBe(2);
      expect(events.filter((e) => e.type === 'server.register')).toHaveLength(1);
      expect(events.filter((e) => e.type === 'tools/list.start' && e.held === true)).toHaveLength(
        1,
      );
    } finally {
      await first.close();
      await second?.close();
      try {
        fs.rmSync(barrierDir, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    }
  }, 60_000);
});

describe.concurrent('all 6 failure classes over real stdio', () => {
  it('covers every scenario code', () => {
    expect(Object.keys(LIVE_STDIO_CLASS_RUNNERS)).toEqual(['B', 'C', 'D', 'E', 'F', 'G']);
  });

  it.each(Object.entries(LIVE_STDIO_CLASS_RUNNERS))(
    'Scenario %s FAILs without Guard and PASSes with Guard ON + live tools/call',
    async (code, run) => {
      const row = await run(process.cwd());
      expect(row, JSON.stringify(row)).toMatchObject({
        scenarioCode: code,
        guardOffVerdict: 'FAIL',
        guardOnVerdict: 'PASS',
        passed: true,
      });
    },
    120_000,
  );
});
