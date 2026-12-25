#!/usr/bin/env node
/**
 * Investigation A runner.
 *
 *   npx tsx scripts/swarm-inva.ts
 *   npx tsx scripts/swarm-inva.ts --check
 */
import {
  checkInvestigationA,
  investigateA,
} from '../packages/reliability-bench/src/swarm/investigateA';

export async function main(argv: string[], repoRoot = process.cwd()): Promise<number> {
  try {
    if (argv.includes('--check')) {
      checkInvestigationA(repoRoot);
      process.stdout.write(`${JSON.stringify({ command: 'swarm:inva', check: true, ok: true })}\n`);
      return 0;
    }
    const summary = await investigateA(repoRoot);
    process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : 'investigation A failed';
    process.stderr.write(`${message}\n`);
    return 1;
  }
}

if (require.main === module) {
  void main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
