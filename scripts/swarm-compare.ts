#!/usr/bin/env node
/**
 * Swarm compare CLI. Importable without the vscode module.
 *
 *   npm run swarm:compare -- --baseline baseline.json --candidate candidate.json
 */
import { runCompare, writeCommandResult } from '../packages/reliability-bench/src/swarm/commands';

export function main(argv: string[], repoRoot = process.cwd()): number {
  return writeCommandResult(runCompare(argv, repoRoot));
}

if (require.main === module) {
  process.exitCode = main(process.argv.slice(2));
}
