#!/usr/bin/env node
/**
 * M024 live-route probe runner.
 *
 *   npx tsx scripts/swarm-m024.ts
 *   npx tsx scripts/swarm-m024.ts --check
 */
import {
  checkM024,
  runLiveRoutesM024,
} from '../packages/reliability-bench/src/swarm/liveRoutesM024';

export async function main(argv: string[], repoRoot = process.cwd()): Promise<number> {
  try {
    if (argv.includes('--check')) {
      checkM024(repoRoot);
      process.stdout.write(`${JSON.stringify({ command: 'swarm:m024', check: true, ok: true })}\n`);
      return 0;
    }
    const summary = await runLiveRoutesM024(repoRoot);
    const groq = summary.groq as { status?: string };
    const openrouter = summary.openrouter as { status?: string; pinnedFreeId?: string };
    const geminiApi = summary.geminiApi as { status?: string };
    const ollama = summary.ollama as { status?: string };
    process.stdout.write(
      `${JSON.stringify(
        {
          command: 'swarm:m024',
          groq: groq.status,
          openrouter: openrouter.status,
          pinnedFreeId: openrouter.pinnedFreeId,
          geminiApi: geminiApi.status,
          ollama: ollama.status,
        },
        null,
        2,
      )}\n`,
    );
    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : 'M024 live-route probe failed';
    process.stderr.write(`${message}\n`);
    return 1;
  }
}

if (require.main === module) {
  void main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
