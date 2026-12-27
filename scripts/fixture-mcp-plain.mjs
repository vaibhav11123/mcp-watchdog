#!/usr/bin/env node
/**
 * Dependency-free MCP fixture server for the packaged-CLI check (plain Node, no tsx, no SDK).
 *
 *   node scripts/fixture-mcp-plain.mjs [--pid-file <path>]   stdio, newline-delimited JSON-RPC
 *   import { startHttpFixture } from './fixture-mcp-plain.mjs'  Streamable HTTP on 127.0.0.1
 *
 * Implements initialize, ping, tools/list and notifications. The protocol version the client
 * asks for is echoed back, so SDK upgrades on the client side never break the fixture.
 */
import fs from 'node:fs';
import http from 'node:http';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const TOOLS = [
  {
    name: 'echo',
    description: 'Echo',
    inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
  },
];

/** JSON-RPC response for one request, or undefined for a notification. */
export function respond(msg) {
  if (!msg || typeof msg !== 'object' || msg.id === undefined || msg.id === null) return undefined;
  const { id, method } = msg;
  if (method === 'initialize') {
    const requested = msg.params?.protocolVersion;
    return {
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: typeof requested === 'string' ? requested : '2025-11-25',
        capabilities: { tools: {} },
        serverInfo: { name: 'fixture-mcp-plain', version: '0.1.0' },
      },
    };
  }
  if (method === 'ping') return { jsonrpc: '2.0', id, result: {} };
  if (method === 'tools/list') return { jsonrpc: '2.0', id, result: { tools: TOOLS } };
  return { jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } };
}

function runStdio() {
  const pidIdx = process.argv.indexOf('--pid-file');
  if (pidIdx > 0 && process.argv[pidIdx + 1]) {
    fs.writeFileSync(process.argv[pidIdx + 1], String(process.pid));
  }
  let buf = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    buf += chunk;
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      const out = respond(msg);
      if (out) process.stdout.write(`${JSON.stringify(out)}\n`);
    }
  });
  process.stdin.on('end', () => process.exit(0));
}

/**
 * Streamable HTTP fixture with sessions (mirrors scripts/fixture-mcp-server.ts).
 * Resolves to { url, close, requests } where requests counts POSTs received.
 */
export function startHttpFixture() {
  const sessions = new Set();
  const state = { requests: 0 };
  const sockets = new Set();
  const server = http.createServer((req, res) => {
    const send = (status, body, extra = {}) => {
      const data = JSON.stringify(body);
      res.writeHead(status, {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(data),
        ...extra,
      });
      res.end(data);
    };
    if (req.method === 'GET') {
      res.writeHead(405, { Allow: 'POST, DELETE' });
      res.end();
      return;
    }
    if (req.method === 'DELETE') {
      const sid = req.headers['mcp-session-id'];
      if (typeof sid === 'string') sessions.delete(sid);
      res.writeHead(204);
      res.end();
      return;
    }
    if (req.method !== 'POST') {
      res.writeHead(405);
      res.end();
      return;
    }
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      state.requests++;
      let msg;
      try {
        msg = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch {
        send(400, { error: 'bad json' });
        return;
      }
      if (typeof msg.method === 'string' && msg.method.startsWith('notifications/')) {
        res.writeHead(202);
        res.end();
        return;
      }
      if (msg.method === 'initialize') {
        const sid = randomBytes(16).toString('hex');
        sessions.add(sid);
        send(200, respond(msg), { 'Mcp-Session-Id': sid });
        return;
      }
      const sid = req.headers['mcp-session-id'];
      if (typeof sid !== 'string' || !sessions.has(sid)) {
        send(404, {
          jsonrpc: '2.0',
          error: { code: -32001, message: 'Session not found' },
          id: msg.id ?? null,
        });
        return;
      }
      send(200, respond(msg) ?? { jsonrpc: '2.0', id: null, result: {} });
    });
  });
  server.on('connection', (s) => {
    sockets.add(s);
    s.on('close', () => sockets.delete(s));
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        url: `http://127.0.0.1:${port}/mcp`,
        get requests() {
          return state.requests;
        },
        close: () =>
          new Promise((done) => {
            for (const s of sockets) s.destroy();
            server.close(() => done());
          }),
      });
    });
  });
}

function sameFile(a, b) {
  const norm = (p) => {
    let r;
    try {
      r = fs.realpathSync(p);
    } catch {
      r = p;
    }
    return process.platform === 'win32' ? r.toLowerCase() : r;
  };
  return norm(a) === norm(b);
}

if (process.argv[1] && sameFile(fileURLToPath(import.meta.url), process.argv[1])) {
  runStdio();
}
