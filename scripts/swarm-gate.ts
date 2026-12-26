#!/usr/bin/env node
/**
 * Swarm factory completion gate.
 *
 *   npm run swarm:gate -- --id <work-order>
 *   npm run swarm:gate -- --all
 *
 * Exit codes:
 *   0 every predicate for that gate passed
 *   1 measured and outside the gate
 *   2 the gate spec, artifacts, or arguments were unusable
 *
 * Every command predicate runs with a timeout (10 min unless the predicate sets
 * timeoutMs). SIGINT or SIGTERM cancels running commands with their process tree.
 */
import path from 'node:path';
import { runSwarmGate } from '../packages/reliability-bench/src/swarm/gate';

const USAGE = `MCP Watchdog swarm factory gate

  npm run swarm:gate -- --id <work-order>
  npm run swarm:gate -- --all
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
  return runSwarmGate(argv, { repoRoot: path.resolve(repoRoot), writeResults: true, signal });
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
