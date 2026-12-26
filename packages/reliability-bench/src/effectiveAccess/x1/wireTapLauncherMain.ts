/**
 * ea-x1 wire-tap launcher. A host launches this as its MCP server. It starts
 * the ea-w1 passive recorder (`startWireTapProxy`) with a log file of its own
 * inside `--log-dir`, so a host that starts the server more than once gets one
 * complete log per server process instead of interleaved records.
 *
 * Usage:
 *   tsx wireTapLauncherMain.ts --log-dir DIR --session LABEL -- <server cmd> [args...]
 */

import * as path from 'node:path';
import { createFileSink } from '../../wiretap/recorder';
import { startWireTapProxy } from '../../wiretap/proxy';

export function launcherLogName(pid: number, hrtimeNs: bigint): string {
  return `wiretap-${pid}-${hrtimeNs.toString()}.jsonl`;
}

function fail(message: string, code: number): never {
  process.stderr.write(`ea-x1 wire-tap: ${message}\n`);
  process.exit(code);
}

async function main(argv: readonly string[]): Promise<void> {
  const sep = argv.indexOf('--');
  if (sep < 0 || sep + 1 >= argv.length) fail('usage: --log-dir DIR --session LABEL -- cmd', 2);
  const flags = argv.slice(0, sep);
  const flag = (name: string): string | null => {
    const index = flags.indexOf(name);
    return index >= 0 ? (flags[index + 1] ?? null) : null;
  };
  const logDir = flag('--log-dir');
  if (logDir === null) fail('--log-dir is required', 2);
  const logPath = path.join(logDir, launcherLogName(process.pid, process.hrtime.bigint()));
  const handle = startWireTapProxy({
    command: argv[sep + 1]!,
    args: argv.slice(sep + 2),
    cwd: process.cwd(),
    env: { ...process.env },
    envNames: [],
    session: flag('--session'),
    sink: createFileSink(logPath),
    clientIn: process.stdin,
    clientOut: process.stdout,
    clientErr: process.stderr,
  });
  const signals: NodeJS.Signals[] =
    process.platform === 'win32' ? ['SIGINT', 'SIGTERM'] : ['SIGINT', 'SIGTERM', 'SIGHUP'];
  for (const sig of signals) process.on(sig, () => handle.forwardSignal(sig));
  const exit = await handle.done;
  await new Promise<void>((resolve) => process.stdout.write('', () => resolve()));
  if (exit.spawnError) fail(`failed to start upstream: ${exit.spawnError.message}`, 127);
  process.exit(exit.code ?? 1);
}

if (require.main === module) {
  main(process.argv.slice(2)).catch((err: unknown) => {
    process.stderr.write(`ea-x1 wire-tap: ${String(err)}\n`);
    process.exit(1);
  });
}
