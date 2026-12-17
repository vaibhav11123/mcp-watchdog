#!/usr/bin/env node
/** Healthy: 120 tools, which is large but not a fault. */
const { createRequire } = require('node:module');
const req = createRequire(__filename);
const { Server } = req('@modelcontextprotocol/sdk/server/index.js');
const { StdioServerTransport } = req('@modelcontextprotocol/sdk/server/stdio.js');
const { ListToolsRequestSchema } = req('@modelcontextprotocol/sdk/types.js');

const tools = Array.from({ length: 120 }, (_, i) => ({
  name: `tool_${String(i).padStart(3, '0')}`,
  description: `generated tool ${i}`,
  inputSchema: { type: 'object', properties: {} },
}));

const server = new Server(
  { name: 'corpus-healthy-large', version: '1.0.0' },
  { capabilities: { tools: {} } },
);

server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools }));

server.connect(new StdioServerTransport()).catch((err) => {
  console.error(err);
  process.exit(1);
});
