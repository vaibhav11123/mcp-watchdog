/**
 * Transparent stdio proxy with a passive wire tap. The host launches the proxy
 * as its MCP server; the proxy spawns the real server and pipes bytes through
 * unchanged in both directions. The recorder observes each chunk after it has
 * been handed to the destination stream, and the proxy never writes a byte of
 * its own to the server's stdin or to the host's stdout.
 */

import { spawn, type ChildProcess } from 'node:child_process';
import type { Readable, Writable } from 'node:stream';
import type { StreamName } from './format';
import { WireTapRecorder, type WireTapSink } from './recorder';
import { redactArgs, redactionsFromEnv } from './redact';

export interface WireTapProxyOptions {
  command: string;
  args: readonly string[];
  cwd: string;
  /** Full environment for the upstream server. Only names in `envNames` are recorded, never values. */
  env: Record<string, string | undefined>;
  /** Env var names to list in `session_start` (typically the host-configured extras). */
  envNames?: readonly string[];
  session?: string | null;
  sink: WireTapSink | null;
  clientIn: Readable;
  clientOut: Writable;
  clientErr: Writable;
  /** Test hook for the monotonic clock. */
  clock?: () => bigint;
  /** How long to wait for the server's stdio to close after it exits. Default 5000 ms. */
  closeGraceMs?: number;
}

export interface WireTapExit {
  code: number | null;
  signal: NodeJS.Signals | null;
  spawnError: { code: string | null; message: string } | null;
}

export interface WireTapProxyHandle {
  readonly recorder: WireTapRecorder;
  readonly child: ChildProcess;
  /** Resolves once the server has exited and its stdout/stderr are drained. */
  readonly done: Promise<WireTapExit>;
  /** Forward a signal the proxy received to the server. */
  forwardSignal(signal: NodeJS.Signals): void;
}

export function startWireTapProxy(opts: WireTapProxyOptions): WireTapProxyHandle {
  const redactions = redactionsFromEnv(opts.env);
  const recorder = new WireTapRecorder({
    sink: opts.sink,
    redactions,
    ...(opts.clock ? { clock: opts.clock } : {}),
  });
  recorder.record({
    kind: 'session_start',
    session: opts.session ?? null,
    wall_clock: new Date().toISOString(),
    proxy_pid: process.pid,
    upstream: {
      command: opts.command,
      args: redactArgs(opts.args, redactions),
      cwd: opts.cwd,
      env_names: [...(opts.envNames ?? [])].sort(),
    },
  });

  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(opts.env)) if (typeof v === 'string') env[k] = v;

  const child = spawn(opts.command, [...opts.args], {
    cwd: opts.cwd,
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });

  const onError = (stream: StreamName) => (err: unknown) => recorder.transportError(stream, err);
  opts.clientIn.on('error', onError('client_stdin'));
  opts.clientOut.on('error', onError('client_stdout'));
  opts.clientErr.on('error', onError('client_stderr'));
  child.stdin?.on('error', onError('server_stdin'));
  child.stdout?.on('error', onError('server_stdout'));
  child.stderr?.on('error', onError('server_stderr'));

  // pipe() first so forwarding runs before the recorder's 'data' listener.
  if (child.stdin) opts.clientIn.pipe(child.stdin);
  opts.clientIn.on('data', (chunk: Buffer | string) => recorder.observe('c2s', toBuffer(chunk)));
  opts.clientIn.on('end', () => recorder.endStream('client_stdin'));

  // When the host stops reading, pipe() unpipes and pauses the server's stream, so a server
  // still writing would block (synchronous pipe writes on Windows) instead of getting the EPIPE
  // it gets without the proxy. Closing our read end hands the server that same broken pipe.
  const mirrorHostLoss = (server: Readable | null) => () => {
    if (server && !server.destroyed) server.destroy();
  };
  opts.clientOut.on('error', mirrorHostLoss(child.stdout));
  opts.clientOut.on('close', mirrorHostLoss(child.stdout));
  opts.clientErr.on('error', mirrorHostLoss(child.stderr));
  opts.clientErr.on('close', mirrorHostLoss(child.stderr));

  child.stdout?.pipe(opts.clientOut, { end: false });
  child.stdout?.on('data', (chunk: Buffer) => recorder.observe('s2c', chunk));
  child.stdout?.on('end', () => recorder.endStream('server_stdout'));

  child.stderr?.pipe(opts.clientErr, { end: false });
  child.stderr?.on('data', (chunk: Buffer) => recorder.observeStderr(chunk));
  child.stderr?.on('end', () => recorder.endStream('server_stderr'));

  child.on('spawn', () => recorder.record({ kind: 'spawn', pid: child.pid ?? null }));

  let exitCode: number | null = null;
  let exitSignal: NodeJS.Signals | null = null;

  const done = new Promise<WireTapExit>((resolve) => {
    let settled = false;
    const finish = (result: WireTapExit): void => {
      if (settled) return;
      settled = true;
      if (child.stdin) opts.clientIn.unpipe(child.stdin);
      recorder.close();
      resolve(result);
    };
    child.on('error', (err) => {
      const e = err as NodeJS.ErrnoException;
      const spawnError = { code: e.code ?? null, message: e.message };
      if (child.pid === undefined) {
        recorder.record({ kind: 'spawn_error', ...spawnError });
        finish({ code: null, signal: null, spawnError });
      } else {
        recorder.transportError('server_stdin', err);
      }
    });
    child.on('exit', (code, signal) => {
      exitCode = code;
      exitSignal = signal;
      recorder.record({ kind: 'exit', code, signal });
      // A grandchild can hold the server's stdio open after the server exits.
      setTimeout(() => {
        finish({ code, signal, spawnError: null });
      }, opts.closeGraceMs ?? 5_000).unref();
    });
    child.on('close', (code, signal) => {
      finish({ code: exitCode ?? code, signal: exitSignal ?? signal, spawnError: null });
    });
  });

  return {
    recorder,
    child,
    done,
    forwardSignal(signal: NodeJS.Signals): void {
      recorder.record({ kind: 'signal_forwarded', signal });
      try {
        child.kill(signal);
      } catch (err) {
        recorder.transportError('server_stdin', err);
      }
    },
  };
}

function toBuffer(chunk: Buffer | string): Buffer {
  return typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
}
