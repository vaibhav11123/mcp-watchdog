#!/usr/bin/env node
/**
 * Swarm replay CLI. Importable without the vscode module.
 *
 *   npm run swarm:replay -- --schedule <file>
 */
import { runReplay, writeCommandResult } from '../packages/reliability-bench/src/swarm/commands';

export function main(argv: string[], repoRoot = process.cwd()): number {
  return writeCommandResult(runReplay(argv, repoRoot));
}

if (require.main === module) {
  process.exitCode = main(process.argv.slice(2));
}
