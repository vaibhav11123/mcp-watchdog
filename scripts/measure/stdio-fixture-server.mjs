#!/usr/bin/env node
/**
 * Dependency-free stdio MCP fixture for scripts/measure/runtime.ts.
 * Newline-delimited JSON-RPC: initialize, ping, tools/list; notifications are ignored.
 *
 *   node scripts/measure/stdio-fixture-server.mjs --marker <token> [--mode ok|hang] [--max-life-ms N]
 *
 * --marker lets the harness find leftover fixture processes after the CLI exits.
 * --mode hang never answers and ignores stdin EOF, so only a signal stops it.
 * --max-life-ms bounds the lifetime even if nothing cleans it up (default 120000).
 */
const argv = process.argv.slice(2);
const arg = (name, fallback) => {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] !== undefined ? argv[i + 1] : fallback;
};
const mode = arg('--mode', 'ok');
const maxLifeMs = Number(arg('--max-life-ms', '120000'));

setTimeout(() => process.exit(0), maxLifeMs).unref();

const TOOLS = [
  {
    name: 'echo',
    description: 'Echo',
    inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
  },
];

function send(msg) {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

function handle(msg) {
  if (!msg || typeof msg !== 'object' || msg.id === undefined) return;
  switch (msg.method) {
    case 'initialize':
      send({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          protocolVersion: msg.params?.protocolVersion ?? '2025-06-18',
          capabilities: { tools: {} },
          serverInfo: { name: 'mwd-measure-fixture', version: '0.0.0' },
        },
      });
      return;
    case 'ping':
      send({ jsonrpc: '2.0', id: msg.id, result: {} });
      return;
    case 'tools/list':
      send({ jsonrpc: '2.0', id: msg.id, result: { tools: TOOLS } });
      return;
    default:
      send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Method not found' } });
  }
}

if (mode === 'hang') {
  process.stdin.resume();
  process.stdin.on('end', () => {});
  setInterval(() => {}, 1 << 30);
} else {
  let buf = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    buf += chunk;
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      try {
        handle(JSON.parse(line));
      } catch {
        // Malformed frames are ignored, like a lenient server.
      }
    }
  });
  process.stdin.on('end', () => process.exit(0));
}
