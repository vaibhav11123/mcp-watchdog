#!/usr/bin/env node
/**
 * Swarm replay CLI. Importable without the vscode module.
 *
 *   npm run swarm:replay -- --schedule <file>
 */
import { runReplay, writeCommandResult } from '../packages/reliability-bench/src/swarm/commands';

export async function main(argv: string[], repoRoot = process.cwd()): Promise<number> {
  return writeCommandResult(await runReplay(argv, repoRoot));
}

if (require.main === module) {
  void main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
