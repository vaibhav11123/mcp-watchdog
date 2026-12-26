#!/usr/bin/env node
/**
 * Investigation B runner.
 *
 *   npx tsx scripts/swarm-invb.ts
 *   npx tsx scripts/swarm-invb.ts --check
 */
import {
  checkInvestigationB,
  investigateB,
} from '../packages/reliability-bench/src/swarm/investigateB';

export async function main(argv: string[], repoRoot = process.cwd()): Promise<number> {
  try {
    if (argv.includes('--check')) {
      checkInvestigationB(repoRoot);
      process.stdout.write(`${JSON.stringify({ command: 'swarm:invb', check: true, ok: true })}\n`);
      return 0;
    }
    const summary = await investigateB(repoRoot);
    process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : 'investigation B failed';
    process.stderr.write(`${message}\n`);
    return 1;
  }
}

if (require.main === module) {
  void main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
