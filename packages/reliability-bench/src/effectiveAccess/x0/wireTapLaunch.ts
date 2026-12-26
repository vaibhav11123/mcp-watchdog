/**
 * ea-x0 recorder launch: the host starts this as its MCP server, and it runs
 * the ea-w1 passive wire-tap proxy around the real server command.
 *
 *   node --import tsx/loader wireTapLaunch.ts --tag <config-tag> --log-dir <dir> -- <cmd> [args...]
 *
 * Same proxy as stdio/wireTapProxyMain.ts, but the log path is per proxy
 * process (wiretap-<tag>-<pid>.jsonl): a host that launches one server config
 * several times must not interleave several connections into one log.
 */

import path from 'node:path';
import { createFileSink } from '../../wiretap/recorder';
import { startWireTapProxy } from '../../wiretap/proxy';

export interface LaunchArgs {
  tag: string;
  logDir: string;
  command: string;
  args: string[];
}

export function parseLaunchArgs(argv: readonly string[]): LaunchArgs {
  let tag: string | null = null;
  let logDir: string | null = null;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--') {
      const command = argv[i + 1];
      if (!command || tag === null || logDir === null) break;
      return { tag, logDir, command, args: argv.slice(i + 2) };
    }
    if (arg === '--tag') tag = argv[++i] ?? null;
    else if (arg === '--log-dir') logDir = argv[++i] ?? null;
    else throw new Error(`unknown argument: ${arg}`);
  }
  throw new Error('usage: --tag <tag> --log-dir <dir> -- <cmd> [args...]');
}

export function wireTapLogName(tag: string, pid: number): string {
  return `wiretap-${tag}-${pid}.jsonl`;
}

async function main(): Promise<void> {
  const launch = parseLaunchArgs(process.argv.slice(2));
  const handle = startWireTapProxy({
    command: launch.command,
    args: launch.args,
    cwd: process.cwd(),
    env: { ...process.env },
    envNames: [],
    session: `${launch.tag}-${process.pid}`,
    sink: createFileSink(path.join(launch.logDir, wireTapLogName(launch.tag, process.pid))),
    clientIn: process.stdin,
    clientOut: process.stdout,
    clientErr: process.stderr,
  });
  const signals: NodeJS.Signals[] = ['SIGINT', 'SIGTERM', 'SIGHUP'];
  for (const sig of signals) process.on(sig, () => handle.forwardSignal(sig));
  const exit = await handle.done;
  await new Promise<void>((resolve) => process.stdout.write('', () => resolve()));
  if (exit.spawnError) {
    process.stderr.write(`wire-tap: failed to start upstream: ${exit.spawnError.message}\n`);
    process.exit(127);
  }
  process.exit(exit.code ?? 1);
}

if (require.main === module) {
  main().catch((err: unknown) => {
    process.stderr.write(`wire-tap: ${String(err)}\n`);
    process.exit(1);
  });
}
