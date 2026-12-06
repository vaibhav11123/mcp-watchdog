import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import {
  fixtureToolNames,
  gradeCat04Seed,
  gradeModelTurn,
  prewarmFailInsideList2,
  scoreStatusMonotonicity,
  type Cat04Acks,
} from '../../../packages/reliability-bench/src/scenarios/liveCodexCat04';
import {
  FS_BARRIER,
  barrierExists,
  readSharedCatalog,
  resetBarrierDir,
  touchBarrier,
  waitForBarrier,
} from '../../../packages/reliability-bench/src/stdio/fsBarrier';

const ALL_ACKS: Cat04Acks = {
  list1Started: true,
  gammaRegistered: true,
  list1Released: true,
  list1Returned: true,
  list2Started: true,
  deltaRegistered: true,
  list2Released: true,
  list2Returned: true,
};
const ORACLE = ['alpha', 'beta', 'delta', 'gamma'];
const OK = { gamma: { ok: true }, delta: { ok: true } };

describe('EXP-CAT-04 grading', () => {
  it('passes when status converges, tools are callable, and nothing regresses', () => {
    const g = gradeCat04Seed({
      acks: ALL_ACKS,
      holdTimedOut: false,
      oracleTools: ORACLE,
      olderCatalogReleased: true,
      finalStatusTools: ORACLE,
      staleOverwriteCount: 0,
      callable: OK,
    });
    expect(g.verdict).toBe('PASS');
    expect(g.gates.trigger).toBe('triggered');
  });

  it('fails when the older refresh response wins at the deadline', () => {
    const g = gradeCat04Seed({
      acks: ALL_ACKS,
      holdTimedOut: false,
      oracleTools: ORACLE,
      olderCatalogReleased: true,
      finalStatusTools: ['alpha', 'beta', 'gamma'],
      staleOverwriteCount: 0,
      callable: OK,
    });
    expect(g.verdict).toBe('FAIL');
    expect(g.gates.failure_fingerprint).toBe('cat04:delta:0:none');
  });

  it('is inconclusive when any ack is missing or a hold timed out', () => {
    const missing = gradeCat04Seed({
      acks: { ...ALL_ACKS, list2Started: false },
      holdTimedOut: false,
      oracleTools: ORACLE,
      olderCatalogReleased: false,
      finalStatusTools: ['alpha', 'beta'],
      staleOverwriteCount: 0,
      callable: OK,
    });
    expect(missing.verdict).toBe('INCONCLUSIVE');
    expect(missing.gates.blocking_precondition).toBe('missing_acks:list2Started');
    const timedOut = gradeCat04Seed({
      acks: ALL_ACKS,
      holdTimedOut: true,
      oracleTools: ORACLE,
      olderCatalogReleased: true,
      finalStatusTools: ORACLE,
      staleOverwriteCount: 0,
      callable: OK,
    });
    expect(timedOut.verdict).toBe('INCONCLUSIVE');
  });

  it('grades the no-delta minimization without requiring the delta ack', () => {
    const g = gradeCat04Seed({
      acks: { ...ALL_ACKS, deltaRegistered: false, prewarmFailed: true },
      holdTimedOut: false,
      oracleTools: ['alpha', 'beta', 'gamma'],
      olderCatalogReleased: false,
      prewarmFailedDuringList2: true,
      withDelta: false,
      finalStatusTools: ['alpha', 'beta'],
      staleOverwriteCount: 0,
      callable: { gamma: { ok: true }, delta: { ok: false } },
    });
    expect(g.verdict).toBe('FAIL');
    expect(g.gates.trigger).toBe('triggered');
    expect(g.gates.failure_fingerprint).toBe('cat04:gamma:0:none');
  });

  it('is inconclusive when the prewarm gate never proved its failure', () => {
    const g = gradeCat04Seed({
      acks: { ...ALL_ACKS, prewarmFailed: false },
      holdTimedOut: false,
      oracleTools: ORACLE,
      olderCatalogReleased: true,
      finalStatusTools: ['alpha', 'beta'],
      staleOverwriteCount: 0,
      callable: OK,
    });
    expect(g.verdict).toBe('INCONCLUSIVE');
    expect(g.gates.blocking_precondition).toBe('missing_acks:prewarmFailed');
  });

  it('places the prewarm failure inside list#2 only before the fixture return', () => {
    const server = [
      { type: 'tools/list.start', seq: 2, seedMs: 487 },
      { type: 'tools/list.return', seq: 2, seedMs: 551 },
    ];
    const fail = (atMs: number) => [{ type: 'fail', atMs }];
    expect(prewarmFailInsideList2(fail(500), server)).toBe(true);
    expect(prewarmFailInsideList2(fail(551), server)).toBe(false);
    expect(prewarmFailInsideList2(fail(557), server)).toBe(false);
    expect(prewarmFailInsideList2([], server)).toBe(false);
  });

  it('grades the model-facing turn from the first captured request', () => {
    expect(
      fixtureToolNames(['mcp__watchdog_agg__gamma', 'mcp__watchdog_agg__alpha', 'other'], ORACLE),
    ).toEqual(['alpha', 'gamma']);
    const stale = gradeModelTurn({
      captured: [{ atMs: 1, rawWireNames: ['mcp__a__alpha', 'mcp__a__beta'], allToolNames: [] }],
      oracleTools: ORACLE,
      expected: ORACLE,
      turnCompleted: true,
      statusAfterTurn: ['alpha', 'beta'],
    });
    expect(stale.verdict).toBe('FAIL');
    expect(stale.missingFromModel).toEqual(['delta', 'gamma']);
    const none = gradeModelTurn({
      captured: [],
      oracleTools: ORACLE,
      expected: ORACLE,
      turnCompleted: false,
      statusAfterTurn: null,
    });
    expect(none.verdict).toBe('INCONCLUSIVE');
  });

  it('counts status regressions of tools the oracle still has', () => {
    const r = scoreStatusMonotonicity(
      [
        { tools: ['alpha', 'beta', 'delta', 'gamma'] },
        { tools: null },
        { tools: ['alpha', 'beta', 'gamma'] },
        { tools: ['alpha', 'beta', 'delta', 'gamma'] },
      ],
      ORACLE,
    );
    expect(r).toEqual({ staleOverwriteCount: 1, unexpectedRemovals: ['delta'] });
  });
});

