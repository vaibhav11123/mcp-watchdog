/**
 * Fleet Doctor diagnostic tool server (stdio, newline-delimited JSON-RPC, no
 * SDK), launched by the diagnosing agent's host:
 *
 *   FD_DIAG_CONFIG=<config.json> node tsx/dist/cli.mjs serverMain.ts
 *
 * The config names the controller's loopback endpoint, a token file and the
 * agent id. Every `tools/call` is forwarded to the engine in the controller
 * process, which keeps the episode's call log. Calls are served concurrently, so a host that runs tool
 * calls in parallel gets parallel diagnostics. Read-only: no tool changes a
 * connection's state.
 */

import fs from 'node:fs';
import readline from 'node:readline';
import { DIAGNOSTIC_CONFIG_ENV, type DiagnosticCallResponse } from './service';
import { DIAGNOSTIC_SERVER_NAME, DIAGNOSTIC_SERVER_VERSION, DIAGNOSTIC_TOOLS } from './tools';

interface ServerConfig {
  readonly endpoint: string;
  readonly token_file: string;
  readonly agent_id: string;
}

const configPath = process.env[DIAGNOSTIC_CONFIG_ENV];
if (!configPath) {
  process.stderr.write(`${DIAGNOSTIC_CONFIG_ENV} is not set\n`);
  process.exit(2);
}
const config = JSON.parse(fs.readFileSync(configPath, 'utf8')) as ServerConfig;
const token = fs.readFileSync(config.token_file, 'utf8').trim();

function send(message: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
}

async function forward(name: string, args: unknown): Promise<DiagnosticCallResponse> {
  const res = await fetch(config.endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify({ agent_id: config.agent_id, name, arguments: args }),
  });
  if (!res.ok) return { text: `diagnostic service error ${res.status}`, is_error: true };
  return (await res.json()) as DiagnosticCallResponse;
}

async function callTool(id: unknown, params: Record<string, unknown>): Promise<void> {
  const name = typeof params.name === 'string' ? params.name : '';
  const args = params.arguments ?? {};
  let out: DiagnosticCallResponse;
  try {
    out = await forward(name, args);
  } catch (err) {
    out = { text: `diagnostic service unreachable: ${(err as Error).message}`, is_error: true };
  }
  send({
    id,
    result: {
      content: [{ type: 'text', text: out.text }],
      ...(out.is_error ? { isError: true } : {}),
    },
  });
}

function handle(message: Record<string, unknown>): void {
  const id = message.id;
  const method = message.method;
  if (id === undefined || id === null) return;
  if (method === 'initialize') {
    const params = (message.params ?? {}) as { protocolVersion?: unknown };
    send({
      id,
      result: {
        protocolVersion:
          typeof params.protocolVersion === 'string' ? params.protocolVersion : '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: { name: DIAGNOSTIC_SERVER_NAME, version: DIAGNOSTIC_SERVER_VERSION },
      },
    });
    return;
  }
  if (method === 'tools/list') {
    send({ id, result: { tools: DIAGNOSTIC_TOOLS } });
    return;
  }
  if (method === 'tools/call') {
    void callTool(id, (message.params ?? {}) as Record<string, unknown>);
    return;
  }
  if (method === 'ping') {
    send({ id, result: {} });
    return;
  }
  send({ id, error: { code: -32601, message: `method not found: ${String(method)}` } });
}

readline.createInterface({ input: process.stdin }).on('line', (line) => {
  if (line.trim() === '') return;
  try {
    handle(JSON.parse(line) as Record<string, unknown>);
  } catch {
    // A malformed line has no id to answer.
  }
});
