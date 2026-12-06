/**
 * Controllable MCP aggregator fixture for Codex #43642-class races.
 * Barriers hold tools/list responses so a backend can register mid-flight.
 * A separate probe client shares server truth via a second transport (no hold)
 * so reconciliation policies discover catalogs through real MCP requests.
 */

import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type Tool,
} from '@modelcontextprotocol/sdk/types.js';
import { BarrierSet } from '../schedule';
import { IndependentLedger } from '../oracle/ledger';
import type { ScheduleRecorder } from '../schedule';

export type CatalogRaceScenario = 'A' | 'B' | 'C' | 'D';

export interface AggregatorTool {
  name: string;
  description?: string;
}

export interface PolicyProbe {
  listTools: () => Promise<string[]>;
  close: () => Promise<void>;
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
  /** Second MCP client to the same tool registry — unheld lists for fair policy runs. */
  openProbe: () => Promise<PolicyProbe>;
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

  // Hold only the first tools/list (in-flight discovery). Concurrent refresh
  // lists see the live catalog immediately — matches Scenario B (stale completion
  // of the original request, not every subsequent discovery).
  let holdNextList = opts?.holdListUntilRelease === true;
  const probes: Array<{
    client: Client;
    server: Server;
    ct: InMemoryTransport;
    st: InMemoryTransport;
  }> = [];

  const server = new Server(
    { name: 'reliability-bench-async-aggregator', version: '0.1.0' },
    { capabilities: { tools: { listChanged: true } } },
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => {
    const snapshotAtStart = [...tools.values()];
    ledger.recordProtocol('server.tools_list.begin', {
      count: snapshotAtStart.length,
      tools: snapshotAtStart.map((x) => x.name),
    });
    barriers.signal('list_started');
    if (holdNextList) {
      holdNextList = false;
      await barriers.wait('list_hold');
      ledger.recordProtocol('server.tools_list.respond', {
        tools: snapshotAtStart.map((x) => x.name),
        held: true,
      });
      return { tools: snapshotAtStart };
    }
    const live = [...tools.values()];
    ledger.recordProtocol('server.tools_list.respond', {
      tools: live.map((x) => x.name),
      held: false,
    });
    return { tools: live };
  });

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const name = request.params.name;
    const present = tools.has(name);
    ledger.recordProtocol('server.tools_call', { name, present });
    if (!present) {
      return {
        content: [{ type: 'text', text: `unknown tool: ${name}` }],
        isError: true,
      };
    }
    return {
      content: [{ type: 'text', text: `ok:${name}` }],
      isError: false,
    };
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
    openProbe: async () => {
      const probeServer = new Server(
        { name: 'reliability-bench-policy-probe-server', version: '0.1.0' },
        { capabilities: { tools: { listChanged: true } } },
      );
      probeServer.setRequestHandler(ListToolsRequestSchema, async () => {
        const snapshot = [...tools.values()];
        ledger.recordProtocol('probe.tools_list.respond', {
          tools: snapshot.map((x) => x.name),
        });
        return { tools: snapshot };
      });
      const [ct, st] = InMemoryTransport.createLinkedPair();
      await probeServer.connect(st);
      const client = new Client(
        { name: 'reliability-bench-policy-probe', version: '0.1.0' },
        { capabilities: {} },
      );
      await client.connect(ct);
      probes.push({ client, server: probeServer, ct, st });
      return {
        listTools: async () => {
          const res = await client.listTools();
          return (res.tools ?? []).map((t) => t.name).sort();
        },
        close: async () => {
          await client.close();
          await probeServer.close();
          await ct.close();
          await st.close();
        },
      };
    },
    close: async () => {
      for (const p of probes) {
        try {
          await p.client.close();
          await p.server.close();
          await p.ct.close();
          await p.st.close();
        } catch {
          /* ignore */
        }
      }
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
