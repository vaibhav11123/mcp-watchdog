/**
 * ea-x0 probe MCP server (stdio, newline-delimited JSON-RPC, no SDK).
 *
 *   node tsx/dist/cli.mjs probeServerMain.ts --tag <config-tag> --log-dir <dir>
 *
 * A host launches one process per server connection it opens. Each process
 * writes its own JSONL log: its process identity, the initialize request, the
 * roots it was sent (when the client declares roots), and every tools/call
 * with its _meta and interval. The whoami tool returns a server-generated
 * nonce so a child's result can be traced into the parent. It never
 * originates anything except roots/list, which the MCP spec allows.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

function argValue(flag: string): string | undefined {
  const index = process.argv.indexOf(flag);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

const tag = argValue('--tag') ?? 'untagged';
const logDir = argValue('--log-dir') ?? process.cwd();
const logPath = path.join(logDir, `probe-${tag}-${process.pid}.jsonl`);
const t0 = Date.now();
let callCount = 0;
let pendingCalls = 0;
let rootsRequestSeq = 0;
let clientDeclaresRoots = false;

function log(event: Record<string, unknown>): void {
  fs.appendFileSync(logPath, `${JSON.stringify({ atMs: Date.now(), ...event })}\n`);
}

function procStat(pid: number): { ppid: number; startTicks: string; comm: string } | null {
  try {
    const raw = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const close = raw.lastIndexOf(')');
    const comm = raw.slice(raw.indexOf('(') + 1, close);
    const rest = raw
      .slice(close + 2)
      .trim()
      .split(/\s+/);
    return { ppid: Number(rest[1]), startTicks: rest[19] ?? '', comm };
  } catch {
    return null;
  }
}

function ancestry(): Array<{ pid: number; startTicks: string; comm: string }> {
  const chain: Array<{ pid: number; startTicks: string; comm: string }> = [];
  let pid = process.pid;
  for (let depth = 0; depth < 12 && pid > 1; depth += 1) {
    const stat = procStat(pid);
    if (stat === null) break;
    chain.push({ pid, startTicks: stat.startTicks, comm: stat.comm });
    pid = stat.ppid;
  }
  return chain;
}

function send(message: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
}

function requestRoots(reason: string): void {
  rootsRequestSeq += 1;
  const id = `eax0-roots-${rootsRequestSeq}`;
  log({ event: 'roots_request', id, reason });
  send({ id, method: 'roots/list', params: {} });
}

const TOOLS = [
  {
    name: 'whoami',
    description:
      'Returns this server instance tag and a fresh nonce. Optional holdMs delays the reply.',
    inputSchema: {
      type: 'object',
      properties: { holdMs: { type: 'number' }, note: { type: 'string' } },
    },
  },
];

async function handleCall(id: unknown, params: Record<string, unknown>): Promise<void> {
  callCount += 1;
  const call = callCount;
  const args =
    typeof params.arguments === 'object' && params.arguments !== null
      ? (params.arguments as Record<string, unknown>)
      : {};
  const nonce = `EAX0-NONCE-${tag}-${crypto.randomBytes(4).toString('hex')}`;
  log({ event: 'call_start', id, call, tool: params.name, args, meta: params._meta ?? null });
  const hold = typeof args.holdMs === 'number' ? Math.min(Math.max(args.holdMs, 0), 5000) : 0;
  if (hold > 0) {
    await new Promise((resolve) => setTimeout(resolve, hold));
  }
  if (params.name !== 'whoami') {
    send({ id, error: { code: -32602, message: `unknown tool ${String(params.name)}` } });
    log({ event: 'call_end', id, call, error: 'unknown tool' });
    return;
  }
  const text = `EAX0-PROBE instance=${tag} call=${call} nonce=${nonce}`;
  send({ id, result: { content: [{ type: 'text', text }] } });
  log({ event: 'call_end', id, call, nonce });
}

function handle(message: Record<string, unknown>): void {
  const method = typeof message.method === 'string' ? message.method : undefined;
  if (method === undefined) {
    if (typeof message.id === 'string' && message.id.startsWith('eax0-roots-')) {
      log({
        event: 'roots_response',
        id: message.id,
        result: message.result,
        error: message.error,
      });
    }
    return;
  }
  const params =
    typeof message.params === 'object' && message.params !== null
      ? (message.params as Record<string, unknown>)
      : {};
  if (method === 'initialize') {
    const caps = (params.capabilities ?? {}) as Record<string, unknown>;
    clientDeclaresRoots = caps.roots !== undefined;
    log({
      event: 'initialize',
      protocolVersion: params.protocolVersion,
      clientInfo: params.clientInfo,
      capabilities: caps,
    });
    send({
      id: message.id,
      result: {
        protocolVersion:
          typeof params.protocolVersion === 'string' ? params.protocolVersion : '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: { name: 'eax0-probe', version: '1.0.0' },
      },
    });
    return;
  }
  if (method === 'notifications/initialized') {
    log({ event: 'initialized' });
    if (clientDeclaresRoots) requestRoots('initialized');
    return;
  }
  if (method === 'notifications/roots/list_changed') {
    log({ event: 'roots_list_changed' });
    requestRoots('list_changed');
    return;
  }
  if (method === 'tools/list') {
    log({ event: 'tools_list' });
    send({ id: message.id, result: { tools: TOOLS } });
    return;
  }
  if (method === 'tools/call') {
    pendingCalls += 1;
    void handleCall(message.id, params).finally(() => {
      pendingCalls -= 1;
    });
    return;
  }
  if (method === 'ping') {
    send({ id: message.id, result: {} });
    return;
  }
  if (message.id !== undefined) {
    send({ id: message.id, error: { code: -32601, message: `method not found: ${method}` } });
  }
}

fs.mkdirSync(logDir, { recursive: true });
log({
  event: 'start',
  tag,
  pid: process.pid,
  cwd: process.cwd(),
  ancestry: ancestry(),
  sinceStartMs: Date.now() - t0,
});

let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk: string) => {
  buffer += chunk;
  let newline = buffer.indexOf('\n');
  while (newline >= 0) {
    const line = buffer.slice(0, newline).trim();
    buffer = buffer.slice(newline + 1);
    if (line !== '') {
      try {
        handle(JSON.parse(line) as Record<string, unknown>);
      } catch (error) {
        log({ event: 'parse_error', message: String(error) });
      }
    }
    newline = buffer.indexOf('\n');
  }
});
process.stdin.on('end', () => {
  const finish = (): void => {
    if (pendingCalls > 0) {
      setTimeout(finish, 20);
      return;
    }
    log({ event: 'exit', reason: 'stdin_end', calls: callCount });
    process.exit(0);
  };
  finish();
});
process.on('SIGTERM', () => {
  log({ event: 'exit', reason: 'SIGTERM', calls: callCount });
  process.exit(0);
});
