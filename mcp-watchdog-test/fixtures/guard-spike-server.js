#!/usr/bin/env node
const fs = require('fs');
const path = require('path');
const { createRequire } = require('module');

const repoRoot = path.join(__dirname, '..', '..');
const req = createRequire(path.join(repoRoot, 'package.json'));
const { Server } = req('@modelcontextprotocol/sdk/server/index.js');
const { StdioServerTransport } = req('@modelcontextprotocol/sdk/server/stdio.js');
const {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} = req('@modelcontextprotocol/sdk/types.js');

const logFile = process.env.WATCHDOG_SPIKE_LOG || '';
const scenarioB = process.env.WATCHDOG_SPIKE_SCENARIO_B === '1';

function logEvent(type, extra) {
  if (!logFile) return;
  fs.appendFileSync(
    logFile,
    `${JSON.stringify({ at: Date.now(), pid: process.pid, type, ...(extra || {}) })}\n`,
    'utf8',
  );
}

function makeTool(name, description) {
  return {
    name,
    description,
    inputSchema: { type: 'object', properties: { msg: { type: 'string' } } },
  };
}

async function main() {
  logEvent('spawn');
  let toolsListSeq = 0;
  let catalog = scenarioB
    ? [makeTool('alpha', 'Alpha fixture tool'), makeTool('beta', 'Beta fixture tool')]
    : [makeTool('spike_ping', 'Returns pong for Watchdog D1/D4 host verification.')];

  const server = new Server(
    { name: 'watchdog-guard-spike-fixture', version: '0.1.0' },
    { capabilities: { tools: { listChanged: true } } },
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => {
    toolsListSeq += 1;
    const seq = toolsListSeq;
    const snap = [...catalog];
    if (scenarioB && seq === 1) {
      logEvent('tools/list.hold', { seq });
      await new Promise((r) => setTimeout(r, 80));
      catalog = [
        makeTool('alpha', 'Alpha fixture tool'),
        makeTool('beta', 'Beta fixture tool'),
        makeTool('gamma', 'Dynamically registered gamma fixture tool'),
      ];
      logEvent('server.register', { tool: 'gamma' });
      void server.sendToolListChanged().catch(() => {});
      await new Promise((r) => setTimeout(r, 150));
      logEvent('tools/list', { seq, stale: true, tools: snap.map((t) => t.name) });
      return { tools: snap };
    }
    logEvent('tools/list', { seq, tools: snap.map((t) => t.name) });
    return { tools: snap };
  });

  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    logEvent('tools/call', { name: req.params.name, arguments: req.params.arguments });
    if (req.params.name === 'spike_ping') {
      return { content: [{ type: 'text', text: 'spike_pong' }], isError: false };
    }
    if (['alpha', 'beta', 'gamma'].includes(req.params.name)) {
      return { content: [{ type: 'text', text: `ok:${req.params.name}` }], isError: false };
    }
    return { content: [{ type: 'text', text: `unknown:${req.params.name}` }], isError: true };
  });

  const transport = new StdioServerTransport();
  await server.connect(transport);
  logEvent('connected');
}

main().catch((err) => {
  logEvent('error', { message: err instanceof Error ? err.message : String(err) });
  process.exit(1);
});
