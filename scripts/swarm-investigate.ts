#!/usr/bin/env node
/**
 * Swarm investigate CLI. Importable without the vscode module.
 *
 *   npm run swarm:investigate
 */
import {
  runInvestigate,
  writeCommandResult,
} from '../packages/reliability-bench/src/swarm/commands';

export function main(argv: string[], repoRoot = process.cwd()): number {
  return writeCommandResult(runInvestigate(argv, repoRoot));
}

if (require.main === module) {
  process.exitCode = main(process.argv.slice(2));
}
