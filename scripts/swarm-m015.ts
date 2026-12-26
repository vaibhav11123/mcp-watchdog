#!/usr/bin/env node
/**
 * M015 intervention runner.
 *
 *   npx tsx scripts/swarm-m015.ts
 *   npx tsx scripts/swarm-m015.ts --check
 */
import { checkM015, interveneM015 } from '../packages/reliability-bench/src/swarm/interveneM015';

export async function main(argv: string[], repoRoot = process.cwd()): Promise<number> {
  try {
    if (argv.includes('--check')) {
      checkM015(repoRoot);
      process.stdout.write(`${JSON.stringify({ command: 'swarm:m015', check: true, ok: true })}\n`);
      return 0;
    }
    const summary = await interveneM015(repoRoot);
    process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : 'M015 intervention failed';
    process.stderr.write(`${message}\n`);
    return 1;
  }
}

if (require.main === module) {
  void main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
