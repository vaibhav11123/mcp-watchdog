/**
 * The synthetic MCP servers the demo runs. The source ships inside dist/cli.js (so in
 * both the VSIX and the npm tarball) and is written into the demo's temporary directory
 * at run time; it needs nothing but Node.
 *
 *   node synthetic-mcp-server.cjs <role> <sandbox dir>
 *
 * Roles: `notes` (healthy) and `weather` (exits at start when WEATHER_API_KEY is blank,
 * the way many real servers do). Newline-delimited JSON-RPC on stdio: initialize, ping,
 * tools/list, tools/call. It writes one pid file into <sandbox>/pids and exits when its
 * stdin closes, when the process that started it is gone, when the sandbox is gone, or
 * after five minutes, so it can never outlive the demo.
 */
export const SYNTHETIC_SERVER_FILE = 'synthetic-mcp-server.cjs';

export const SYNTHETIC_API_KEY_NAME = 'WEATHER_API_KEY';

export const SYNTHETIC_SERVER_SOURCE = `'use strict';
// MCP Watchdog demo: synthetic MCP server. No network; touches only its own pid file.
const fs = require('fs');
const path = require('path');
const role = process.argv[2];
const sandbox = process.argv[3] || '';
try {
  fs.writeFileSync(path.join(sandbox, 'pids', role + '-' + process.pid + '.pid'), String(process.pid));
} catch (e) {
  process.exit(0);
}
const parent = process.ppid;
setInterval(() => {
  try {
    process.kill(parent, 0);
  } catch (e) {
    if (e.code !== 'EPERM') process.exit(0);
  }
  if (!fs.existsSync(sandbox)) process.exit(0);
}, 500).unref();
setTimeout(() => process.exit(0), 300000).unref();

if (role === 'weather' && !String(process.env.${SYNTHETIC_API_KEY_NAME} || '').trim()) {
  process.stderr.write('weather: missing API key: ${SYNTHETIC_API_KEY_NAME} is empty. Set it to your weather API key.\\n', () => process.exit(1));
  return;
}

const TOOLS = {
  notes: [
    { name: 'search_notes', description: 'Search demo notes', inputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] } },
    { name: 'add_note', description: 'Add a demo note', inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] } },
  ],
  weather: [
    { name: 'get_forecast', description: 'Synthetic forecast for a city', inputSchema: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] } },
  ],
}[role] || [];

function respond(msg) {
  if (!msg || typeof msg !== 'object' || msg.id === undefined || msg.id === null) return undefined;
  const id = msg.id;
  if (msg.method === 'initialize') {
    const asked = msg.params && msg.params.protocolVersion;
    return { jsonrpc: '2.0', id, result: {
      protocolVersion: typeof asked === 'string' ? asked : '2025-06-18',
      capabilities: { tools: {} },
      serverInfo: { name: 'mcp-watchdog-demo-' + role, version: '1.0.0' },
    } };
  }
  if (msg.method === 'ping') return { jsonrpc: '2.0', id, result: {} };
  if (msg.method === 'tools/list') return { jsonrpc: '2.0', id, result: { tools: TOOLS } };
  if (msg.method === 'tools/call') {
    return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: 'Synthetic demo result from ' + role + '.' }] } };
  }
  return { jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } };
}

let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buf += chunk;
  let nl;
  while ((nl = buf.indexOf('\\n')) >= 0) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch (e) {
      continue;
    }
    const out = respond(msg);
    if (out) process.stdout.write(JSON.stringify(out) + '\\n');
  }
});
process.stdin.on('end', () => process.exit(0));
process.stdin.on('error', () => process.exit(0));
`;
