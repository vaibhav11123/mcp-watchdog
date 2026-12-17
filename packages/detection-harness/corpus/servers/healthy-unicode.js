#!/usr/bin/env node
/** Healthy: non-ASCII descriptions and titles. Encoding is not a fault. */
const { createRequire } = require('node:module');
const req = createRequire(__filename);
const { Server } = req('@modelcontextprotocol/sdk/server/index.js');
const { StdioServerTransport } = req('@modelcontextprotocol/sdk/server/stdio.js');
const { ListToolsRequestSchema } = req('@modelcontextprotocol/sdk/types.js');

const server = new Server(
  { name: 'corpus-healthy-unicode', version: '1.0.0' },
  { capabilities: { tools: {} } },
);
server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    { name: 'greet', description: 'Greets in हिन्दी, 日本語 and עברית', inputSchema: { type: 'object', properties: {} } },
    { name: 'emoji', description: 'returns 🐕 and ✅', inputSchema: { type: 'object', properties: {} } },
  ],
}));
server.connect(new StdioServerTransport()).catch((err) => {
  console.error(err);
  process.exit(1);
});
