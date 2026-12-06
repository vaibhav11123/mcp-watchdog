/**
 * Controllable MCP aggregator for Codex observability experiments.
 * Starts with alpha/beta only. Tool `bench_register_gamma` adds gamma and
 * emits tools/list_changed — no timers, no race.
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
  [
    'bench_register_gamma',
    {
      name: 'bench_register_gamma',
      description: 'Register gamma and emit tools/list_changed',
      inputSchema: { type: 'object', properties: {} },
    },
  ],
]);

async function main(): Promise<void> {
  const server = new Server(
    { name: 'reliability-bench-controllable-agg', version: '0.1.0' },
    { capabilities: { tools: { listChanged: true } } },
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [...tools.values()],
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const name = request.params.name;
    if (name === 'bench_register_gamma') {
      tools.set('gamma', {
        name: 'gamma',
        description: 'tool gamma (registered at runtime)',
        inputSchema: { type: 'object', properties: {} },
      });
      await server.sendToolListChanged();
      return {
        content: [{ type: 'text', text: 'registered:gamma;list_changed:sent' }],
        isError: false,
      };
    }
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
