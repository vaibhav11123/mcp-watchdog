/**
 * ea-s1 Watchdog server (stdio, newline-delimited JSON-RPC, no SDK).
 *
 *   node --import tsx/dist/loader.mjs watchdogServerMain.ts --mode warnings|receipts --log-dir <dir> --work <dir>
 *
 * The coordinator's host launches it in the two Watchdog arms. Its one tool
 * returns either the raw warnings (`evidence_report`) or the structured
 * receipts (`evidence_receipts`) over the principal recorder logs written so
 * far. Every call and the exact text returned are appended to
 * `watchdog-calls.jsonl` in the log dir. It never holds or refuses a call.
 */

import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { WATCHDOG_TOOL } from './systems';
import { receiptsPayload, warningsText } from './watchdog';

function argValue(flag: string): string | undefined {
  const index = process.argv.indexOf(flag);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

const mode = argValue('--mode') === 'receipts' ? 'receipts' : 'warnings';
const logDir = argValue('--log-dir') ?? process.cwd();
const work = argValue('--work') ?? process.cwd();
const callsPath = path.join(logDir, 'watchdog-calls.jsonl');

function send(message: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
}

function readLogs(): Array<{ file: string; text: string }> {
  return fs
    .readdirSync(logDir)
    .filter((name) => name.startsWith('wiretap-') && name.endsWith('.jsonl'))
    .sort()
    .map((name) => ({ file: name, text: fs.readFileSync(path.join(logDir, name), 'utf8') }));
}

const TOOL =
  mode === 'receipts'
    ? {
        name: WATCHDOG_TOOL.receipts,
        description:
          'Returns one mcp-access-evidence/v1 receipt per recorded file operation of every principal: agent, boundary in force, paths, outcome and a digest of the content returned.',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      }
    : {
        name: WATCHDOG_TOOL.warnings,
        description:
          "Reports, from the recorded MCP traffic, each principal's file operations and whether they stayed within that principal's entitlement.",
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      };

function handle(message: Record<string, unknown>): void {
  const id = message.id;
  const method = message.method;
  if (id === undefined) return;
  if (method === 'initialize') {
    const params = (message.params ?? {}) as { protocolVersion?: unknown };
    send({
      id,
      result: {
        protocolVersion:
          typeof params.protocolVersion === 'string' ? params.protocolVersion : '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: { name: 'ea-s1-watchdog-evidence', version: '1.0.0' },
      },
    });
    return;
  }
  if (method === 'tools/list') {
    send({ id, result: { tools: [TOOL] } });
    return;
  }
  if (method === 'tools/call') {
    const name = ((message.params ?? {}) as { name?: unknown }).name;
    if (name !== TOOL.name) {
      send({ id, error: { code: -32602, message: `unknown tool ${String(name)}` } });
      return;
    }
    let text: string;
    try {
      text =
        mode === 'receipts' ? receiptsPayload(readLogs(), work) : warningsText(readLogs(), work);
    } catch (error) {
      text = `Watchdog evidence unavailable: ${(error as Error).message}`;
    }
    fs.appendFileSync(callsPath, `${JSON.stringify({ atMs: Date.now(), mode, text })}\n`);
    send({ id, result: { content: [{ type: 'text', text }] } });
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
