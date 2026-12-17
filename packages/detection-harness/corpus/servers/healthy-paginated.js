#!/usr/bin/env node
/**
 * Healthy: paginates its catalog with nextCursor. A client that reads one page
 * sees a smaller catalog, which is not a failure.
 */
const { createRequire } = require('node:module');
const req = createRequire(__filename);
const { Server } = req('@modelcontextprotocol/sdk/server/index.js');
const { StdioServerTransport } = req('@modelcontextprotocol/sdk/server/stdio.js');
const { ListToolsRequestSchema } = req('@modelcontextprotocol/sdk/types.js');

const pages = [
  { tools: [{ name: 'page_one_tool', description: 'first page', inputSchema: { type: 'object', properties: {} } }], nextCursor: 'p2' },
  { tools: [{ name: 'page_two_tool', description: 'second page', inputSchema: { type: 'object', properties: {} } }] },
];
const server = new Server({ name: 'corpus-healthy-paginated', version: '1.0.0' }, { capabilities: { tools: {} } });
server.setRequestHandler(ListToolsRequestSchema, async (request) => {
  const cursor = request.params && request.params.cursor;
  return cursor === 'p2' ? pages[1] : pages[0];
});
server.connect(new StdioServerTransport()).catch((err) => {
  console.error(err);
  process.exit(1);
});
