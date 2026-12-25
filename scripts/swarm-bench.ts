#!/usr/bin/env node
/**
 * Swarm bench CLI. Importable without the vscode module.
 *
 *   npm run swarm:bench -- --manifest <file>
 */
import { runBench, writeCommandResult } from '../packages/reliability-bench/src/swarm/commands';

export function main(argv: string[], repoRoot = process.cwd()): number {
  return writeCommandResult(runBench(argv, repoRoot));
}

if (require.main === module) {
  process.exitCode = main(process.argv.slice(2));
}
