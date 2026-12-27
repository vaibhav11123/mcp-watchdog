/**
 * Wire-tap stdio proxy CLI body (passive recorder). A host launches an entry
 * that calls `runWireTapProxyMain` as its MCP server; it spawns the real
 * server, forwards bytes unchanged and appends `mcp-watchdog/wire-tap/v1`
 * JSONL records to the log.
 *
 * Usage:
 *   tsx packages/reliability-bench/src/stdio/wireTapProxyMain.ts [--log PATH] [--session LABEL]
 *     [--monitor FLAGS.jsonl [--monitor-config CONFIG.json]] -- <server cmd> [args...]
 *
 * Env (fallbacks, same upstream names as catalogGuardProxyMain):
 *   RELIABILITY_BENCH_UPSTREAM_CMD        — upstream executable when no `--` is given
 *   RELIABILITY_BENCH_UPSTREAM_ARGS_JSON  — JSON array of upstream args
 *   RELIABILITY_BENCH_UPSTREAM_ENV_JSON   — JSON object of upstream extra env (names recorded, values never)
 *   RELIABILITY_BENCH_UPSTREAM_CWD        — upstream working directory
 *   RELIABILITY_BENCH_WIRETAP_LOG         — JSONL log path; without it the proxy forwards and records nothing
 *   RELIABILITY_BENCH_WIRETAP_SESSION     — session label written to session_start
 *   RELIABILITY_BENCH_WIRETAP_MONITOR     — opt-in live monitoring: JSONL file for live flags
 *   RELIABILITY_BENCH_WIRETAP_MONITOR_CONFIG — attribution and declared policy for the monitor
 *
 * Live monitoring is off unless a flags file is given. It runs the offline
 * diagnosis on the records so far after each server-side record (coalesced to
 * one pass per event-loop turn), appends each new flag, and appends a
 * `summary` line with the final diagnosis counts when the session ends. It
 * observes only; forwarding never waits for it.
 *
 * The proxy's own configuration variables are removed from the server's
 * environment so the server sees what it would see without the proxy.
 */

import fs from 'node:fs';
import { createFileSink, type WireTapSink } from './recorder';
import { startWireTapProxy } from './proxy';
import type { DiagnosticSessionConfig } from '../access/diagnostic';

const CONFIG_ENV = [
  'RELIABILITY_BENCH_UPSTREAM_CMD',
  'RELIABILITY_BENCH_UPSTREAM_ARGS_JSON',
  'RELIABILITY_BENCH_UPSTREAM_ENV_JSON',
  'RELIABILITY_BENCH_UPSTREAM_CWD',
  'RELIABILITY_BENCH_WIRETAP_LOG',
  'RELIABILITY_BENCH_WIRETAP_SESSION',
  'RELIABILITY_BENCH_WIRETAP_MONITOR',
  'RELIABILITY_BENCH_WIRETAP_MONITOR_CONFIG',
];

interface ParsedArgs {
  log: string | null;
  session: string | null;
  monitor: string | null;
  monitorConfig: string | null;
  command: string | null;
  args: string[];
}

function parseArgv(argv: readonly string[]): ParsedArgs {
  const out: ParsedArgs = {
    log: null,
    session: null,
    monitor: null,
    monitorConfig: null,
    command: null,
    args: [],
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') {
      out.command = argv[i + 1] ?? null;
      out.args = argv.slice(i + 2);
      break;
    }
    if (a === '--log') out.log = argv[++i] ?? null;
    else if (a === '--session') out.session = argv[++i] ?? null;
    else if (a === '--monitor') out.monitor = argv[++i] ?? null;
    else if (a === '--monitor-config') out.monitorConfig = argv[++i] ?? null;
    else throw new Error(`unknown argument: ${a}`);
  }
  return out;
}

/** A server-log listing with no following record for this long is treated as complete. */
const LISTING_SETTLE_MS = 25;

/**
 * Appends live flags, then a summary, to `flagsPath`. A failed append is
 * dropped, never thrown. The diagnostic is loaded only when monitoring is on,
 * so the passive recorder starts exactly as before.
 */
async function liveMonitor(flagsPath: string, configPath: string | null) {
  const { LiveAccessMonitor, createMonitoredSink, parseDiagnosticSessionConfig } =
    await import('../access/diagnostic/index.js');
  const config: DiagnosticSessionConfig = configPath
    ? parseDiagnosticSessionConfig(fs.readFileSync(configPath, 'utf8'))
    : {};
  const append = (value: unknown): void => {
    try {
      fs.appendFileSync(flagsPath, `${JSON.stringify(value)}\n`);
    } catch {
      /* monitoring must never break forwarding */
    }
  };
  const monitor = new LiveAccessMonitor(config, {
    onFlag: append,
    schedule: (run: () => void) => setImmediate(run),
    settle: (run: () => void) => setTimeout(run, LISTING_SETTLE_MS),
  });
  return {
    sink: (inner: WireTapSink | null): WireTapSink => createMonitoredSink(inner, monitor),
    finish(): void {
      try {
        const result = monitor.finish();
        append({
          mode: 'live_monitoring',
          kind: 'summary',
          session: result.final.label,
          passes: result.passes,
          flags: result.flags.length,
          counts: result.final.counts,
          boundary_changes: result.final.boundary_changes.length,
          evidence: result.final.evidence_gate.outcome,
          disagreements: result.disagreements,
        });
      } catch {
        /* monitoring must never break forwarding */
      }
    },
  };
}

function fail(message: string, code: number): never {
  process.stderr.write(`wire-tap: ${message}\n`);
  process.exit(code);
}

async function main(argv: readonly string[]): Promise<void> {
  let parsed: ParsedArgs;
  try {
    parsed = parseArgv(argv);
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
  const monitorPath = parsed.monitor ?? process.env.RELIABILITY_BENCH_WIRETAP_MONITOR ?? null;
  const monitorConfigPath =
    parsed.monitorConfig ?? process.env.RELIABILITY_BENCH_WIRETAP_MONITOR_CONFIG ?? null;
  let monitor: Awaited<ReturnType<typeof liveMonitor>> | null = null;
  if (monitorPath) {
    try {
      monitor = await liveMonitor(monitorPath, monitorConfigPath);
    } catch (err) {
      fail(`monitor config: ${(err as Error).message}`, 2);
    }
  }
  const fileSink = logPath ? createFileSink(logPath) : null;
  const handle = startWireTapProxy({
    command,
    args,
    cwd: process.env.RELIABILITY_BENCH_UPSTREAM_CWD || process.cwd(),
    env,
    envNames: Object.keys(extraEnv),
    session: parsed.session ?? process.env.RELIABILITY_BENCH_WIRETAP_SESSION ?? null,
    sink: monitor ? monitor.sink(fileSink) : fileSink,
    clientIn: process.stdin,
    clientOut: process.stdout,
    clientErr: process.stderr,
  });

  const signals: NodeJS.Signals[] =
    process.platform === 'win32' ? ['SIGINT', 'SIGTERM'] : ['SIGINT', 'SIGTERM', 'SIGHUP'];
  for (const sig of signals) process.on(sig, () => handle.forwardSignal(sig));

  const exit = await handle.done;
  monitor?.finish();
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

/** Runs the proxy for this process and exits with the server's exit code or signal. */
export function runWireTapProxyMain(argv: readonly string[] = process.argv.slice(2)): void {
  main(argv).catch((err) => {
    process.stderr.write(`wire-tap: ${String(err)}\n`);
    process.exit(1);
  });
}
