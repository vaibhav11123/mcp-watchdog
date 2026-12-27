import { document } from '../contract';
import { parseFlags } from '../flags';
import { runCliRate } from '../rate';
import type { CliCommand, CommandContext, CommandResult } from './types';

const USAGE = `Usage: $0 rate

Stars the repository with the GitHub CLI when you are signed in (otherwise opens
the repository page), then opens one store listing. It never posts a review.
`;

async function runRate(ctx: CommandContext): Promise<CommandResult> {
  parseFlags(ctx.argv, {}, 'rate');
  const result = await runCliRate();
  const doc = document(
    {
      command: 'rate',
      version: ctx.version,
      now: ctx.io.now(),
      outcome: 'ok',
      summary: `GitHub: ${result.githubStar.replace(/_/g, ' ')}. Store listing ${result.store.opened ? 'opened' : 'not opened'}: ${result.store.url}`,
      checked: result.note,
    },
    { ...result },
  );
  return { exitCode: doc.exitCode, document: doc };
}

export const rateCommand: CliCommand = {
  name: 'rate',
  summary: 'Star the repository with gh and open one store listing',
  usage: USAGE,
  run: runRate,
};
