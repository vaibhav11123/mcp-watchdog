import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type Tool,
} from '@modelcontextprotocol/sdk/types.js';
import {
  ALL_REFERENCE_INVARIANTS,
  createCatalogGuardBridge,
  evaluateReferenceModelTrace,
  GuardedCatalogClient,
  type GuardMutant,
  type ReferenceModelOp,
} from '../../../packages/reliability-bench/src/index';

function mkTool(name: string): Tool {
  return { name, description: name, inputSchema: { type: 'object', properties: {} } };
}

function makeInMemoryServer(initial: string[]): {
  tools: Map<string, Tool>;
  server: Server;
  clientTransport: InMemoryTransport;
  serverTransport: InMemoryTransport;
} {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const tools = new Map(initial.map((n) => [n, mkTool(n)]));
  const server = new Server(
    { name: 'inv-fixture', version: '0.1.0' },
    { capabilities: { tools: { listChanged: true } } },
  );
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [...tools.values()] }));
  server.setRequestHandler(CallToolRequestSchema, async (req) => ({
    content: [{ type: 'text', text: `ok:${req.params.name}` }],
    isError: false,
  }));
  return { tools, server, clientTransport, serverTransport };
}

describe('Workstream B1: reference model invariants + Watchdog Guard mutation tests', () => {
  it('INV-1 (no stale generation overwrite): naive fails, Guard passes, skip_generation_fence mutant fails', async () => {
    const naiveTrace: ReferenceModelOp[] = [
      { kind: 'connect', handleId: 'c1' },
      { kind: 'list_start', reqId: 'r1' },
      { kind: 'mutate', add: ['gamma'] },
      { kind: 'notify' },
      { kind: 'list_start', reqId: 'r2' },
      { kind: 'list_response', reqId: 'r2', committedByHost: true },
      { kind: 'list_response', reqId: 'r1', committedByHost: true },
      { kind: 'shutdown', closedHandles: ['c1'] },
    ];
    const naive = evaluateReferenceModelTrace(naiveTrace);
    expect(naive.ok).toBe(false);
    expect(naive.violations.map((v) => v.invariant)).toContain(
      'INV-1_no_stale_generation_overwrite',
    );

    const runWithClient = async (mutant?: GuardMutant) => {
      const fx = makeInMemoryServer(['alpha', 'beta']);
      await fx.server.connect(fx.serverTransport);
      const client = new Client({ name: 'inv1', version: '0.1.0' }, { capabilities: {} });
      await client.connect(fx.clientTransport);
      const guard = new GuardedCatalogClient(client, mutant);
      try {
        const g1 = guard.getGeneration();
        const r1 = await client.listTools();
        fx.tools.set('gamma', mkTool('gamma'));
        guard.notifyChanged();
        const g2 = guard.getGeneration();
        const r2 = await client.listTools();

        const c2 = guard.tryCommit(guard.getEpoch(), g2, r2.tools);
        const c1 = guard.tryCommit(guard.getEpoch(), g1, r1.tools);
        return evaluateReferenceModelTrace([
          { kind: 'connect', handleId: 'c1' },
          { kind: 'list_start', reqId: 'r1' },
          { kind: 'mutate', add: ['gamma'] },
          { kind: 'notify' },
          { kind: 'list_start', reqId: 'r2' },
          {
            kind: 'list_response',
            reqId: 'r2',
            commitTools: r2.tools.map((t) => t.name),
            committedByHost: c2,
          },
          {
            kind: 'list_response',
            reqId: 'r1',
            commitTools: r1.tools.map((t) => t.name),
            committedByHost: c1,
          },
          { kind: 'shutdown', closedHandles: ['c1'] },
        ]);
      } finally {
        await client.close();
        await fx.server.close();
      }
    };

    const guarded = await runWithClient(undefined);
    expect(guarded.ok).toBe(true);
    expect(guarded.finalCommittedCatalog).toEqual(['alpha', 'beta', 'gamma']);

    const mutantKilled = await runWithClient('skip_generation_fence');
    expect(mutantKilled.ok).toBe(false);
    expect(mutantKilled.violations[0]?.invariant).toBe('INV-1_no_stale_generation_overwrite');
  });

  it('INV-2 (no obsolete epoch commit): naive fails, Guard passes, skip_epoch_fence mutant fails', async () => {
    const naive = evaluateReferenceModelTrace([
      { kind: 'connect', handleId: 'c1' },
      { kind: 'list_start', reqId: 'r1' },
      { kind: 'mutate', add: ['gamma'] },
      { kind: 'reconnect', newHandleId: 'c2', closedOldHandle: true },
      { kind: 'list_response', reqId: 'r1', committedByHost: true },
      { kind: 'shutdown', closedHandles: ['c2'] },
    ]);
    expect(naive.ok).toBe(false);
    expect(naive.violations[0]?.invariant).toBe('INV-2_no_obsolete_epoch_commit');

    const runWithClient = async (mutant?: GuardMutant) => {
      const fx = makeInMemoryServer(['alpha', 'beta']);
      await fx.server.connect(fx.serverTransport);
      const client = new Client({ name: 'inv2', version: '0.1.0' }, { capabilities: {} });
      await client.connect(fx.clientTransport);
      const guard = new GuardedCatalogClient(client, mutant);
      try {
        const oldEpoch = guard.getEpoch();
        const oldGen = guard.getGeneration();
        const oldSnap = (await client.listTools()).tools;
        fx.tools.set('gamma', mkTool('gamma'));
        guard.bumpEpoch();
        const cOld = guard.tryCommit(oldEpoch, oldGen, oldSnap);
        return evaluateReferenceModelTrace([
          { kind: 'connect', handleId: 'c1' },
          { kind: 'list_start', reqId: 'r1' },
          { kind: 'mutate', add: ['gamma'] },
          { kind: 'reconnect', newHandleId: 'c2', closedOldHandle: true },
          {
            kind: 'list_response',
            reqId: 'r1',
            commitTools: oldSnap.map((t) => t.name),
            committedByHost: cOld,
          },
          { kind: 'shutdown', closedHandles: ['c2'] },
        ]);
      } finally {
        await client.close();
        await fx.server.close();
      }
    };

    expect((await runWithClient(undefined)).ok).toBe(true);
    const mutant = await runWithClient('skip_epoch_fence');
    expect(mutant.ok).toBe(false);
    expect(mutant.violations[0]?.invariant).toBe('INV-2_no_obsolete_epoch_commit');
  });

  it('INV-3 (no removed tool resurrection): naive fails, Guard passes, skip_generation_fence mutant fails', async () => {
    const naive = evaluateReferenceModelTrace([
      { kind: 'connect', handleId: 'c1' },
      { kind: 'list_start', reqId: 'r1' },
      { kind: 'mutate', remove: ['beta'] },
      { kind: 'notify' },
      { kind: 'list_start', reqId: 'r2' },
      { kind: 'list_response', reqId: 'r2', committedByHost: true },
      { kind: 'list_response', reqId: 'r1', committedByHost: true },
      { kind: 'shutdown', closedHandles: ['c1'] },
    ]);
    expect(naive.ok).toBe(false);
    expect(naive.violations[0]?.invariant).toBe('INV-3_no_removed_tool_resurrection');

    const runWithClient = async (mutant?: GuardMutant) => {
      const fx = makeInMemoryServer(['alpha', 'beta']);
      await fx.server.connect(fx.serverTransport);
      const client = new Client({ name: 'inv3', version: '0.1.0' }, { capabilities: {} });
      await client.connect(fx.clientTransport);
      const guard = new GuardedCatalogClient(client, mutant);
      try {
        const g1 = guard.getGeneration();
        const r1 = await client.listTools();
        fx.tools.delete('beta');
        guard.notifyChanged();
        const g2 = guard.getGeneration();
        const r2 = await client.listTools();
        const c2 = guard.tryCommit(guard.getEpoch(), g2, r2.tools);
        const c1 = guard.tryCommit(guard.getEpoch(), g1, r1.tools);
        return evaluateReferenceModelTrace([
          { kind: 'connect', handleId: 'c1' },
          { kind: 'list_start', reqId: 'r1' },
          { kind: 'mutate', remove: ['beta'] },
          { kind: 'notify' },
          { kind: 'list_start', reqId: 'r2' },
          {
            kind: 'list_response',
            reqId: 'r2',
            commitTools: r2.tools.map((t) => t.name),
            committedByHost: c2,
          },
          {
            kind: 'list_response',
            reqId: 'r1',
            commitTools: r1.tools.map((t) => t.name),
            committedByHost: c1,
          },
          { kind: 'shutdown', closedHandles: ['c1'] },
        ]);
      } finally {
        await client.close();
        await fx.server.close();
      }
    };

    const guarded = await runWithClient(undefined);
    expect(guarded.ok).toBe(true);
    expect(guarded.finalCommittedCatalog).toEqual(['alpha']);

    const mutant = await runWithClient('skip_generation_fence');
    expect(mutant.ok).toBe(false);
    expect(mutant.violations[0]?.invariant).toBe('INV-3_no_removed_tool_resurrection');
  });

  it('INV-4 (no partial or cancelled commit): naive fails, Guard passes, allow_partial_or_cancelled mutant fails', async () => {
    const naive = evaluateReferenceModelTrace([
      { kind: 'connect', handleId: 'c1' },
      { kind: 'list_start', reqId: 'r1' },
      { kind: 'cancel', reqId: 'r1', partialCommitTools: ['alpha'], committedByHost: true },
      { kind: 'shutdown', closedHandles: ['c1'] },
    ]);
    expect(naive.ok).toBe(false);
    expect(naive.violations[0]?.invariant).toBe('INV-4_no_partial_or_cancelled_commit');

    const runWithClient = async (mutant?: GuardMutant) => {
      const fx = makeInMemoryServer(['alpha', 'beta']);
      await fx.server.connect(fx.serverTransport);
      const client = new Client({ name: 'inv4', version: '0.1.0' }, { capabilities: {} });
      await client.connect(fx.clientTransport);
      const guard = new GuardedCatalogClient(client, mutant);
      try {
        const partialTools = [mkTool('alpha')];
        const committed = guard.tryCommit(guard.getEpoch(), guard.getGeneration(), partialTools, {
          cancelled: true,
          partial: true,
        });
        return evaluateReferenceModelTrace([
          { kind: 'connect', handleId: 'c1' },
          { kind: 'list_start', reqId: 'r1' },
          {
            kind: 'cancel',
            reqId: 'r1',
            partialCommitTools: ['alpha'],
            committedByHost: committed,
          },
          { kind: 'shutdown', closedHandles: ['c1'] },
        ]);
      } finally {
        await client.close();
        await fx.server.close();
      }
    };

    expect((await runWithClient(undefined)).ok).toBe(true);
    const mutant = await runWithClient('allow_partial_or_cancelled');
    expect(mutant.ok).toBe(false);
    expect(mutant.violations[0]?.invariant).toBe('INV-4_no_partial_or_cancelled_commit');
  });

  it('INV-5 (stable catalog preserved): naive corruption fails, Guard passes, drop_stable_tools mutant fails', async () => {
    const naive = evaluateReferenceModelTrace([
      { kind: 'connect', handleId: 'c1' },
      { kind: 'list_start', reqId: 'r1' },
      { kind: 'list_response', reqId: 'r1', commitTools: ['alpha'], committedByHost: true },
      { kind: 'shutdown', closedHandles: ['c1'] },
    ]);
    expect(naive.ok).toBe(false);
    expect(naive.violations[0]?.invariant).toBe('INV-5_stable_catalog_preserved');

    const runWithBridge = async (mutant?: GuardMutant) => {
      const fx = makeInMemoryServer(['alpha', 'beta']);
      await fx.server.connect(fx.serverTransport);
      const [dnCli, dnSrv] = InMemoryTransport.createLinkedPair();
      const bridge = await createCatalogGuardBridge({
        upstreamTransport: fx.clientTransport,
        downstreamTransport: dnSrv,
        mode: 'on',
        _testOnlyMutant: mutant,
      });
      const dnClient = new Client({ name: 'inv5', version: '0.1.0' }, { capabilities: {} });
      await dnClient.connect(dnCli);
      try {
        const res = await dnClient.listTools();
        return evaluateReferenceModelTrace([
          { kind: 'connect', handleId: 'c1' },
          { kind: 'list_start', reqId: 'r1' },
          {
            kind: 'list_response',
            reqId: 'r1',
            commitTools: res.tools.map((t) => t.name),
            committedByHost: true,
          },
          { kind: 'shutdown', closedHandles: ['c1'] },
        ]);
      } finally {
        await dnClient.close();
        await bridge.close();
        await fx.server.close();
      }
    };

    const guarded = await runWithBridge(undefined);
    expect(guarded.ok).toBe(true);
    expect(guarded.finalCommittedCatalog).toEqual(['alpha', 'beta']);

    const mutant = await runWithBridge('drop_stable_tools');
    expect(mutant.ok).toBe(false);
    expect(mutant.violations[0]?.invariant).toBe('INV-5_stable_catalog_preserved');
  });

  it('INV-6 (clean shutdown / zero leaked transports & child processes): Guard passes, skip_upstream_close mutant fails', async () => {
    const naive = evaluateReferenceModelTrace([
      { kind: 'connect', handleId: 'child-1' },
      { kind: 'shutdown', closedHandles: [], leakedPids: [99999] },
    ]);
    expect(naive.ok).toBe(false);
    expect(naive.violations[0]?.invariant).toBe('INV-6_clean_shutdown_no_leaks');

    // Also verify real stdio child process lifecycle through CatalogGuardBridge
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-inv6-'));
    try {
      const sdkServerUrl = pathToFileURL(
        path.join(process.cwd(), 'node_modules/@modelcontextprotocol/sdk/dist/esm/server/index.js'),
      ).href;
      const sdkStdioUrl = pathToFileURL(
        path.join(process.cwd(), 'node_modules/@modelcontextprotocol/sdk/dist/esm/server/stdio.js'),
      ).href;
      const sdkTypesUrl = pathToFileURL(
        path.join(process.cwd(), 'node_modules/@modelcontextprotocol/sdk/dist/esm/types.js'),
      ).href;
      const serverScript = path.join(tmpDir, 'echo-mcp.mjs');
      fs.writeFileSync(
        serverScript,
        `import { Server } from ${JSON.stringify(sdkServerUrl)};
import { StdioServerTransport } from ${JSON.stringify(sdkStdioUrl)};
import { ListToolsRequestSchema } from ${JSON.stringify(sdkTypesUrl)};
const s = new Server({ name: 'inv6-srv', version: '0.1.0' }, { capabilities: { tools: {} } });
s.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [{ name: 'alpha', description: 'A', inputSchema: { type: 'object', properties: {} } }] }));
const t = new StdioServerTransport();
await s.connect(t);
`,
        'utf8',
      );

      const testBridgeLifecycle = async (mutant?: GuardMutant) => {
        const upstreamT = new StdioClientTransport({
          command: process.execPath,
          args: [serverScript],
          stderr: 'pipe',
        });
        const [dnCli, dnSrv] = InMemoryTransport.createLinkedPair();
        const bridge = await createCatalogGuardBridge({
          upstreamTransport: upstreamT,
          downstreamTransport: dnSrv,
          mode: 'on',
          _testOnlyMutant: mutant,
        });
        const dnClient = new Client({ name: 'inv6-dn', version: '0.1.0' }, { capabilities: {} });
        await dnClient.connect(dnCli);
        const pid = upstreamT.pid;
        expect(typeof pid).toBe('number');
        const listRes = await dnClient.listTools();
        expect(listRes.tools.map((t) => t.name)).toEqual(['alpha']);

        await dnClient.close();
        await bridge.close();
        await new Promise((r) => setTimeout(r, 150));

        let alive = false;
        if (pid) {
          for (let i = 0; i < 15; i += 1) {
            try {
              process.kill(pid, 0);
              alive = true;
              if (mutant) break;
              await new Promise((r) => setTimeout(r, 100));
            } catch {
              alive = false;
              break;
            }
          }
        }
        // Clean up leaked child if mutant skipped close
        if (alive && pid) {
          try {
            process.kill(pid, 'SIGKILL');
          } catch {
            /* ignore */
          }
        }
        return evaluateReferenceModelTrace([
          { kind: 'connect', handleId: 'child-1' },
          {
            kind: 'shutdown',
            closedHandles: alive ? [] : ['child-1'],
            leakedPids: alive && pid ? [pid] : [],
          },
        ]);
      };

      const clean = await testBridgeLifecycle(undefined);
      expect(clean.ok).toBe(true);
      expect(clean.openHandles).toEqual([]);
      expect(clean.leakedPids).toEqual([]);

      const mutant = await testBridgeLifecycle('skip_upstream_close');
      expect(mutant.ok).toBe(false);
      expect(mutant.violations[0]?.invariant).toBe('INV-6_clean_shutdown_no_leaks');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }

    expect(ALL_REFERENCE_INVARIANTS).toHaveLength(6);
    void spawn;
  });
});
