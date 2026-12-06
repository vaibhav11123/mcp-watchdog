/**
 * Scenario B/C/D/E/F/G stdio aggregator with FS barriers (Magma Reach).
 *
 * Env:
 *   RELIABILITY_BENCH_BARRIER_DIR    — required; rendezvous directory
 *   RELIABILITY_BENCH_WATCH_REGISTER — optional ('1'): poll register/register_delta/remove_beta
 *                                      in background for Scenario C/D/E idle/async mutations
 *   RELIABILITY_BENCH_INITIAL_TOOLS  — optional comma-separated initial tool names (default: alpha,beta)
 *
 * Catalog truth lives in <barrierDir>/catalog.json and is shared by every
 * aggregator process a host spawns for the same barrier dir, so a host that
 * opens extra connections sees the same server truth (the independent oracle).
 * Mutation barriers are consumed atomically by exactly one process; other
 * processes notice the version bump and emit their own list_changed.
 *
 * The first tools/list across all processes snapshots at start, touches
 * list_started, and holds until list_hold_release (ACKed via
 * list_hold_released_ack, then held_list_returned once the stale response is
 * handed to the transport). While held, poll for register / register_delta /
 * remove_beta (ACK before notify to avoid deadlock). Later tools/list returns
 * live catalog, unless hold_list2 is present (Scenario D dual-refresh test).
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
import {
  FS_BARRIER,
  barrierExists,
  claimBarrier,
  claimOnce,
  clearBarrier,
  readSharedCatalog,
  touchBarrier,
  writeSharedCatalog,
  type SharedCatalog,
} from './fsBarrier';

const barrierDir = process.env.RELIABILITY_BENCH_BARRIER_DIR;
if (!barrierDir) {
  console.error('RELIABILITY_BENCH_BARRIER_DIR is required');
  process.exit(2);
}
const dir: string = barrierDir;

const t0 = Date.now();

function debug(msg: string): void {
  try {
    fs.appendFileSync(
      path.join(dir, 'debug.log'),
      `${new Date().toISOString()} pid=${process.pid} ${msg}\n`,
      'utf8',
    );
  } catch {
    /* ignore */
  }
}

function recordEvent(event: Record<string, unknown>): void {
  try {
    fs.appendFileSync(
      path.join(dir, 'events.jsonl'),
      `${JSON.stringify({ atMs: Date.now() - t0, atEpochMs: Date.now(), pid: process.pid, ...event })}\n`,
      'utf8',
    );
  } catch {
    /* ignore */
  }
}

debug(`aggregator start dir=${dir}`);
recordEvent({ type: 'process.start' });

const initialToolNames = (process.env.RELIABILITY_BENCH_INITIAL_TOOLS ?? 'alpha,beta')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

const DESCRIPTIONS: Record<string, string> = {
  gamma: 'tool gamma (barrier-registered)',
  delta: 'tool delta (scenario-D barrier-registered)',
};

function toolDef(name: string): Tool {
  return {
    name,
    description: DESCRIPTIONS[name] ?? `tool ${name}`,
    inputSchema: { type: 'object', properties: {} },
  };
}

function loadOrInitShared(): SharedCatalog {
  const existing = readSharedCatalog(dir);
  if (existing) return existing;
  const initial: SharedCatalog = { version: 0, tools: initialToolNames };
  if (claimOnce(dir, 'catalog_init')) {
    writeSharedCatalog(dir, initial);
    return initial;
  }
  // Another process is initializing; its write lands within a rename.
  for (let i = 0; i < 100; i++) {
    const c = readSharedCatalog(dir);
    if (c) return c;
  }
  return initial;
}

let lastSeenVersion = loadOrInitShared().version;

function liveNames(): string[] {
  return (readSharedCatalog(dir) ?? { version: 0, tools: initialToolNames }).tools;
}

function mutateShared(
  server: Server,
  claim: string,
  ack: string,
  apply: (names: string[]) => string[] | null,
  label: Record<string, unknown>,
): void {
  if (!barrierExists(dir, claim) || !claimBarrier(dir, claim)) return;
  const current = readSharedCatalog(dir) ?? { version: 0, tools: initialToolNames };
  const next = apply(current.tools);
  if (next) {
    const updated = { version: current.version + 1, tools: next };
    writeSharedCatalog(dir, updated);
    lastSeenVersion = updated.version;
    debug(`${String(label.type)} ${String(label.tool)} v${updated.version}`);
    recordEvent({ ...label, version: updated.version, tools: next });
  }
  // ACK before notify — client may be blocked on held tools/list.
  touchBarrier(dir, ack);
  if (next) {
    void server.sendToolListChanged().catch((err) => {
      console.error('sendToolListChanged failed', err);
    });
    recordEvent({ type: 'server.notify', reason: 'local_mutation', version: lastSeenVersion });
  }
}

function tryMutate(server: Server): void {
  mutateShared(
    server,
    FS_BARRIER.register,
    FS_BARRIER.registeredAck,
    (names) => (names.includes('gamma') ? null : [...names, 'gamma']),
    { type: 'server.register', tool: 'gamma' },
  );
  mutateShared(
    server,
    FS_BARRIER.registerDelta,
    FS_BARRIER.deltaRegisteredAck,
    (names) => (names.includes('delta') ? null : [...names, 'delta']),
    { type: 'server.register', tool: 'delta' },
  );
  mutateShared(
    server,
    FS_BARRIER.removeBeta,
    FS_BARRIER.removedBetaAck,
    (names) => (names.includes('beta') ? names.filter((n) => n !== 'beta') : null),
    { type: 'server.remove', tool: 'beta' },
  );
}

