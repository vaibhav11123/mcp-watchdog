#!/usr/bin/env node
/**
 * Print a host binary's `--version` as one JSON line, for `commandJsonEquals`
 * gate predicates that must pin the version and not only the exit status.
 *
 *   npx tsx scripts/host-version.ts <binary> [args...]   (args default: --version)
 *
 * Exits with the binary's status (127 when it cannot be started) and prints
 * {"binary": <binary>, "version": <first non-empty stdout line, trimmed>}.
 * Two different tools ship an `acyclic` binary, so presence alone is not
 * enough for M016.
 */
import { spawnSync } from 'node:child_process';

export interface HostVersion {
  binary: string;
  version: string | null;
  status: number;
}

export function readHostVersion(
  binary: string,
  args: readonly string[] = ['--version'],
  timeoutMs = 30_000,
): HostVersion {
  const result = spawnSync(binary, [...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: timeoutMs,
  });
  if (result.error || result.status === null) {
    return { binary, version: null, status: 127 };
  }
  const line = result.stdout
    .split(/\r?\n/)
    .map((item) => item.trim())
    .find((item) => item.length > 0);
  return { binary, version: line ?? null, status: result.status };
}

export function main(argv: readonly string[] = process.argv.slice(2)): number {
  const [binary, ...rest] = argv;
  if (binary === undefined) {
    process.stderr.write('usage: npx tsx scripts/host-version.ts <binary> [args...]\n');
    return 2;
  }
  const found = readHostVersion(binary, rest.length > 0 ? rest : ['--version']);
  process.stdout.write(`${JSON.stringify({ binary: found.binary, version: found.version })}\n`);
  return found.status;
}

if (require.main === module) {
  process.exit(main());
}