describe('EXP-CAT-04 fixture control (two holds over real stdio)', () => {
  it('releases an older refresh snapshot after delta registers, then serves truth', async () => {
    const barrierDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-cat04-fixture-'));
    resetBarrierDir(barrierDir);
    touchBarrier(barrierDir, FS_BARRIER.holdList2);
    const repoRoot = process.cwd();
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [
        path.join(repoRoot, 'node_modules/tsx/dist/cli.mjs'),
        path.join(repoRoot, 'packages/reliability-bench/src/stdio/barrierAggregatorMain.ts'),
      ],
      cwd: repoRoot,
      env: { ...process.env, RELIABILITY_BENCH_BARRIER_DIR: barrierDir },
    });
    const client = new Client({ name: 'cat04-fixture', version: '0.1.0' }, { capabilities: {} });
    await client.connect(transport);
    const names = async (p: ReturnType<Client['listTools']>): Promise<string[]> =>
      (await p).tools.map((t) => t.name).sort();
    try {
      const list1 = client.listTools();
      expect(await waitForBarrier(barrierDir, FS_BARRIER.listStarted, 10_000)).toBe('signaled');
      touchBarrier(barrierDir, FS_BARRIER.register);
      expect(await waitForBarrier(barrierDir, FS_BARRIER.registeredAck, 10_000)).toBe('signaled');
      touchBarrier(barrierDir, FS_BARRIER.releaseHold);
      expect(await names(list1)).toEqual(['alpha', 'beta']);

      const list2 = client.listTools();
      expect(await waitForBarrier(barrierDir, FS_BARRIER.list2Started, 10_000)).toBe('signaled');
      touchBarrier(barrierDir, FS_BARRIER.registerDelta);
      expect(await waitForBarrier(barrierDir, FS_BARRIER.deltaRegisteredAck, 10_000)).toBe(
        'signaled',
      );
      touchBarrier(barrierDir, FS_BARRIER.releaseHold2);
      expect(await waitForBarrier(barrierDir, FS_BARRIER.released2Ack, 10_000)).toBe('signaled');
      expect(await names(list2)).toEqual(['alpha', 'beta', 'gamma']);
      expect(barrierExists(barrierDir, FS_BARRIER.heldList2Returned)).toBe(true);
      expect(barrierExists(barrierDir, FS_BARRIER.holdTimedOut)).toBe(false);

      expect(await names(client.listTools())).toEqual(ORACLE);
      expect(readSharedCatalog(barrierDir)?.tools.slice().sort()).toEqual(ORACLE);
    } finally {
      await client.close();
      fs.rmSync(barrierDir, { recursive: true, force: true });
    }
  }, 60_000);
});