function syncSharedVersion(server: Server): void {
  const c = readSharedCatalog(dir);
  if (!c || c.version <= lastSeenVersion) return;
  lastSeenVersion = c.version;
  void server.sendToolListChanged().catch(() => undefined);
  recordEvent({ type: 'server.notify', reason: 'shared_version', version: c.version });
}

async function waitHold(
  server: Server,
  seq: number,
  releaseBarrierName: string,
  releasedAckName: string,
  timeoutMs: number,
): Promise<'released' | 'timeout'> {
  const start = Date.now();
  debug(`tools/list#${seq} hold begin (${releaseBarrierName})`);
  while (Date.now() - start < timeoutMs) {
    tryMutate(server);
    if (barrierExists(dir, releaseBarrierName)) {
      debug(`tools/list#${seq} hold released (${releaseBarrierName})`);
      recordEvent({ type: 'tools/list.release', seq, reason: 'barrier' });
      touchBarrier(dir, releasedAckName);
      return 'released';
    }
    await new Promise((r) => setTimeout(r, 20));
  }
  debug(`tools/list#${seq} hold timeout (${releaseBarrierName})`);
  recordEvent({ type: 'tools/list.release', seq, reason: 'timeout' });
  touchBarrier(dir, FS_BARRIER.holdTimedOut);
  console.error(`${releaseBarrierName} timed out; returning held snapshot`);
  return 'timeout';
}

let listSeq = 0;

async function main(): Promise<void> {
  const server = new Server(
    { name: 'reliability-bench-barrier-agg', version: '0.1.0' },
    { capabilities: { tools: { listChanged: true } } },
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => {
    listSeq += 1;
    const seq = listSeq;
    const snapshotAtStart = liveNames();
    const hold =
      seq === 1 &&
      !barrierExists(dir, FS_BARRIER.releaseHold) &&
      claimOnce(dir, FS_BARRIER.holdClaim);
    if (seq === 1) touchBarrier(dir, FS_BARRIER.listStarted);
    recordEvent({ type: 'tools/list.start', seq, held: hold, tools: snapshotAtStart });
    debug(`tools/list#${seq} held=${hold} tools=${snapshotAtStart.join(',')}`);

    if (hold) {
      // Codex MCP startup times out tools/list ~30s — finish Reach well under that.
      const outcome = await waitHold(
        server,
        seq,
        FS_BARRIER.releaseHold,
        FS_BARRIER.releasedAck,
        25_000,
      );
      debug(`tools/list#${seq} returning held snapshot (${outcome})`);
      recordEvent({
        type: 'tools/list.return',
        seq,
        stale: true,
        releasedBy: outcome,
        tools: snapshotAtStart,
      });
      touchBarrier(dir, FS_BARRIER.heldListReturned);
      return { tools: snapshotAtStart.map(toolDef) };
    }

    if (seq === 2 && barrierExists(dir, FS_BARRIER.holdList2)) {
      clearBarrier(dir, FS_BARRIER.holdList2);
      touchBarrier(dir, FS_BARRIER.list2Started);
      const outcome = await waitHold(
        server,
        seq,
        FS_BARRIER.releaseHold2,
        FS_BARRIER.released2Ack,
        15_000,
      );
      debug(`tools/list#${seq} returning held list2 snapshot (${outcome})`);
      recordEvent({
        type: 'tools/list.return',
        seq,
        stale: true,
        releasedBy: outcome,
        tools: snapshotAtStart,
      });
      touchBarrier(dir, FS_BARRIER.heldList2Returned);
      return { tools: snapshotAtStart.map(toolDef) };
    }

    tryMutate(server);
    const live = liveNames();
    recordEvent({ type: 'tools/list.return', seq, stale: false, tools: live });
    return { tools: live.map(toolDef) };
  });

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const name = request.params.name;
    recordEvent({ type: 'tools/call', tool: name });
    tryMutate(server);
    if (!liveNames().includes(name)) {
      return { content: [{ type: 'text', text: `unknown tool: ${name}` }], isError: true };
    }
    return { content: [{ type: 'text', text: `ok:${name}` }], isError: false };
  });

  const transport = new StdioServerTransport();
  let initReqId: string | number | null = null;
  let requestedProtocolVersion: string | null = null;
  let clientInfo: unknown = undefined;
  const origStart = transport.start.bind(transport);
  transport.start = async () => {
    const innerOnMessage = transport.onmessage;
    transport.onmessage = (msg) => {
      const m = msg as { id?: string | number; method?: string; params?: Record<string, unknown> };
      if (m.method === 'initialize') {
        initReqId = m.id ?? null;
        requestedProtocolVersion =
          typeof m.params?.protocolVersion === 'string' ? m.params.protocolVersion : null;
        clientInfo = m.params?.clientInfo;
      }
      innerOnMessage?.(msg);
    };
    const innerSend = transport.send.bind(transport);
    transport.send = async (msg) => {
      const m = msg as { id?: string | number; result?: Record<string, unknown> };
      if (initReqId !== null && m.id === initReqId && m.result) {
        const negotiated =
          typeof m.result.protocolVersion === 'string' ? m.result.protocolVersion : null;
        recordEvent({
          type: 'mcp.initialize',
          requestedProtocolVersion,
          negotiatedProtocolVersion: negotiated,
          clientInfo,
        });
        debug(`mcp.initialize requested=${requestedProtocolVersion} negotiated=${negotiated}`);
        initReqId = null;
      }
      return innerSend(msg);
    };
    return origStart();
  };
  await server.connect(transport);

  const watchRegister = process.env.RELIABILITY_BENCH_WATCH_REGISTER === '1';
  const timer = setInterval(() => {
    if (watchRegister) tryMutate(server);
    syncSharedVersion(server);
  }, 25);
  timer.unref();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
