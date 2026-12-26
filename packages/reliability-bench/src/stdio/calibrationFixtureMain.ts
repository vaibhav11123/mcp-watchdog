/**
 * Scripted MCP fixture for swarm calibration. Speaks NDJSON on stdio.
 *
 * Env:
 *   CALIBRATION_WORKER_ID     required worker id
 *   CALIBRATION_MEMORY_PATH   required JSON store path
 *   CALIBRATION_FAIL_LIST     if '1', tools/list never returns
 *   CALIBRATION_HOLD_WORK     if '1', tools/call work waits until killed
 */

import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

const workerIdEnv = process.env.CALIBRATION_WORKER_ID;
const memoryPathEnv = process.env.CALIBRATION_MEMORY_PATH;
if (!workerIdEnv || !memoryPathEnv) {
  process.stderr.write('CALIBRATION_WORKER_ID and CALIBRATION_MEMORY_PATH are required\n');
  process.exit(2);
}
const workerId: string = workerIdEnv;
const memoryPath: string = memoryPathEnv;

const failList = process.env.CALIBRATION_FAIL_LIST === '1';
const holdWork = process.env.CALIBRATION_HOLD_WORK === '1';

function readStore(): Record<string, string> {
  try {
    const parsed = JSON.parse(fs.readFileSync(memoryPath, 'utf8')) as unknown;
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      return parsed as Record<string, string>;
    }
  } catch {
    /* empty store */
  }
  return {};
}

function writeStore(store: Record<string, string>): void {
  fs.mkdirSync(path.dirname(memoryPath), { recursive: true });
  fs.writeFileSync(memoryPath, `${JSON.stringify(store)}\n`);
}

function send(message: unknown): void {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

const tools = [
  { name: 'write', description: 'write a key', inputSchema: { type: 'object' } },
  { name: 'read', description: 'read a key', inputSchema: { type: 'object' } },
  { name: 'work', description: 'complete a unit of work', inputSchema: { type: 'object' } },
];

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (trimmed.length === 0) {
    return;
  }
  let message: { id?: unknown; method?: string; params?: Record<string, unknown> };
  try {
    message = JSON.parse(trimmed) as typeof message;
  } catch {
    return;
  }
  if (message.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: message.id,
      result: {
        protocolVersion: '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'swarm-calibration-fixture', version: '0.6.1' },
      },
    });
    return;
  }
  if (message.method === 'notifications/initialized') {
    return;
  }
  if (message.method === 'tools/list') {
    if (failList) {
      return;
    }
    send({ jsonrpc: '2.0', id: message.id, result: { tools } });
    return;
  }
  if (message.method === 'tools/call') {
    const name = typeof message.params?.name === 'string' ? message.params.name : '';
    const args =
      typeof message.params?.arguments === 'object' && message.params.arguments !== null
        ? (message.params.arguments as Record<string, unknown>)
        : {};
    if (name === 'write') {
      const key = typeof args.key === 'string' ? args.key : 'k';
      const value = typeof args.value === 'string' ? args.value : '';
      const store = readStore();
      store[key] = value;
      writeStore(store);
      send({
        jsonrpc: '2.0',
        id: message.id,
        result: { content: [{ type: 'text', text: `wrote:${workerId}:${key}` }] },
      });
      return;
    }
    if (name === 'read') {
      const key = typeof args.key === 'string' ? args.key : 'k';
      const store = readStore();
      const value = Object.prototype.hasOwnProperty.call(store, key) ? store[key]! : null;
      send({
        jsonrpc: '2.0',
        id: message.id,
        result: { content: [{ type: 'text', text: value === null ? 'null' : value }] },
      });
      return;
    }
    if (name === 'work') {
      if (holdWork) {
        return;
      }
      send({
        jsonrpc: '2.0',
        id: message.id,
        result: { content: [{ type: 'text', text: `ok:${workerId}` }] },
      });
      return;
    }
    send({
      jsonrpc: '2.0',
      id: message.id,
      error: { code: -32601, message: `unknown tool ${name}` },
    });
  }
});
