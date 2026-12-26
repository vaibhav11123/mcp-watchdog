import { describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { ddmin } from '../../../packages/reliability-bench/src/minimizer/deltaMinimize';
import {
  runDiscoveryGenerator,
  runHandwrittenScenarioBBaseline,
  simulateProtocolTrace,
  type ExplorerStep,
} from '../../../packages/reliability-bench/src/discover/explorer';
import { runEqualBudgetBakeoff } from '../../../packages/reliability-bench/src/scenarios/bakeoff';
import {
  GuardedCatalogClient,
  createCatalogGuardBridge,
} from '../../../packages/reliability-bench/src/policies/catalogGuardProxy';
import { runFourWayMitigationCheck } from '../../../packages/reliability-bench/src/scenarios/fourWayMitigation';

describe('ddmin delta minimizer', () => {
  it('shrinks noisy failing trace while preserving exact fingerprint', async () => {
    const noisyTrace: ExplorerStep[] = [
      { op: 'connect' },
      { op: 'register_tool', toolName: 'delta' },
      { op: 'begin_discovery' },
      { op: 'complete_discovery', targetRequestIndex: 'newest' },
      { op: 'begin_discovery' },
      { op: 'register_tool', toolName: 'gamma' },
      { op: 'deliver_notify' },
      { op: 'complete_discovery', targetRequestIndex: 'newest' },
      { op: 'complete_discovery', targetRequestIndex: 'oldest' },
      { op: 'register_tool', toolName: 'epsilon' },
    ];

    const out = await ddmin({
      sequence: noisyTrace,
      targetFingerprint: 'stale_discovery_overwrite',
      predicate: (cand) => {
        const res = simulateProtocolTrace(cand, 'broken-overwrite');
        return { matches: res.violated, fingerprint: res.failureClass ?? undefined };
      },
    });

    expect(out.minimizeGate).toBe('preserved');
    expect(out.replayGate).toBe('replayed');
    expect(out.minimizedLength).toBeLessThan(out.originalLength);
    expect(out.reductionRatio).toBeGreaterThan(0);

    const replay = simulateProtocolTrace(out.minimizedSequence, 'broken-overwrite');
    expect(replay.violated).toBe(true);
    expect(replay.failureClass).toBe('stale_discovery_overwrite');
  });
});

describe('discovery generators and equal-budget bake-off', () => {
  it('runs 30 seeded campaigns with held-out corpus split, confidence intervals, 0% guard FP, and separate conformance spec check', async () => {
    const bakeoff = await runEqualBudgetBakeoff({
      budgetExecs: 250,
      seed: 92831,
      campaigns: 30,
      includeLiveConformance: false,
    });

    expect(bakeoff.beatSimpleBaselines).toBe(true);
    expect(bakeoff.frozenCorpora.knownCorpus).toHaveLength(2);
    expect(bakeoff.frozenCorpora.heldOutCorpus).toHaveLength(4);
    expect(bakeoff.complementarySpecCheck.role).toBe(
      'protocol_spec_conformance_not_race_generator',
    );
    expect(bakeoff.methods.some((m) => m.method.includes('conformance'))).toBe(false);

    expect(bakeoff.multiCampaign.campaignCount).toBe(30);
    expect(bakeoff.multiCampaign.seeds).toHaveLength(30);

    const hwAgg = bakeoff.multiCampaign.aggregates.find((a) => a.method === 'handwritten')!;
    const covAgg = bakeoff.multiCampaign.aggregates.find((a) => a.method === 'coverage_guided')!;
    const diffAgg = bakeoff.multiCampaign.aggregates.find((a) => a.method === 'differential')!;
    expect(hwAgg.heldOutClassesFound.mean).toBeLessThan(covAgg.heldOutClassesFound.mean);
    expect(covAgg.heldOutClassesFound.mean).toBeGreaterThanOrEqual(2.5);
    expect(covAgg.watchdogGuardedFalsePositiveRate.mean).toBe(0);
    expect(diffAgg.watchdogGuardedFalsePositiveRate.mean).toBe(0);

    const hwStandalone = await runHandwrittenScenarioBBaseline(50);
    expect(hwStandalone.uniqueClassCount).toBeLessThanOrEqual(2);
    expect(hwStandalone.heldOutClassCount).toBe(0);
  });

  it('Watchdog guarded semantics eliminate all discovered catalog-race violations', async () => {
    const cov = await runDiscoveryGenerator({
      strategy: 'coverage_guided',
      budgetExecs: 300,
      seed: 92831,
    });
    expect(cov.findings.length).toBeGreaterThanOrEqual(4);
    for (const finding of cov.findings) {
      const guarded = simulateProtocolTrace(finding.minimizedTrace, 'watchdog-guarded');
      expect(guarded.violated).toBe(false);
    }
  });
});

describe('CatalogGuardProxy and GuardedCatalogClient 4-way verification', () => {
  it('blocks stale in-flight completion on InMemoryTransport while passing unrelated ops', async () => {
    let holdFirst = true;
    let releaseFirst!: () => void;
    const heldPromise = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const tools = new Map([
      [
        'alpha',
        { name: 'alpha', description: 'A', inputSchema: { type: 'object', properties: {} } },
      ],
      ['beta', { name: 'beta', description: 'B', inputSchema: { type: 'object', properties: {} } }],
    ]);

    const [srvT, upCliT] = InMemoryTransport.createLinkedPair();
    const [dnCliT, dnSrvT] = InMemoryTransport.createLinkedPair();

    const upstream = new Server(
      { name: 'mem-agg', version: '0.1.0' },
      { capabilities: { tools: { listChanged: true } } },
    );
    upstream.setRequestHandler(ListToolsRequestSchema, async () => {
      const snap = [...tools.values()];
      if (holdFirst) {
        holdFirst = false;
        tools.set('gamma', {
          name: 'gamma',
          description: 'G',
          inputSchema: { type: 'object', properties: {} },
        });
        void upstream.sendToolListChanged();
        await heldPromise;
      }
      return { tools: snap };
    });
    upstream.setRequestHandler(CallToolRequestSchema, async (req) => ({
      content: [{ type: 'text', text: `ok:${req.params.name}` }],
      isError: false,
    }));
    await upstream.connect(srvT);

    const bridge = await createCatalogGuardBridge({
      upstreamTransport: upCliT,
      downstreamTransport: dnSrvT,
      mode: 'on',
    });

    const dnClient = new Client(
      { name: 'guarded-mem-client', version: '0.1.0' },
      { capabilities: {} },
    );
    await dnClient.connect(dnCliT);
    const guardClient = new GuardedCatalogClient(dnClient);

    try {
      const pending = guardClient.reconcile();
      await new Promise((r) => setTimeout(r, 20));
      releaseFirst();
      const settled = await pending;
      const names = settled.map((t) => t.name).sort();
      expect(names).toEqual(['alpha', 'beta', 'gamma']);
      expect(bridge.events.some((e) => e.type === 'guard.rejected_stale_generation')).toBe(true);
    } finally {
      await dnClient.close();
      await bridge.close();
      await upstream.close();
    }
  });

  it('passes full 4-way SDK stdio mitigation check (offline)', async () => {
    const cov = await runDiscoveryGenerator({
      strategy: 'coverage_guided',
      budgetExecs: 200,
      seed: 92831,
    });
    const report = await runFourWayMitigationCheck({ discoveredFailures: cov.findings });
    // The message carries each leg's detail, including the Scenario B steps and their timings.
    expect(report.legs, JSON.stringify(report.legs, null, 2)).toMatchObject([
      { leg: '1_affected_baseline', actual: 'FAIL' },
      { leg: '2_with_guard_on', actual: 'PASS' },
      { leg: '3_guard_deliberately_removed', actual: 'FAIL' },
      { leg: '4_unrelated_no_regression', actual: 'PASS' },
    ]);
    expect(report.invariantSweepAgainstGuard.failuresRemainingWithGuard).toBe(0);
    expect(report.allFourPassed).toBe(true);
  }, 60_000);
});
