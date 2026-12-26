#!/usr/bin/env node
/**
 * Investigation C runner.
 *
 *   npx tsx scripts/swarm-invc.ts
 *   npx tsx scripts/swarm-invc.ts --check
 */
import {
  checkInvestigationC,
  investigateC,
} from '../packages/reliability-bench/src/swarm/investigateC';

export async function main(argv: string[], repoRoot = process.cwd()): Promise<number> {
  try {
    if (argv.includes('--check')) {
      checkInvestigationC(repoRoot);
      process.stdout.write(`${JSON.stringify({ command: 'swarm:invc', check: true, ok: true })}\n`);
      return 0;
    }
    const summary = await investigateC(repoRoot);
    process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : 'investigation C failed';
    process.stderr.write(`${message}\n`);
    return 1;
  }
}

if (require.main === module) {
  void main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
