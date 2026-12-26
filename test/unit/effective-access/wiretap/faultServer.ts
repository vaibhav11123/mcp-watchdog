/**
 * Fault-injection MCP server for wire-tap proxy fault tests. Raw
 * newline-delimited JSON-RPC (no SDK) so tests control exact bytes, timing and
 * exits. Every behaviour is a `tools/call` name:
 *
 *   echo { text, fragment?, bytewise?, splitInChar? }
 *                                          reply with text; fragment splits the
 *                                          response in two writes, bytewise
 *                                          writes it one byte at a time,
 *                                          splitInChar cuts it inside the first
 *                                          multibyte character, 100 ms apart
 *   batch { n }                            n notifications plus the response in one write
 *   slow { ms, ignoreCancel? }             reply after ms unless cancelled
 *   ask_roots                              send roots/list, reply once answered
 *   server_cancel                          send roots/list, then cancel it
 *   burst { bytes }                        write ~bytes of notifications, then reply
 *                                          with whether stdout.write ever returned false
 *   stall { ms }                           stop reading stdin for ms, then reply;
 *                                          lines already read wait until the reply
 *   exit_now { code }                      exit immediately, no reply
 *   crash_partial { code }                 write half a response, exit with code
 *
 * A stdout write error (the host closed its end) exits with code 32.
 *
 * FAULT_SERVER_TRACE: optional file; every stdin chunk and stdout write is
 * appended as `in <base64>` / `out <base64>` for byte-identity checks.
 */

import fs from 'node:fs';

const trace = process.env.FAULT_SERVER_TRACE;
// One descriptor for the whole run: reopening the file per chunk can fail on Windows while
// another process (antivirus, indexer) holds it, and a throw here kills the server mid-session.
const traceFd = trace ? fs.openSync(trace, 'a') : null;
let nextServerId = 1;
let buffer = Buffer.alloc(0);
let sawBackpressure = false;
let stalled = false;
const cancelled = new Set<string>();
const awaitingRoots = new Map<string, (roots: unknown) => void>();

function traceChunk(tag: 'in' | 'out', data: Buffer | string): void {
  if (traceFd === null) return;
  const b = typeof data === 'string' ? Buffer.from(data, 'utf8') : data;
  const line = `${tag} ${b.toString('base64')}\n`;
  fs.writeSync(traceFd, line);
}

function writeRaw(data: string): void {
  traceChunk('out', data);
  if (!process.stdout.write(data)) sawBackpressure = true;
}

function send(msg: unknown): void {
  writeRaw(`${JSON.stringify(msg)}\n`);
}

function reply(id: unknown, text: string): void {
  send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text }] } });
}

function key(id: unknown): string {
  return `${typeof id}|${String(id)}`;
}

function requestRoots(onAnswer: (roots: unknown) => void): number {
  const id = nextServerId++;
  awaitingRoots.set(key(id), onAnswer);
  send({ jsonrpc: '2.0', id, method: 'roots/list' });
  return id;
}

