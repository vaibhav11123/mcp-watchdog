/**
 * Controllable MCP aggregator fixture for Codex #43642-class races.
 * Barriers hold tools/list responses so a backend can register mid-flight.
 */

import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { ListToolsRequestSchema, type Tool } from '@modelcontextprotocol/sdk/types.js';
import { BarrierSet } from '../schedule';
import { IndependentLedger } from '../oracle/ledger';
import type { ScheduleRecorder } from '../schedule';

export type CatalogRaceScenario = 'A' | 'B' | 'C' | 'D';

export interface AggregatorTool {
  name: string;
  description?: string;
}

export interface AsyncAggregatorHandle {
  server: Server;
  clientTransport: InMemoryTransport;
  serverTransport: InMemoryTransport;
  barriers: BarrierSet;
  ledger: IndependentLedger;
  registerTool: (tool: AggregatorTool) => Promise<void>;
  releaseListResponse: () => void;
  toolNames: () => string[];
  close: () => Promise<void>;
}

function toTool(t: AggregatorTool): Tool {
  return {
    name: t.name,
    description: t.description ?? t.name,
    inputSchema: { type: 'object', properties: {} },
  };
}

/**
 * Create linked in-memory MCP server with listChanged + holdable list responses.
 * Scenario B: response snapshot is captured at request start so mid-flight
 * registrations are excluded from that response (stale completion).
 */
export async function createAsyncAggregator(opts?: {
  initialTools?: AggregatorTool[];
  holdListUntilRelease?: boolean;
  ledger?: IndependentLedger;
}): Promise<AsyncAggregatorHandle> {
  const barriers = new BarrierSet();
  const ledger = opts?.ledger ?? new IndependentLedger();
  const tools = new Map<string, Tool>();
  for (const t of opts?.initialTools ?? [
    { name: 'alpha', description: 'tool A' },
    { name: 'beta', description: 'tool B' },
  ]) {
    tools.set(t.name, toTool(t));
  }
  ledger.setServerTools([...tools.keys()]);

  const server = new Server(
    { name: 'reliability-bench-async-aggregator', version: '0.1.0' },
    { capabilities: { tools: { listChanged: true } } },
  );

  const hold = opts?.holdListUntilRelease === true;

  server.setRequestHandler(ListToolsRequestSchema, async () => {
    const snapshotAtStart = [...tools.values()];
    ledger.recordProtocol('server.tools_list.begin', {
      count: snapshotAtStart.length,
      tools: snapshotAtStart.map((x) => x.name),
    });
    barriers.signal('list_started');
    if (hold) {
      await barriers.wait('list_hold');
    }
    // Scenario B: return catalog captured at start (excludes mid-flight tools).
    const snapshot = hold ? snapshotAtStart : [...tools.values()];
    ledger.recordProtocol('server.tools_list.respond', {
      tools: snapshot.map((x) => x.name),
      held: hold,
    });
    return { tools: snapshot };
  });

  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);

  return {
    server,
    clientTransport,
    serverTransport,
    barriers,
    ledger,
    toolNames: () => [...tools.keys()].sort(),
    registerTool: async (tool) => {
      tools.set(tool.name, toTool(tool));
      ledger.registerServerTool(tool.name);
      await server.sendToolListChanged();
      ledger.recordProtocol('server.tools_list_changed.sent', { name: tool.name });
      barriers.signal('tool_registered');
    },
    releaseListResponse: () => {
      barriers.signal('list_hold');
    },
    close: async () => {
      await server.close();
      await clientTransport.close();
      await serverTransport.close();
    },
  };
}

/** Drive Scenario B: wait for list start → register → notify → release stale response. */
export async function driveScenarioB(
  agg: AsyncAggregatorHandle,
  recorder: ScheduleRecorder,
  newTool: AggregatorTool = { name: 'gamma', description: 'late backend tool' },
): Promise<void> {
  recorder.wait('list_started');
  await agg.barriers.wait('list_started');
  recorder.note('discovery in flight — register backend');
  await agg.registerTool(newTool);
  recorder.signal('tool_registered');
  recorder.note('list_changed sent');
  recorder.signal('list_hold');
  recorder.note('release stale discovery response (catalog A)');
  agg.releaseListResponse();
}
