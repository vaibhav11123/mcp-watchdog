#!/usr/bin/env node
/**
 * M018 report generator CLI. Importable without the vscode module.
 *
 *   npm run swarm:report -- --write   (generate the report, summary, figures, views, witnesses)
 *   npm run swarm:report              (regenerate in memory and compare with the stored files)
 */
import { checkM018, writeM018 } from '../packages/reliability-bench/src/swarm/reportM018';
import { loadDefaultInput } from './swarm-verify';

export function main(argv: string[], repoRoot = process.cwd()): number {
  try {
    const write = argv.includes('--write');
    const files = write
      ? writeM018(repoRoot, loadDefaultInput)
      : checkM018(repoRoot, loadDefaultInput);
    process.stdout.write(
      `${JSON.stringify({ command: 'swarm:report', write, check: !write, ok: true, files })}\n`,
    );
    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : 'swarm report failed closed';
    process.stderr.write(`${message}\n`);
    return 1;
  }
}

if (require.main === module) {
  process.exitCode = main(process.argv.slice(2));
}
