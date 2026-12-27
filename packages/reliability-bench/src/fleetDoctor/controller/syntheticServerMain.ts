/**
 * `fd-synthetic` stdio entrypoint (newline-delimited JSON-RPC).
 *
 * Env:
 *   FD_SYNTHETIC_CONFIG  path to `{ "server": SyntheticServerConfig, "control_dir": string }`
 *
 * The control directory belongs to the controller: it writes `state.json`
 * (a `ControlState`); this process polls it, applies each new revision once,
 * writes `acks/<revision>` after the effect (including any list_changed
 * notification) is on stdout, and appends fixture events to `fixture.jsonl`.
 * Ordering comes from acknowledgements; the poll interval is only latency.
 */

import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import {
  SyntheticServerCore,
  type Action,
  type ControlState,
  type SyntheticServerConfig,
} from './syntheticCore';

const configPath = process.env.FD_SYNTHETIC_CONFIG;
if (!configPath) {
  process.stderr.write('FD_SYNTHETIC_CONFIG is required\n');
  process.exit(2);
}
const { server, control_dir: controlDir } = JSON.parse(fs.readFileSync(configPath, 'utf8')) as {
  server: SyntheticServerConfig;
  control_dir: string;
};
const core = new SyntheticServerCore(server);
const statePath = path.join(controlDir, 'state.json');
const fixturePath = path.join(controlDir, 'fixture.jsonl');
const ackDir = path.join(controlDir, 'acks');
fs.mkdirSync(ackDir, { recursive: true });
let fixtureSeq = 0;
let exiting = false;

function run(actions: readonly Action[]): void {
  for (const a of actions) {
    if (exiting) return;
    switch (a.type) {
      case 'send':
        process.stdout.write(`${JSON.stringify(a.message)}\n`);
        break;
      case 'stderr':
        process.stderr.write(`${a.line}\n`);
        break;
      case 'fixture':
        fixtureSeq += 1;
        fs.appendFileSync(
          fixturePath,
          `${JSON.stringify({ seq: fixtureSeq, pid: process.pid, ...a.event })}\n`,
        );
        break;
      case 'ack':
        process.stdout.write('', () =>
          fs.writeFileSync(path.join(ackDir, String(a.control_revision)), `${process.pid}\n`),
        );
        break;
      case 'exit':
        exiting = true;
        process.stdout.write('', () => process.exit(a.code));
        return;
    }
  }
}

run(core.start());

function poll(): void {
  if (exiting) return;
  let state: ControlState | null = null;
  try {
    state = JSON.parse(fs.readFileSync(statePath, 'utf8')) as ControlState;
  } catch {
    state = null;
  }
  if (state) run(core.applyControl(state));
}
if (!exiting) {
  poll();
  setInterval(poll, 20).unref();
}

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (trimmed === '' || exiting) return;
  let message: Record<string, unknown>;
  try {
    message = JSON.parse(trimmed) as Record<string, unknown>;
  } catch {
    process.stdout.write(
      `${JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })}\n`,
    );
    return;
  }
  run(core.handle(message));
});
rl.on('close', () => {
  if (!exiting) process.exit(0);
});
