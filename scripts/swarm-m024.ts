#!/usr/bin/env node
/**
 * M024 live-route probe runner.
 *
 *   npx tsx scripts/swarm-m024.ts
 *   npx tsx scripts/swarm-m024.ts --check
 *   npx tsx scripts/swarm-m024.ts --route gemini   (rerun one route; keep the others)
 */
import {
  checkM024,
  parseM024Routes,
  runLiveRoutesM024,
  type M024Route,
} from '../packages/reliability-bench/src/swarm/liveRoutesM024';

function routeArg(argv: string[]): M024Route[] | undefined {
  const index = argv.findIndex((arg) => arg === '--route' || arg.startsWith('--route='));
  if (index === -1) {
    return undefined;
  }
  const arg = argv[index];
  const value = arg.startsWith('--route=') ? arg.slice('--route='.length) : argv[index + 1];
  if (value === undefined || value === '' || value.startsWith('--')) {
    throw new Error('--route needs groq, openrouter, gemini, or ollama');
  }
  return parseM024Routes(value);
}

export async function main(argv: string[], repoRoot = process.cwd()): Promise<number> {
  try {
    if (argv.includes('--check')) {
      checkM024(repoRoot);
      process.stdout.write(`${JSON.stringify({ command: 'swarm:m024', check: true, ok: true })}\n`);
      return 0;
    }
    const summary = await runLiveRoutesM024(repoRoot, { routes: routeArg(argv) });
    const groq = summary.groq as { status?: string };
    const openrouter = summary.openrouter as {
      status?: string;
      answeredBy?: string | null;
      attempts?: { model?: string; httpStatus?: number | null; toolCallReturned?: boolean }[];
    };
    const geminiApi = summary.geminiApi as {
      status?: string;
      httpStatus?: number | null;
      toolCallReturned?: boolean;
    };
    const ollama = summary.ollama as { status?: string };
    process.stdout.write(
      `${JSON.stringify(
        {
          command: 'swarm:m024',
          groq: groq.status,
          openrouter: openrouter.status,
          openrouterAnsweredBy: openrouter.answeredBy,
          openrouterAttempts: (openrouter.attempts ?? []).map((attempt) => ({
            model: attempt.model,
            httpStatus: attempt.httpStatus,
            toolCallReturned: attempt.toolCallReturned,
          })),
          geminiApi: geminiApi.status,
          geminiHttpStatus: geminiApi.httpStatus,
          geminiToolCallReturned: geminiApi.toolCallReturned,
          rerunRoutes: summary.rerunRoutes,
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
