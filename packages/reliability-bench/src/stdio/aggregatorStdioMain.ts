/**
 * Stdio entry for the async aggregator fixture (MCP-002 real-client path).
 * Does not share stdin with a second control channel — timing is env-driven so
 * StdioServerTransport owns stdin/stdout exclusively.
 *
 * Env:
 *   RELIABILITY_BENCH_HOLD_MS=500          — hold first tools/list this long
 *   RELIABILITY_BENCH_REGISTER_AFTER_MS=100 — register new tool this long after first list begins
 *   RELIABILITY_BENCH_REGISTER_TOOL=gamma
 */

import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type Tool,
} from '@modelcontextprotocol/sdk/types.js';

const tools = new Map<string, Tool>([
  [
    'alpha',
    { name: 'alpha', description: 'tool A', inputSchema: { type: 'object', properties: {} } },
  ],
  [
    'beta',
    { name: 'beta', description: 'tool B', inputSchema: { type: 'object', properties: {} } },
  ],
]);

const holdMs = Number(process.env.RELIABILITY_BENCH_HOLD_MS ?? '0');
const registerAfterMs = Number(process.env.RELIABILITY_BENCH_REGISTER_AFTER_MS ?? '-1');
const registerTool = process.env.RELIABILITY_BENCH_REGISTER_TOOL ?? 'gamma';
let holdNext = holdMs > 0;
let listStarted = false;

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function main(): Promise<void> {
  const server = new Server(
    { name: 'reliability-bench-stdio-aggregator', version: '0.1.0' },
    { capabilities: { tools: { listChanged: true } } },
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => {
    const start = [...tools.values()];
    if (!listStarted) {
      listStarted = true;
      if (registerAfterMs >= 0) {
        void (async () => {
          await sleep(registerAfterMs);
          tools.set(registerTool, {
            name: registerTool,
            description: registerTool,
            inputSchema: { type: 'object', properties: {} },
          });
          await server.sendToolListChanged();
        })();
      }
    }
    if (holdNext) {
      holdNext = false;
      await sleep(holdMs);
      return { tools: start };
    }
    return { tools: [...tools.values()] };
  });

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const name = request.params.name;
    if (!tools.has(name)) {
      return { content: [{ type: 'text', text: `unknown tool: ${name}` }], isError: true };
    }
    return { content: [{ type: 'text', text: `ok:${name}` }], isError: false };
  });

  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
