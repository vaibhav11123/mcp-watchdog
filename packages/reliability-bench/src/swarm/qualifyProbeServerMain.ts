/**
 * Qualification fixture (FD-10): a no-SDK stdio MCP server with one tool,
 * `slow_probe`, that holds each call for a fixed delay and appends
 * `{ agent, label, start_ms, end_ms }` (epoch ms) to a log file. Overlapping
 * intervals show that the host ran calls concurrently.
 *
 *   node tsx/dist/cli.mjs qualifyProbeServerMain.ts <agent> <log.jsonl> <delay_ms>
 */

import fs from 'node:fs';
import readline from 'node:readline';

const [agent = 'unknown', logPath = '', delayArg = '800'] = process.argv.slice(2);
const delay = Number(delayArg);

function send(message: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
}

readline.createInterface({ input: process.stdin }).on('line', (line) => {
  let msg: { id?: unknown; method?: unknown; params?: Record<string, unknown> };
  try {
    msg = JSON.parse(line) as typeof msg;
  } catch {
    return;
  }
  if (msg.id === undefined || msg.id === null) return;
  const params = msg.params ?? {};
  switch (msg.method) {
    case 'initialize':
      send({
        id: msg.id,
        result: {
          protocolVersion:
            typeof params.protocolVersion === 'string' ? params.protocolVersion : '2025-06-18',
          capabilities: { tools: {} },
          serverInfo: { name: 'fd-qualify-probe', version: '1' },
        },
      });
      return;
    case 'tools/list':
      send({
        id: msg.id,
        result: {
          tools: [
            {
              name: 'slow_probe',
              description: 'Qualification probe: returns after a fixed delay.',
              inputSchema: {
                type: 'object',
                properties: { label: { type: 'string' } },
                required: ['label'],
              },
            },
          ],
        },
      });
      return;
    case 'tools/call': {
      const args = (params.arguments ?? {}) as { label?: unknown };
      const label = typeof args.label === 'string' ? args.label : '';
      const start = Date.now();
      setTimeout(() => {
        if (logPath)
          fs.appendFileSync(
            logPath,
            `${JSON.stringify({ agent, label, start_ms: start, end_ms: Date.now() })}\n`,
          );
        send({ id: msg.id, result: { content: [{ type: 'text', text: `probed ${label}` }] } });
      }, delay);
      return;
    }
    default:
      send({ id: msg.id, result: {} });
  }
});
