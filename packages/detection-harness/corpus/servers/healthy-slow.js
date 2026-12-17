#!/usr/bin/env node
/** Healthy: answers late (700 ms) but well inside the probe timeout. */
const { createRequire } = require('node:module');
const req = createRequire(__filename);
const { Server } = req('@modelcontextprotocol/sdk/server/index.js');
const { StdioServerTransport } = req('@modelcontextprotocol/sdk/server/stdio.js');
const { ListToolsRequestSchema } = req('@modelcontextprotocol/sdk/types.js');

const server = new Server(
  { name: 'corpus-healthy-slow', version: '1.0.0' },
  { capabilities: { tools: {} } },
);

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [{ name: 'slow', description: 'slow tool', inputSchema: { type: 'object', properties: {} } }],
}));

setTimeout(() => {
  server.connect(new StdioServerTransport()).catch((err) => {
    console.error(err);
    process.exit(1);
  });
}, 700);
