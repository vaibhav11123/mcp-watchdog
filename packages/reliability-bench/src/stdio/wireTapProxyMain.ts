/**
 * Wire-tap stdio proxy CLI entrypoint (passive recorder). A host launches this
 * as its MCP server; it spawns the real server, forwards bytes unchanged and
 * appends `mcp-watchdog/wire-tap/v1` JSONL records to the log.
 *
 * Usage:
 *   tsx wireTapProxyMain.ts [--log PATH] [--session LABEL] -- <server cmd> [args...]
 *
 * Env (fallbacks, same upstream names as catalogGuardProxyMain):
 *   RELIABILITY_BENCH_UPSTREAM_CMD        — upstream executable when no `--` is given
 *   RELIABILITY_BENCH_UPSTREAM_ARGS_JSON  — JSON array of upstream args
 *   RELIABILITY_BENCH_UPSTREAM_ENV_JSON   — JSON object of upstream extra env (names recorded, values never)
 *   RELIABILITY_BENCH_UPSTREAM_CWD        — upstream working directory
 *   RELIABILITY_BENCH_WIRETAP_LOG         — JSONL log path; without it the proxy forwards and records nothing
 *   RELIABILITY_BENCH_WIRETAP_SESSION     — session label written to session_start
 *
 * The proxy's own configuration variables are removed from the server's
 * environment so the server sees what it would see without the proxy.
 */

import { createFileSink } from '../wiretap/recorder';
import { startWireTapProxy } from '../wiretap/proxy';

const CONFIG_ENV = [
  'RELIABILITY_BENCH_UPSTREAM_CMD',
  'RELIABILITY_BENCH_UPSTREAM_ARGS_JSON',
  'RELIABILITY_BENCH_UPSTREAM_ENV_JSON',
  'RELIABILITY_BENCH_UPSTREAM_CWD',
  'RELIABILITY_BENCH_WIRETAP_LOG',
  'RELIABILITY_BENCH_WIRETAP_SESSION',
];

interface ParsedArgs {
  log: string | null;
  session: string | null;
  command: string | null;
  args: string[];
}

function parseArgv(argv: readonly string[]): ParsedArgs {
  const out: ParsedArgs = { log: null, session: null, command: null, args: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') {
      out.command = argv[i + 1] ?? null;
      out.args = argv.slice(i + 2);
      break;
    }
    if (a === '--log') out.log = argv[++i] ?? null;
    else if (a === '--session') out.session = argv[++i] ?? null;
    else throw new Error(`unknown argument: ${a}`);
  }
  return out;
}

function fail(message: string, code: number): never {
  process.stderr.write(`wire-tap: ${message}\n`);
  process.exit(code);
}

async function main(): Promise<void> {
  let parsed: ParsedArgs;
  try {
    parsed = parseArgv(process.argv.slice(2));
  } catch (err) {
    fail((err as Error).message, 2);
  }
  const command = parsed.command ?? process.env.RELIABILITY_BENCH_UPSTREAM_CMD ?? null;
  if (!command)
    fail('upstream command required (`-- <cmd> ...` or RELIABILITY_BENCH_UPSTREAM_CMD)', 2);

  let args = parsed.args;
  let extraEnv: Record<string, string> = {};
  try {
    if (parsed.command === null) {
      args = JSON.parse(process.env.RELIABILITY_BENCH_UPSTREAM_ARGS_JSON ?? '[]') as string[];
    }
    extraEnv = JSON.parse(process.env.RELIABILITY_BENCH_UPSTREAM_ENV_JSON ?? '{}') as Record<
      string,
      string
    >;
  } catch {
    fail('RELIABILITY_BENCH_UPSTREAM_ARGS_JSON / _ENV_JSON must be valid JSON', 2);
  }

  const env: Record<string, string | undefined> = { ...process.env, ...extraEnv };
  for (const name of CONFIG_ENV) delete env[name];

  const logPath = parsed.log ?? process.env.RELIABILITY_BENCH_WIRETAP_LOG ?? null;
  const handle = startWireTapProxy({
    command,
    args,
    cwd: process.env.RELIABILITY_BENCH_UPSTREAM_CWD || process.cwd(),
    env,
    envNames: Object.keys(extraEnv),
    session: parsed.session ?? process.env.RELIABILITY_BENCH_WIRETAP_SESSION ?? null,
    sink: logPath ? createFileSink(logPath) : null,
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
  if (exit.signal) {
    for (const sig of signals) process.removeAllListeners(sig);
    try {
      process.kill(process.pid, exit.signal);
      return;
    } catch {
      process.exit(1);
    }
  }
  process.exit(exit.code ?? 1);
}

main().catch((err) => {
  process.stderr.write(`wire-tap: ${String(err)}\n`);
  process.exit(1);
});
