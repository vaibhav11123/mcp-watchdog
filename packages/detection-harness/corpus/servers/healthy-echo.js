#!/usr/bin/env node
/** Healthy: initializes, answers ping, lists two tools. Ground truth: nothing wrong. */
const { createRequire } = require('node:module');
const req = createRequire(__filename);
const { Server } = req('@modelcontextprotocol/sdk/server/index.js');
const { StdioServerTransport } = req('@modelcontextprotocol/sdk/server/stdio.js');
const { ListToolsRequestSchema } = req('@modelcontextprotocol/sdk/types.js');

const server = new Server(
  { name: 'corpus-healthy-echo', version: '1.0.0' },
  { capabilities: { tools: { listChanged: false } } },
);

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    { name: 'alpha', description: 'first tool', inputSchema: { type: 'object', properties: {} } },
    { name: 'beta', description: 'second tool', inputSchema: { type: 'object', properties: {} } },
  ],
}));

server.connect(new StdioServerTransport()).catch((err) => {
  console.error(err);
  process.exit(1);
});
