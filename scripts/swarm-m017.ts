#!/usr/bin/env node
/**
 * M017 effectiveness pilot runner.
 *
 *   npx tsx scripts/swarm-m017.ts
 *   npx tsx scripts/swarm-m017.ts --check
 */
import { checkM017, runPilotM017 } from '../packages/reliability-bench/src/swarm/pilotM017';

export async function main(argv: string[], repoRoot = process.cwd()): Promise<number> {
  try {
    if (argv.includes('--check')) {
      checkM017(repoRoot);
      process.stdout.write(`${JSON.stringify({ command: 'swarm:m017', check: true, ok: true })}\n`);
      return 0;
    }
    const summary = await runPilotM017(repoRoot);
    process.stdout.write(
      `${JSON.stringify({ counts: summary.counts, label: summary.label }, null, 2)}\n`,
    );
    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : 'M017 effectiveness pilot failed';
    process.stderr.write(`${message}\n`);
    return 1;
  }
}

if (require.main === module) {
  void main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