function toolCall(id: unknown, name: unknown, args: Record<string, unknown>): void {
  switch (name) {
    case 'echo': {
      const response = `${JSON.stringify({
        jsonrpc: '2.0',
        id,
        result: { content: [{ type: 'text', text: String(args.text ?? '') }] },
      })}\n`;
      if (args.splitInChar) {
        const bytes = Buffer.from(response, 'utf8');
        const lead = bytes.findIndex((b) => b >= 0xc0);
        const cut = lead === -1 ? Math.floor(bytes.length / 2) : lead + 1;
        const first = bytes.subarray(0, cut);
        traceChunk('out', first);
        process.stdout.write(first);
        setTimeout(() => {
          const rest = bytes.subarray(cut);
          traceChunk('out', rest);
          process.stdout.write(rest);
        }, 100);
        return;
      }
      if (args.bytewise) {
        const bytes = Buffer.from(response, 'utf8');
        let i = 0;
        const step = (): void => {
          if (i >= bytes.length) return;
          const b = bytes.subarray(i, i + 1);
          traceChunk('out', b);
          process.stdout.write(b);
          i++;
          setImmediate(step);
        };
        step();
        return;
      }
      if (args.fragment) {
        const mid = Math.floor(response.length / 2);
        writeRaw(response.slice(0, mid));
        setTimeout(() => writeRaw(response.slice(mid)), 30);
        return;
      }
      writeRaw(response);
      return;
    }
    case 'batch': {
      const notes = Array.from({ length: Number(args.n ?? 3) }, (_, i) =>
        JSON.stringify({ jsonrpc: '2.0', method: 'notifications/message', params: { data: i } }),
      );
      const response = JSON.stringify({
        jsonrpc: '2.0',
        id,
        result: { content: [{ type: 'text', text: 'batched' }] },
      });
      writeRaw(`${[...notes, response].join('\n')}\n`);
      return;
    }
    case 'slow': {
      setTimeout(
        () => {
          if (cancelled.has(key(id)) && !args.ignoreCancel) return;
          reply(id, 'slow done');
        },
        Number(args.ms ?? 100),
      );
      return;
    }
    case 'ask_roots': {
      requestRoots((roots) => {
        const n = Array.isArray(roots) ? roots.length : -1;
        reply(id, `roots ${n}`);
      });
      return;
    }
    case 'server_cancel': {
      const rootsId = requestRoots(() => process.stderr.write('roots answered after cancel\n'));
      send({
        jsonrpc: '2.0',
        method: 'notifications/cancelled',
        params: { requestId: rootsId, reason: 'superseded' },
      });
      awaitingRoots.delete(key(rootsId));
      reply(id, `cancelled roots ${rootsId}`);
      return;
    }
    case 'burst': {
      const target = Number(args.bytes ?? 1024 * 1024);
      const filler = 'x'.repeat(1000);
      let written = 0;
      let seq = 0;
      while (written < target) {
        const line = `${JSON.stringify({
          jsonrpc: '2.0',
          method: 'notifications/message',
          params: { seq: seq++, data: filler },
        })}\n`;
        writeRaw(line);
        written += line.length;
      }
      reply(id, `burst ${written} backpressure=${sawBackpressure}`);
      return;
    }
    case 'stall': {
      stalled = true;
      process.stdin.pause();
      setTimeout(
        () => {
          stalled = false;
          process.stdin.resume();
          reply(id, 'resumed');
          handleBufferedLines();
        },
        Number(args.ms ?? 200),
      );
      return;
    }
    case 'exit_now':
      process.exit(Number(args.code ?? 0));
      return;
    case 'crash_partial': {
      writeRaw(`{"jsonrpc":"2.0","id":${JSON.stringify(id)},"result":{"content":[`);
      process.stderr.write('fatal: crashing mid-response');
      setTimeout(() => process.exit(Number(args.code ?? 3)), 20);
      return;
    }
    default:
      send({
        jsonrpc: '2.0',
        id,
        error: { code: -32602, message: `unknown tool ${String(name)}` },
      });
  }
}

function handle(msg: Record<string, unknown>): void {
  const { id, method } = msg;
  const params = (msg.params ?? {}) as Record<string, unknown>;
  if (method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: params.protocolVersion ?? '2025-06-18',
        serverInfo: { name: 'fault-server', version: '1.0.0' },
        capabilities: { tools: {} },
      },
    });
    return;
  }
  if (method === 'notifications/cancelled') {
    cancelled.add(key(params.requestId));
    process.stderr.write(`cancelled ${String(params.requestId)}\n`);
    return;
  }
  if (method === undefined && ('result' in msg || 'error' in msg)) {
    const waiter = awaitingRoots.get(key(id));
    if (waiter) {
      awaitingRoots.delete(key(id));
      waiter((msg.result as { roots?: unknown } | undefined)?.roots);
    }
    return;
  }
  if (method === 'tools/call') {
    toolCall(id, params.name, (params.arguments ?? {}) as Record<string, unknown>);
    return;
  }
  if (id !== undefined && method !== undefined) {
    send({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } });
  }
}

// The host closed its end of stdout: report it and exit with a code only this path uses.
process.stdout.on('error', (err: NodeJS.ErrnoException) => {
  process.stderr.write(`stdout ${err.code ?? 'error'}\n`);
  process.exit(32);
});

// Bytes are buffered and only complete lines are decoded: a chunk can end inside a UTF-8 character.
// A stall holds every later line, including lines that arrived in the same chunk as the stall.
function handleBufferedLines(): void {
  let nl = buffer.indexOf(0x0a);
  while (nl !== -1 && !stalled) {
    const line = buffer.subarray(0, nl).toString('utf8').replace(/\r$/, '');
    buffer = buffer.subarray(nl + 1);
    if (line.trim() !== '') {
      try {
        handle(JSON.parse(line) as Record<string, unknown>);
      } catch {
        process.stderr.write('fault server: unparseable line\n');
      }
    }
    nl = buffer.indexOf(0x0a);
  }
}

process.stdin.on('data', (chunk: Buffer) => {
  traceChunk('in', chunk);
  buffer = Buffer.concat([buffer, chunk]);
  handleBufferedLines();
});
process.stdin.on('end', () => {
  if (buffer.length > 0)
    process.stderr.write(`fault server: ${buffer.length} bytes without newline\n`);
  process.exit(Number(process.env.FAULT_EXIT_CODE ?? 0));
});
