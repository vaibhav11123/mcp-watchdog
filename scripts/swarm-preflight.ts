#!/usr/bin/env node
/**
 * Swarm preflight CLI. Importable without the vscode module.
 *
 *   npm run swarm:preflight
 *
 * A Node 22 launch of a Node 24 reference server is unsupported.
 */
import { runPreflight, writeCommandResult } from '../packages/reliability-bench/src/swarm/commands';

export function main(argv: string[], repoRoot = process.cwd()): number {
  return writeCommandResult(runPreflight(argv, repoRoot));
}

if (require.main === module) {
  process.exitCode = main(process.argv.slice(2));
}
