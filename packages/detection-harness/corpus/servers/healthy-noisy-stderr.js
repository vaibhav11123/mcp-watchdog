#!/usr/bin/env node
/**
 * Healthy: chats on stderr while serving normally. stderr noise is not a fault,
 * so this entry must not be flagged.
 */
const { createRequire } = require('node:module');
const req = createRequire(__filename);
const { Server } = req('@modelcontextprotocol/sdk/server/index.js');
const { StdioServerTransport } = req('@modelcontextprotocol/sdk/server/stdio.js');
const { ListToolsRequestSchema } = req('@modelcontextprotocol/sdk/types.js');

process.stderr.write('corpus-noisy: warming caches\n');
const timer = setInterval(() => process.stderr.write('corpus-noisy: still fine\n'), 200);
timer.unref();

const server = new Server(
  { name: 'corpus-healthy-noisy', version: '1.0.0' },
  { capabilities: { tools: {} } },
);

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [{ name: 'noisy', description: 'noisy tool', inputSchema: { type: 'object', properties: {} } }],
}));

server.connect(new StdioServerTransport()).catch((err) => {
  console.error(err);
  process.exit(1);
});
