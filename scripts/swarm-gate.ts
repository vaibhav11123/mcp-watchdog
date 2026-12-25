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
 */
import path from 'node:path';
import { runSwarmGate } from '../packages/reliability-bench/src/swarm/gate';

const USAGE = `MCP Watchdog swarm factory gate

  npm run swarm:gate -- --id <work-order>
  npm run swarm:gate -- --all
`;

export function main(argv: string[], repoRoot = process.cwd()): number {
  if (argv.includes('--help') || argv.includes('-h')) {
    process.stdout.write(USAGE);
    return 0;
  }
  return runSwarmGate(argv, { repoRoot: path.resolve(repoRoot), writeResults: true });
}

if (require.main === module) {
  const code = main(process.argv.slice(2));
  process.exitCode = code;
}
