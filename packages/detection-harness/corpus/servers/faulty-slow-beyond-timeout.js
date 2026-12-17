#!/usr/bin/env node
/** Faulty: answers only after 8 s, past any sane probe timeout. Ground truth: transport.timeout. */
const { createRequire } = require('node:module');
const req = createRequire(__filename);
const { Server } = req('@modelcontextprotocol/sdk/server/index.js');
const { StdioServerTransport } = req('@modelcontextprotocol/sdk/server/stdio.js');

const server = new Server({ name: 'corpus-faulty-slow', version: '1.0.0' }, { capabilities: { tools: {} } });
setTimeout(() => {
  server.connect(new StdioServerTransport()).catch(() => process.exit(1));
}, 8000);
