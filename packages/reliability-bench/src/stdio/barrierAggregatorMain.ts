/**
 * Scenario B/C/D/E/F/G stdio aggregator with FS barriers (Magma Reach).
 *
 * Env:
 *   RELIABILITY_BENCH_BARRIER_DIR    — required; rendezvous directory
 *   RELIABILITY_BENCH_WATCH_REGISTER — optional ('1'): poll register/register_delta/remove_beta
 *                                      in background for Scenario C/D/E idle/async mutations
 *   RELIABILITY_BENCH_INITIAL_TOOLS  — optional comma-separated initial tool names (default: alpha,beta)
 *
 * First tools/list: snapshot-at-start, touch list_started, hold until
 * list_hold_release. While held, poll for register / register_delta / remove_beta
 * (ACK before notify to avoid deadlock). Later tools/list returns live catalog,
 * unless hold_list2 is present (Scenario D dual-refresh out-of-order test).
 */

import fs from 'node:fs';
import path from 'node:path';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type Tool,
} from '@modelcontextprotocol/sdk/types.js';
import { FS_BARRIER, barrierExists, clearBarrier, touchBarrier } from './fsBarrier';

const barrierDir = process.env.RELIABILITY_BENCH_BARRIER_DIR;
if (!barrierDir) {
  console.error('RELIABILITY_BENCH_BARRIER_DIR is required');
  process.exit(2);
}

const t0 = Date.now();

function debug(msg: string): void {
  try {
    fs.appendFileSync(
      path.join(barrierDir!, 'debug.log'),
      `${new Date().toISOString()} ${msg}\n`,
      'utf8',
    );
  } catch {
    /* ignore */
  }
}

function recordEvent(event: Record<string, unknown>): void {
  try {
    fs.appendFileSync(
      path.join(barrierDir!, 'events.jsonl'),
      `${JSON.stringify({ atMs: Date.now() - t0, ...event })}\n`,
      'utf8',
    );
  } catch {
    /* ignore */
  }
}

debug(`aggregator start pid=${process.pid} dir=${barrierDir}`);

const initialToolNames = (process.env.RELIABILITY_BENCH_INITIAL_TOOLS ?? 'alpha,beta')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

const tools = new Map<string, Tool>(
  initialToolNames.map((name) => [
    name,
    {
      name,
      description: `tool ${name}`,
      inputSchema: { type: 'object', properties: {} },
    },
  ]),
);

let holdNextList = !barrierExists(barrierDir, FS_BARRIER.releaseHold);
let listSeq = 0;

function tryMutate(server: Server): void {
  if (barrierExists(barrierDir!, FS_BARRIER.register)) {
    if (tools.has('gamma')) {
      touchBarrier(barrierDir!, FS_BARRIER.registeredAck);
      clearBarrier(barrierDir!, FS_BARRIER.register);
    } else {
      tools.set('gamma', {
        name: 'gamma',
        description: 'tool gamma (barrier-registered)',
        inputSchema: { type: 'object', properties: {} },
      });
      debug('registered gamma');
      recordEvent({ type: 'server.register', tool: 'gamma', tools: [...tools.keys()] });
      // ACK before notify — client may be blocked on held tools/list.
      touchBarrier(barrierDir!, FS_BARRIER.registeredAck);
      clearBarrier(barrierDir!, FS_BARRIER.register);
      void server.sendToolListChanged().catch((err) => {
        console.error('sendToolListChanged failed', err);
      });
    }
  }

  if (barrierExists(barrierDir!, FS_BARRIER.registerDelta)) {
    if (tools.has('delta')) {
      touchBarrier(barrierDir!, FS_BARRIER.deltaRegisteredAck);
      clearBarrier(barrierDir!, FS_BARRIER.registerDelta);
    } else {
      tools.set('delta', {
        name: 'delta',
        description: 'tool delta (scenario-D barrier-registered)',
        inputSchema: { type: 'object', properties: {} },
      });
      debug('registered delta');
      recordEvent({ type: 'server.register', tool: 'delta', tools: [...tools.keys()] });
      touchBarrier(barrierDir!, FS_BARRIER.deltaRegisteredAck);
      clearBarrier(barrierDir!, FS_BARRIER.registerDelta);
      void server.sendToolListChanged().catch((err) => {
        console.error('sendToolListChanged delta failed', err);
      });
    }
  }

  if (barrierExists(barrierDir!, FS_BARRIER.removeBeta)) {
    if (!tools.has('beta')) {
      touchBarrier(barrierDir!, FS_BARRIER.removedBetaAck);
      clearBarrier(barrierDir!, FS_BARRIER.removeBeta);
    } else {
      tools.delete('beta');
      debug('removed beta');
      recordEvent({ type: 'server.remove', tool: 'beta', tools: [...tools.keys()] });
      touchBarrier(barrierDir!, FS_BARRIER.removedBetaAck);
      clearBarrier(barrierDir!, FS_BARRIER.removeBeta);
      void server.sendToolListChanged().catch((err) => {
        console.error('sendToolListChanged removeBeta failed', err);
      });
    }
  }
}

