#!/usr/bin/env node
/**
 * Swarm discover CLI. Importable without the vscode module.
 *
 *   npm run swarm:discover -- --seed <n> --budget <n> --target <file>
 *
 * simulateProtocolTrace results stay labelled as simulation.
 */
import { runDiscover, writeCommandResult } from '../packages/reliability-bench/src/swarm/commands';

export function main(argv: string[], repoRoot = process.cwd()): number {
  return writeCommandResult(runDiscover(argv, repoRoot));
}

if (require.main === module) {
  process.exitCode = main(process.argv.slice(2));
}
