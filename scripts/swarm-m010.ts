#!/usr/bin/env node
/**
 * M010 field-study split runner.
 *
 *   npx tsx scripts/swarm-m010.ts
 *   npx tsx scripts/swarm-m010.ts --check
 */
import {
  checkM010,
  runFieldStudyM010,
} from '../packages/reliability-bench/src/swarm/fieldStudyM010';

export async function main(argv: string[], repoRoot = process.cwd()): Promise<number> {
  try {
    if (argv.includes('--check')) {
      checkM010(repoRoot);
      process.stdout.write(`${JSON.stringify({ command: 'swarm:m010', check: true, ok: true })}\n`);
      return 0;
    }
    const summary = await runFieldStudyM010(repoRoot);
    process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : 'M010 field-study split failed';
    process.stderr.write(`${message}\n`);
    return 1;
  }
}

if (require.main === module) {
  void main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
