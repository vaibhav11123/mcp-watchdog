#!/usr/bin/env node
/**
 * Runs a measurement series alone on the machine.
 *
 *   npm run swarm:measure -- --series <id> --log <path.jsonl> [--runs N] [--max-attempts N] -- <command...>
 *
 * Takes the machine lock exclusively (running swarm:gate commands finish
 * first; new ones wait), runs <command> N times, and logs every attempt to
 * the series log. An attempt hit by a VM pause or fork is marked contaminated
 * and rerun, up to --max-attempts per run. The `measurementSeries` gate
 * predicate checks the log.
 *
 * Exit codes:
 *   0 every run exited 0 and has a clean attempt
 *   1 a run failed or stayed contaminated
 *   2 the arguments were unusable or the series could not start
 */
import { spawn } from 'node:child_process';
import path from 'node:path';

import { resolveCommand } from '../packages/reliability-bench/src/swarm/exec';
import {
  DEFAULT_PAUSE_THRESHOLD_MS,
  MEASUREMENT_SERIES_ENV,
  withMeasurementSeries,
  type RunRecord,
} from '../packages/reliability-bench/src/swarm/measurementLock';

const USAGE = `MCP Watchdog measurement series

  npm run swarm:measure -- --series <id> --log <path.jsonl> [--runs N] [--max-attempts N]
                           [--pause-threshold-ms N] -- <command...>

  --series ID             series name recorded in the log
  --log PATH              new JSON Lines series log (must not exist)
  --runs N                times to run the command (default 1)
  --max-attempts N        attempts per run when a VM pause contaminates one (default 3)
  --pause-threshold-ms N  wall time beyond uptime that marks a pause (default ${DEFAULT_PAUSE_THRESHOLD_MS})
`;

interface Args {
  series: string;
  log: string;
  runs: number;
  maxAttempts: number;
  pauseThresholdMs: number;
  command: string[];
}

function parse(argv: string[]): Args | undefined {
  const split = argv.indexOf('--');
  const flags = split >= 0 ? argv.slice(0, split) : argv;
  const command = split >= 0 ? argv.slice(split + 1) : [];
  const out: Partial<Args> = {
    runs: 1,
    maxAttempts: 3,
    pauseThresholdMs: DEFAULT_PAUSE_THRESHOLD_MS,
  };
  const positive = (value: string | undefined): number | undefined =>
    /^[1-9][0-9]*$/.test(value ?? '') ? Number(value) : undefined;
  for (let i = 0; i < flags.length; i += 1) {
    const value = flags[i + 1];
    switch (flags[i]) {
      case '--series':
        out.series = value;
        break;
      case '--log':
        out.log = value;
        break;
      case '--runs':
        out.runs = positive(value);
        break;
      case '--max-attempts':
        out.maxAttempts = positive(value);
        break;
      case '--pause-threshold-ms':
        out.pauseThresholdMs = positive(value);
        break;
      default:
        return undefined;
    }
    i += 1;
  }
  if (!out.series || !out.log || !out.runs || !out.maxAttempts || !out.pauseThresholdMs) {
    return undefined;
  }
  if (command.length === 0) {
    return undefined;
  }
  return { ...(out as Args), command };
}

function runCommand(
  command: string[],
  cwd: string,
  seriesToken: string,
  signal?: AbortSignal,
): Promise<number> {
  return new Promise((resolve) => {
    const cmd = resolveCommand(command[0]!);
    const child = spawn(cmd, command.slice(1), {
      cwd,
      env: { ...process.env, [MEASUREMENT_SERIES_ENV]: seriesToken },
      stdio: 'inherit',
      detached: process.platform !== 'win32',
      shell: process.platform === 'win32' && /\.cmd$/i.test(cmd),
      windowsHide: true,
    });
    const stop = (): void => {
      if (child.pid === undefined) {
        return;
      }
      try {
        if (process.platform === 'win32') {
          spawn('taskkill', ['/pid', String(child.pid), '/T', '/F']);
        } else {
          process.kill(-child.pid, 'SIGTERM');
        }
      } catch {
        // Already gone.
      }
    };
    signal?.addEventListener('abort', stop, { once: true });
    child.on('error', () => resolve(127));
    child.on('exit', (code) => {
      signal?.removeEventListener('abort', stop);
      resolve(code ?? 1);
    });
  });
}

export async function main(
  argv: string[],
  repoRoot = process.cwd(),
  signal?: AbortSignal,
): Promise<number> {
  if (argv.includes('--help') || argv.includes('-h')) {
    process.stdout.write(USAGE);
    return 0;
  }
  const args = parse(argv);
  if (!args) {
    process.stderr.write(USAGE);
    return 2;
  }
  const finals: RunRecord[] = [];
  let attempts = 0;
  try {
    await withMeasurementSeries(
      {
        series: args.series,
        logPath: path.resolve(repoRoot, args.log),
        pauseThresholdMs: args.pauseThresholdMs,
        signal,
        onWait: (message) => process.stderr.write(`swarm:measure ${message}\n`),
      },
      async (series) => {
        for (let run = 1; run <= args.runs && !signal?.aborted; run += 1) {
          const { record } = await series.runClean(
            `run ${run}`,
            () => runCommand(args.command, repoRoot, series.token, signal),
            { maxAttempts: args.maxAttempts, ok: (code) => code === 0 },
          );
          attempts += record.attempt;
          finals.push(record);
          if (record.contaminated) {
            process.stderr.write(`swarm:measure run ${run}: ${record.reasons.join('; ')}\n`);
          }
        }
      },
    );
  } catch (err) {
    process.stderr.write(`${err instanceof Error ? err.message : 'series failed to start'}\n`);
    return 2;
  }
  const failed = finals.filter((record) => !record.ok).length;
  const contaminated = finals.filter((record) => record.contaminated).length;
  process.stdout.write(
    `${JSON.stringify({
      command: 'swarm:measure',
      series: args.series,
      log: args.log,
      runs: finals.length,
      attempts,
      failed,
      contaminated,
    })}\n`,
  );
  return failed === 0 && contaminated === 0 && finals.length === args.runs ? 0 : 1;
}

if (require.main === module) {
  const controller = new AbortController();
  for (const sig of ['SIGINT', 'SIGTERM'] as const) {
    process.once(sig, () => controller.abort());
  }
  void main(process.argv.slice(2), process.cwd(), controller.signal).then((code) => {
    process.exitCode = code;
  });
}
