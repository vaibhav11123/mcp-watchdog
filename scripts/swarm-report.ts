#!/usr/bin/env node
/**
 * Swarm report CLI. Importable without the vscode module.
 *
 *   npm run swarm:report
 */
import { runReport, writeCommandResult } from '../packages/reliability-bench/src/swarm/commands';

export function main(argv: string[], repoRoot = process.cwd()): number {
  return writeCommandResult(runReport(argv, repoRoot));
}

if (require.main === module) {
  process.exitCode = main(process.argv.slice(2));
}
