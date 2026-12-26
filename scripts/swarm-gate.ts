#!/usr/bin/env node
/**
 * Swarm factory completion gate.
 *
 *   npm run swarm:gate -- --id <work-order>
 *   npm run swarm:gate -- --all
 *   npm run ea:gate -- --id <work-order>   (effective-access spec, always fresh)
 *
 * Exit codes:
 *   0 every predicate for that gate passed
 *   1 measured and outside the gate
 *   2 the gate spec, artifacts, or arguments were unusable
 *
 * Passing command predicates are memoized by input hash under .factory-cache/;
 * --fresh bypasses the memo and --audit-cache checks it against a fresh run.
 *
 * Every command predicate runs with a timeout (10 min unless the predicate sets
 * timeoutMs). SIGINT or SIGTERM cancels running commands with their process tree.
 */
import path from 'node:path';
import { runSwarmGate } from '../packages/reliability-bench/src/swarm/gate';

const USAGE = `MCP Watchdog swarm factory gate

  npm run swarm:gate -- --id <work-order> [--fresh] [--jobs N]
  npm run swarm:gate -- --all [--fresh | --audit-cache] [--jobs N]
  npm run ea:gate -- --id <work-order> | --all [--jobs N]

  Passing command predicates are reused when their input hash is unchanged.
  --fresh         run every command (CI and freshOnly gates always do)
  --audit-cache   run fresh and fail, clearing the cache, if a stored pass disagrees
  --jobs N        command slots (default: one per CPU; 1 runs commands one at a time)
  --spec <path>   evaluate another gate spec; a spec marked freshOnly never uses the cache

  Commands wait while a measurement series (npm run swarm:measure) holds the machine.
`;

export async function main(
  argv: string[],
  repoRoot = process.cwd(),
  signal?: AbortSignal,
): Promise<number> {
  if (argv.includes('--help') || argv.includes('-h')) {
    process.stdout.write(USAGE);
    return 0;
  }
  return runSwarmGate(argv, {
    repoRoot: path.resolve(repoRoot),
    writeResults: true,
    signal,
    report: (line) => process.stderr.write(`${line}\n`),
  });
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
