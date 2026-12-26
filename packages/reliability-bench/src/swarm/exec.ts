/**
 * Bounded child-process execution for the factory gate and generators.
 * Importable without the vscode module.
 *
 * Every child gets a timeout and honours an AbortSignal. On POSIX the child
 * leads its own process group so a timeout or abort also stops grandchildren
 * (npm -> node -> vitest workers); on Windows the tree is stopped with taskkill.
 */

import { spawn, spawnSync, type SpawnSyncOptions } from 'node:child_process';

export const DEFAULT_COMMAND_TIMEOUT_MS = 10 * 60_000;
export const KILL_GRACE_MS = 5_000;
const MAX_CAPTURE_BYTES = 4 * 1024 * 1024;

export interface ExecOptions {
  cwd: string;
  env?: NodeJS.ProcessEnv;
  /** Set on top of `env` (or the default environment). */
  extraEnv?: Readonly<Record<string, string>>;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface ExecResult {
  status: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  aborted: boolean;
  /** Spawn failure (for example ENOENT), if any. */
  error?: string;
  stdout: string;
  stderr: string;
  durationMs: number;
}

/** npm and npx are .cmd shims on Windows. */
export function resolveCommand(cmd: string): string {
  return process.platform === 'win32' && (cmd === 'npm' || cmd === 'npx') ? `${cmd}.cmd` : cmd;
}

class TailBuffer {
  private chunks: Buffer[] = [];
  private size = 0;

  push(chunk: Buffer): void {
    this.chunks.push(chunk);
    this.size += chunk.length;
    while (this.size > MAX_CAPTURE_BYTES && this.chunks.length > 1) {
      this.size -= this.chunks.shift()!.length;
    }
  }

  text(): string {
    return Buffer.concat(this.chunks).toString('utf8');
  }
}

/** Signal `pid`'s process group (spawn it with `detached` on POSIX), or its tree on Windows. */
export function killTree(pid: number, signal: NodeJS.Signals): void {
  try {
    if (process.platform === 'win32') {
      spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], {
        stdio: 'ignore',
        timeout: 10_000,
      });
    } else {
      process.kill(-pid, signal);
    }
  } catch {
    // Already exited.
  }
}

export function execBounded(argv: string[], options: ExecOptions): Promise<ExecResult> {
  const [rawCmd, ...args] = argv;
  const timeoutMs = options.timeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS;
  const started = Date.now();
  return new Promise((resolve) => {
    const stdout = new TailBuffer();
    const stderr = new TailBuffer();
    let timedOut = false;
    let aborted = false;
    let settled = false;
    let killTimer: NodeJS.Timeout | undefined;

    if (options.signal?.aborted) {
      resolve({
        status: null,
        signal: null,
        timedOut: false,
        aborted: true,
        stdout: '',
        stderr: '',
        durationMs: 0,
      });
      return;
    }

    const child = spawn(resolveCommand(rawCmd!), args, {
      cwd: options.cwd,
      env: options.extraEnv
        ? { ...(options.env ?? process.env), ...options.extraEnv }
        : (options.env ?? process.env),
      shell: process.platform === 'win32' && /\.cmd$/i.test(resolveCommand(rawCmd!)),
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    child.stdout?.on('data', (chunk: Buffer) => stdout.push(chunk));
    child.stderr?.on('data', (chunk: Buffer) => stderr.push(chunk));

    const stop = (): void => {
      if (child.pid === undefined || child.exitCode !== null) {
        return;
      }
      killTree(child.pid, 'SIGTERM');
      killTimer = setTimeout(() => {
        if (child.pid !== undefined) {
          killTree(child.pid, 'SIGKILL');
        }
      }, KILL_GRACE_MS);
      killTimer.unref();
    };

    const timer = setTimeout(() => {
      timedOut = true;
      stop();
    }, timeoutMs);
    const onAbort = (): void => {
      aborted = true;
      stop();
    };
    options.signal?.addEventListener('abort', onAbort, { once: true });

    const finish = (result: Omit<ExecResult, 'stdout' | 'stderr' | 'durationMs'>): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
      if (child.pid !== undefined && process.platform !== 'win32') {
        // Reap grandchildren that outlived a timed-out or aborted leader.
        if (timedOut || aborted) {
          killTree(child.pid, 'SIGKILL');
        }
      }
      if (killTimer) {
        clearTimeout(killTimer);
      }
      resolve({
        ...result,
        stdout: stdout.text(),
        stderr: stderr.text(),
        durationMs: Date.now() - started,
      });
    };

    child.on('error', (err) => {
      finish({ status: null, signal: null, timedOut, aborted, error: err.message });
    });
    child.on('close', (status, signal) => {
      finish({ status, signal, timedOut, aborted });
    });
  });
}

/** One-line description of a failed run, for gate reasons. */
export function describeFailure(result: ExecResult, timeoutMs: number): string {
  if (result.timedOut) {
    return `command timed out after ${timeoutMs} ms`;
  }
  if (result.aborted) {
    return 'command cancelled';
  }
  if (result.error) {
    return `command failed to start: ${result.error}`;
  }
  return `command exited ${result.status ?? result.signal ?? 'null'}`;
}

/** spawnSync with a mandatory timeout, for short synchronous probes (ffmpeg, fc-match, dmesg). */
export function spawnSyncBounded(
  command: string,
  args: string[],
  options: SpawnSyncOptions & { timeout: number },
): ReturnType<typeof spawnSync> {
  return spawnSync(command, args, { killSignal: 'SIGKILL', ...options });
}
