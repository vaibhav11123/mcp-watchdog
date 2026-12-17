#!/usr/bin/env node
/**
 * Healthy: same tool set on every call, different order each time.
 * A fingerprint that ignores order must not report drift for this.
 */
const { createRequire } = require('node:module');
const req = createRequire(__filename);
const { Server } = req('@modelcontextprotocol/sdk/server/index.js');
const { StdioServerTransport } = req('@modelcontextprotocol/sdk/server/stdio.js');
const { ListToolsRequestSchema } = req('@modelcontextprotocol/sdk/types.js');

const base = ['alpha', 'beta', 'gamma'].map((name) => ({
  name,
  description: `${name} tool`,
  inputSchema: { type: 'object', properties: {} },
}));
let calls = 0;

const server = new Server(
  { name: 'corpus-healthy-reorder', version: '1.0.0' },
  { capabilities: { tools: {} } },
);

server.setRequestHandler(ListToolsRequestSchema, async () => {
  calls += 1;
  const tools = base.slice();
  for (let i = 0; i < calls % base.length; i += 1) {
    const first = tools.shift();
    if (first) tools.push(first);
  }
  return { tools };
});

server.connect(new StdioServerTransport()).catch((err) => {
  console.error(err);
  process.exit(1);
});
