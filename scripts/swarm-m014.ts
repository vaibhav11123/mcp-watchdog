#!/usr/bin/env node
/**
 * M014 discovery runner.
 *
 *   npx tsx scripts/swarm-m014.ts
 *   npx tsx scripts/swarm-m014.ts --check
 */
import { checkM014, discoverM014 } from '../packages/reliability-bench/src/swarm/discoverM014';

export async function main(argv: string[], repoRoot = process.cwd()): Promise<number> {
  try {
    if (argv.includes('--check')) {
      checkM014(repoRoot);
      process.stdout.write(`${JSON.stringify({ command: 'swarm:m014', check: true, ok: true })}\n`);
      return 0;
    }
    const summary = await discoverM014(repoRoot);
    process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : 'M014 discovery failed';
    process.stderr.write(`${message}\n`);
    return 1;
  }
}

if (require.main === module) {
  void main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
