import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { runLiveAllClassesStdioMatrix } from '../../../packages/reliability-bench/src/adapters/tsSdkClient';
import {
  FS_BARRIER,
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

  it('proves all 6 failure classes FAIL without Guard and PASS with Guard ON + live tools/call over real stdio', async () => {
    const report = await runLiveAllClassesStdioMatrix(process.cwd());
    expect(report.totalClasses).toBe(6);
    expect(report.passedClasses).toBe(6);
    expect(report.allSixPassed).toBe(true);
    for (const row of report.classes) {
      expect(row.guardOffVerdict).toBe('FAIL');
      expect(row.guardOnVerdict).toBe('PASS');
      expect(row.passed).toBe(true);
    }
  }, 120_000);
});
