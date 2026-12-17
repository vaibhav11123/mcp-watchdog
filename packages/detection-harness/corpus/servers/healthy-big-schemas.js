#!/usr/bin/env node
/** Healthy: 30 tools with large input schemas. Size is not a fault. */
const { createRequire } = require('node:module');
const req = createRequire(__filename);
const { Server } = req('@modelcontextprotocol/sdk/server/index.js');
const { StdioServerTransport } = req('@modelcontextprotocol/sdk/server/stdio.js');
const { ListToolsRequestSchema } = req('@modelcontextprotocol/sdk/types.js');

const tools = Array.from({ length: 30 }, (_, i) => ({
  name: `bulk_${i}`,
  description: `bulk tool ${i} with a wide schema`,
  inputSchema: {
    type: 'object',
    properties: Object.fromEntries(
      Array.from({ length: 25 }, (_, j) => [`field_${j}`, { type: 'string', description: `field ${j}` }]),
    ),
    required: ['field_0'],
  },
}));
const server = new Server({ name: 'corpus-healthy-big-schemas', version: '1.0.0' }, { capabilities: { tools: {} } });
server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools }));
server.connect(new StdioServerTransport()).catch((err) => {
  console.error(err);
  process.exit(1);
});
