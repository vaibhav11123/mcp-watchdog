/**
 * Fake MCP filesystem server for wire-tap tests. Speaks raw newline-delimited
 * JSON-RPC (no SDK) so tests control exact bytes, fragmentation and exits.
 * Mirrors the stderr lines of @modelcontextprotocol/server-filesystem for
 * roots updates and revocation.
 *
 * argv: initial allowed directories.
 * FAKE_SERVER_TRACE: optional file; every stdin chunk and stdout write is
 * appended as `in <base64>` / `out <base64>` for byte-identity checks.
 */

import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const trace = process.env.FAKE_SERVER_TRACE;
let allowed: string[] = process.argv.slice(2);
let rootsInForce = false;
let nextServerId = 1;
let clientSupportsRoots = false;
let buffer = Buffer.alloc(0);

function traceChunk(tag: 'in' | 'out', data: Buffer | string): void {
  if (!trace) return;
  const b = typeof data === 'string' ? Buffer.from(data, 'utf8') : data;
  fs.appendFileSync(trace, `${tag} ${b.toString('base64')}\n`);
}

function writeRaw(data: string): void {
  traceChunk('out', data);
  process.stdout.write(data);
}

function send(msg: unknown): void {
  writeRaw(`${JSON.stringify(msg)}\n`);
}

function requestRoots(): void {
  send({ jsonrpc: '2.0', id: nextServerId++, method: 'roots/list' });
}

function rootPath(uri: string): string {
  return uri.startsWith('file:') ? fileURLToPath(uri) : uri;
}

function text(id: unknown, value: string, isError = false): void {
  send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: value }], isError } });
}

function handle(msg: Record<string, unknown>): void {
  const { id, method } = msg;
  const params = (msg.params ?? {}) as Record<string, unknown>;
  if (method === 'initialize') {
    const caps = (params.capabilities ?? {}) as Record<string, unknown>;
    clientSupportsRoots = Boolean(caps.roots);
    send({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: params.protocolVersion ?? '2025-06-18',
        serverInfo: { name: 'fake-filesystem', version: '1.0.0' },
        capabilities: { tools: {} },
      },
    });
    return;
  }
  if (method === 'notifications/initialized') {
    process.stderr.write('Secure MCP Filesystem Server running on stdio\n');
    if (clientSupportsRoots) requestRoots();
    return;
  }
  if (method === 'notifications/roots/list_changed') {
    requestRoots();
    return;
  }
  if (method === undefined && 'result' in msg) {
    const roots = ((msg.result as { roots?: Array<{ uri: string }> }).roots ?? []).map((r) =>
      rootPath(r.uri),
    );
    if (roots.length > 0) {
      allowed = roots;
      rootsInForce = true;
      process.stderr.write(
        `Updated allowed directories from MCP roots: ${roots.length} valid directories\n`,
      );
    } else if (rootsInForce) {
      allowed = [];
      process.stderr.write(
        'No valid root directories provided by client; access revoked until it exposes a root again\n',
      );
    }
    return;
  }
  if (method === 'tools/list') {
    send({
      jsonrpc: '2.0',
      id,
      result: {
        tools: ['list_allowed_directories', 'echo', 'leak', 'crash'].map((name) => ({
          name,
          inputSchema: { type: 'object' },
        })),
      },
    });
    return;
  }
  if (method === 'tools/call') {
    const name = params.name;
    const args = (params.arguments ?? {}) as Record<string, unknown>;
    if (name === 'list_allowed_directories') {
      text(id, `Allowed directories:\n${allowed.join('\n')}`);
      return;
    }
    if (name === 'echo') {
      const response = JSON.stringify({
        jsonrpc: '2.0',
        id,
        result: { content: [{ type: 'text', text: String(args.text ?? '') }] },
      });
      if (args.fragment) {
        const mid = Math.floor(response.length / 2);
        writeRaw(response.slice(0, mid));
        setTimeout(() => writeRaw(`${response.slice(mid)}\n`), 30);
        return;
      }
      if (args.burst) {
        const notes = Array.from({ length: Number(args.burst) }, (_, i) =>
          JSON.stringify({
            jsonrpc: '2.0',
            method: 'notifications/message',
            params: { level: 'info', data: `burst ${i}` },
          }),
        );
        writeRaw(`${[...notes, response].join('\n')}\n`);
        return;
      }
      writeRaw(`${response}\n`);
      return;
    }
    if (name === 'leak') {
      const secret = process.env.FAKE_SECRET_TOKEN ?? '';
      process.stderr.write(`debug: FAKE_SECRET_TOKEN is ${secret}\n`);
      text(id, `token ${secret}`);
      return;
    }
    if (name === 'crash') {
      writeRaw(`{"jsonrpc":"2.0","id":${JSON.stringify(id)},"result":{"content":[`);
      process.stderr.write('fatal: crashing on purpose');
      setTimeout(() => process.exit(3), 20);
      return;
    }
    text(id, `unknown tool ${String(name)}`, true);
    return;
  }
  if (id !== undefined && method !== undefined) {
    send({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } });
  }
}

// Bytes are buffered and only complete lines are decoded: a chunk can end inside a UTF-8 character.
process.stdin.on('data', (chunk: Buffer) => {
  traceChunk('in', chunk);
  buffer = Buffer.concat([buffer, chunk]);
  let nl = buffer.indexOf(0x0a);
  while (nl !== -1) {
    const line = buffer.subarray(0, nl).toString('utf8').replace(/\r$/, '');
    buffer = buffer.subarray(nl + 1);
    if (line.trim() !== '') {
      try {
        handle(JSON.parse(line) as Record<string, unknown>);
      } catch {
        process.stderr.write('fake server: unparseable line\n');
      }
    }
    nl = buffer.indexOf(0x0a);
  }
});
process.stdin.on('end', () => process.exit(Number(process.env.FAKE_EXIT_CODE ?? 0)));
