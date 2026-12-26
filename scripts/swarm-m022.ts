#!/usr/bin/env node
/**
 * M022 regression comparison runner.
 *
 *   npx tsx scripts/swarm-m022.ts
 *   npx tsx scripts/swarm-m022.ts --check
 */
import { checkM022, compareM022 } from '../packages/reliability-bench/src/swarm/compareM022';

export async function main(argv: string[], repoRoot = process.cwd()): Promise<number> {
  try {
    if (argv.includes('--check')) {
      checkM022(repoRoot);
      process.stdout.write(`${JSON.stringify({ command: 'swarm:m022', check: true, ok: true })}\n`);
      return 0;
    }
    const summary = compareM022(repoRoot);
    process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : 'M022 comparison failed';
    process.stderr.write(`${message}\n`);
    return 1;
  }
}

if (require.main === module) {
  void main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
