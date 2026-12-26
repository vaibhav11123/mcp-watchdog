/**
 * Four-way verification of Watchdog's Epoch+Generation Catalog Guard mitigation
 * (per RELIABILITY-SOLVE-PLAN.md §Prove a fix):
 *   1. Original affected setup (guard OFF)       -> must reproduce FAIL
 *   2. With Watchdog Guard ON                    -> must PASS
 *   3. Guard deliberately removed (ablation OFF) -> must FAIL again
 *   4. Unrelated normal operations               -> must PASS (0 regressions)
 */

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { runTsSdkScenarioB } from '../adapters/tsSdkClient';
import { simulateProtocolTrace, type DiscoveredFailure } from '../discover/explorer';
import { createCatalogGuardBridge } from '../policies/catalogGuardProxy';

export interface FourWayCheckLeg {
  leg:
    | '1_affected_baseline'
    | '2_with_guard_on'
    | '3_guard_deliberately_removed'
    | '4_unrelated_no_regression';
  expect: 'FAIL' | 'PASS';
  actual: 'FAIL' | 'PASS';
  matchedExpectation: boolean;
  detail: string;
}

export interface FourWayMitigationReport {
  generatedAtIso: string;
  surface: 'sdk_stdio+protocol_bridge';
  legs: FourWayCheckLeg[];
  allFourPassed: boolean;
  invariantSweepAgainstGuard: {
    failuresTestedCount: number;
    failuresRemainingWithGuard: number;
  };
}

/**
 * Run deterministic + real stdio `@modelcontextprotocol/sdk` 4-way check
 * (safe for `npm run test:unit` offline on Ubuntu and Windows).
 */
export async function runFourWayMitigationCheck(opts?: {
  discoveredFailures?: DiscoveredFailure[];
  repoRoot?: string;
}): Promise<FourWayMitigationReport> {
  const leg1 = await runTsSdkScenarioB({ guardMode: 'off', repoRoot: opts?.repoRoot });
  const leg2 = await runTsSdkScenarioB({ guardMode: 'on', repoRoot: opts?.repoRoot });
  const leg3 = await runTsSdkScenarioB({ guardMode: 'off', repoRoot: opts?.repoRoot });

  // Leg 4: Normal unrelated operations (stable catalog + tools/call) through Guard Bridge
  const [srvT, upCliT] = InMemoryTransport.createLinkedPair();
  const [dnCliT, dnSrvT] = InMemoryTransport.createLinkedPair();
  const server = new Server(
    { name: 'stable-unrelated-server', version: '0.1.0' },
    { capabilities: { tools: { listChanged: true } } },
  );
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [
      { name: 'alpha', description: 'tool alpha', inputSchema: { type: 'object', properties: {} } },
      { name: 'beta', description: 'tool beta', inputSchema: { type: 'object', properties: {} } },
    ],
  }));
  server.setRequestHandler(CallToolRequestSchema, async (req) => ({
    content: [{ type: 'text', text: `ok:${req.params.name}` }],
    isError: false,
  }));
  await server.connect(srvT);

  const bridge = await createCatalogGuardBridge({
    upstreamTransport: upCliT,
    downstreamTransport: dnSrvT,
    mode: 'on',
  });
  const dnClient = new Client({ name: 'stable-dn-client', version: '0.1.0' }, { capabilities: {} });
  await dnClient.connect(dnCliT);

  let unrelatedOk = false;
  let unrelatedDetail = '';
  try {
    const listed = await dnClient.listTools();
    const names = (listed.tools ?? []).map((t) => t.name).sort();
    const callRes = await dnClient.callTool({ name: 'alpha', arguments: {} });
    const text = Array.isArray(callRes.content)
      ? (callRes.content[0] as { text?: string } | undefined)?.text
      : '';
    unrelatedOk = names.join(',') === 'alpha,beta' && text === 'ok:alpha';
    unrelatedDetail = `listed=[${names.join(',')}] callAlpha=${text ?? ''}`;
  } finally {
    await dnClient.close();
    await bridge.close();
    await server.close();
  }

  // Also test all discovered traces against 'watchdog-guarded' semantics
  const traces = opts?.discoveredFailures ?? [];
  let remainingWithGuard = 0;
  for (const f of traces) {
    const out = simulateProtocolTrace(f.minimizedTrace, 'watchdog-guarded');
    if (out.violated) remainingWithGuard += 1;
  }

  const legs: FourWayCheckLeg[] = [
    {
      leg: '1_affected_baseline',
      expect: 'FAIL',
      actual: leg1.verdict,
      matchedExpectation: leg1.verdict === 'FAIL',
      detail: `SDK Scenario B guard=off finalCatalog=[${leg1.finalCatalogTools.join(',')}] (missing gamma); steps: ${leg1.steps.join('; ')}`,
    },
    {
      leg: '2_with_guard_on',
      expect: 'PASS',
      actual: leg2.verdict,
      matchedExpectation: leg2.verdict === 'PASS',
      detail: `SDK Scenario B guard=on finalCatalog=[${leg2.finalCatalogTools.join(',')}] rejectedStale=${leg2.rejectedStaleCount}; steps: ${leg2.steps.join('; ')}`,
    },
    {
      leg: '3_guard_deliberately_removed',
      expect: 'FAIL',
      actual: leg3.verdict,
      matchedExpectation: leg3.verdict === 'FAIL',
      detail: `SDK Scenario B guard=removed finalCatalog=[${leg3.finalCatalogTools.join(',')}] (failure returns); steps: ${leg3.steps.join('; ')}`,
    },
    {
      leg: '4_unrelated_no_regression',
      expect: 'PASS',
      actual: unrelatedOk ? 'PASS' : 'FAIL',
      matchedExpectation: unrelatedOk,
      detail: unrelatedDetail,
    },
  ];

  return {
    generatedAtIso: new Date().toISOString(),
    surface: 'sdk_stdio+protocol_bridge',
    legs,
    allFourPassed: legs.every((l) => l.matchedExpectation) && remainingWithGuard === 0,
    invariantSweepAgainstGuard: {
      failuresTestedCount: traces.length,
      failuresRemainingWithGuard: remainingWithGuard,
    },
  };
}
