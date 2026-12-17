#!/usr/bin/env node
/**
 * Faulty: initializes and answers ping, but tool discovery fails.
 * Ground truth: discovery.failed.
 */
const { createRequire } = require('node:module');
const req = createRequire(__filename);
const { Server } = req('@modelcontextprotocol/sdk/server/index.js');
const { StdioServerTransport } = req('@modelcontextprotocol/sdk/server/stdio.js');
const { ListToolsRequestSchema } = req('@modelcontextprotocol/sdk/types.js');

const server = new Server(
  { name: 'corpus-faulty-discovery', version: '1.0.0' },
  { capabilities: { tools: {} } },
);

server.setRequestHandler(ListToolsRequestSchema, async () => {
  throw new Error('tool discovery failed: catalog index unavailable');
});

server.connect(new StdioServerTransport()).catch((err) => {
  console.error(err);
  process.exit(1);
});
