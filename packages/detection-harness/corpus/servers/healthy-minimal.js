#!/usr/bin/env node
/** Healthy: one tool, no description, empty schema. Sparse is not broken. */
const { createRequire } = require('node:module');
const req = createRequire(__filename);
const { Server } = req('@modelcontextprotocol/sdk/server/index.js');
const { StdioServerTransport } = req('@modelcontextprotocol/sdk/server/stdio.js');
const { ListToolsRequestSchema } = req('@modelcontextprotocol/sdk/types.js');

const server = new Server({ name: 'corpus-healthy-minimal', version: '1.0.0' }, { capabilities: { tools: {} } });
server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [{ name: 'ping', inputSchema: { type: 'object' } }],
}));
server.connect(new StdioServerTransport()).catch((err) => {
  console.error(err);
  process.exit(1);
});