async function waitHold(
  server: Server,
  releaseBarrierName: string,
  timeoutMs: number,
): Promise<void> {
  const start = Date.now();
  debug(`hold begin (${releaseBarrierName})`);
  while (Date.now() - start < timeoutMs) {
    tryMutate(server);
    if (barrierExists(barrierDir!, releaseBarrierName)) {
      debug(`hold released (${releaseBarrierName})`);
      return;
    }
    await new Promise((r) => setTimeout(r, 20));
  }
  debug(`hold timeout (${releaseBarrierName})`);
  console.error(`${releaseBarrierName} timed out; returning held snapshot`);
}

async function main(): Promise<void> {
  const server = new Server(
    { name: 'reliability-bench-barrier-agg', version: '0.1.0' },
    { capabilities: { tools: { listChanged: true } } },
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => {
    listSeq += 1;
    const seq = listSeq;
    const snapshotAtStart = [...tools.values()];
    touchBarrier(barrierDir!, FS_BARRIER.listStarted);
    recordEvent({
      type: 'tools/list.start',
      seq,
      holdNextList,
      tools: snapshotAtStart.map((t) => t.name),
    });
    debug(
      `tools/list#${seq} holdNext=${holdNextList} tools=${snapshotAtStart.map((t) => t.name).join(',')}`,
    );

    if (holdNextList) {
      holdNextList = false;
      // Codex MCP startup times out tools/list ~30s — finish Reach well under that.
      await waitHold(server, FS_BARRIER.releaseHold, 25_000);
      debug(`tools/list#${seq} returning held snapshot`);
      recordEvent({
        type: 'tools/list.return',
        seq,
        stale: true,
        tools: snapshotAtStart.map((t) => t.name),
      });
      return { tools: snapshotAtStart };
    }

    if (seq === 2 && barrierExists(barrierDir!, FS_BARRIER.holdList2)) {
      clearBarrier(barrierDir!, FS_BARRIER.holdList2);
      touchBarrier(barrierDir!, FS_BARRIER.list2Started);
      await waitHold(server, FS_BARRIER.releaseHold2, 15_000);
      debug(`tools/list#${seq} returning held list2 snapshot`);
      recordEvent({
        type: 'tools/list.return',
        seq,
        stale: true,
        tools: snapshotAtStart.map((t) => t.name),
      });
      return { tools: snapshotAtStart };
    }

    tryMutate(server);
    const live = [...tools.values()];
    recordEvent({
      type: 'tools/list.return',
      seq,
      stale: false,
      tools: live.map((t) => t.name),
    });
    return { tools: live };
  });

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const name = request.params.name;
    recordEvent({ type: 'tools/call', tool: name });
    tryMutate(server);
    if (!tools.has(name)) {
      return { content: [{ type: 'text', text: `unknown tool: ${name}` }], isError: true };
    }
    return { content: [{ type: 'text', text: `ok:${name}` }], isError: false };
  });

  const transport = new StdioServerTransport();
  await server.connect(transport);

  if (process.env.RELIABILITY_BENCH_WATCH_REGISTER === '1') {
    const timer = setInterval(() => tryMutate(server), 25);
    timer.unref();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
