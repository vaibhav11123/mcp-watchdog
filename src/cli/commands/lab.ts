import { document, finding } from '../contract';
import { UsageError, parseFlags } from '../flags';
import { LAB_ENTRIES, resolveLab } from '../labReproduce';
import type { CliCommand, CommandContext, CommandResult } from './types';

const USAGE = `Usage: $0 lab reproduce <id>

Prints the commands that rerun a published demonstration. Watchdog never runs
them: they need a repository checkout and, for some, pinned host CLIs.

Demonstrations
${LAB_ENTRIES.map((e) => `  ${e.id.padEnd(17)}${e.title}`).join('\n')}

Exit codes: 0 resolved, 2 unknown id or usage error.
`;

async function runLab(ctx: CommandContext): Promise<CommandResult> {
  const { positionals } = parseFlags(ctx.argv, { maxPositionals: 2 }, 'lab');
  if (positionals[0] !== 'reproduce') {
    throw new UsageError('lab needs a subcommand: lab reproduce <id>', {
      next: ['lab', 'reproduce', 'harness'],
    });
  }
  const resolved = resolveLab(positionals[1], ctx.cwd);
  if (!resolved.ok) {
    throw new UsageError(
      `${resolved.message}. Available: ${resolved.available.map((a) => a.id).join(', ')}`,
      { helpFor: 'lab' },
    );
  }
  const commands = resolved.commands ?? [];
  const doc = document(
    {
      command: 'lab reproduce',
      version: ctx.version,
      now: ctx.io.now(),
      outcome: 'ok',
      summary: `${resolved.title}: ${commands.length} commands to rerun it. Watchdog does not run them.`,
      checked: resolved.checkout
        ? `This checkout (${resolved.checkout}).`
        : 'No checkout here, so the commands start with a clone.',
      findings: [
        finding({
          id: `lab:${resolved.id}`,
          subject: resolved.id!,
          severity: 'info',
          statement: `Needs: ${resolved.needs}.`,
          basis: 'observed',
          evidence: ['/needs', '/commands'],
          source: 'lab_catalog',
        }),
      ],
      nextAction: {
        description: 'Run these commands yourself, in order, from a shell.',
        command: commands.join(' && '),
        requiresApproval: true,
      },
    },
    { ...resolved },
  );
  const details = [
    'Commands',
    ...commands.map((c) => `  ${c}`),
    ...(resolved.note ? ['', resolved.note] : []),
  ].join('\n');
  return { exitCode: doc.exitCode, document: doc, details };
}

export const labCommand: CliCommand = {
  name: 'lab',
  summary: 'Print the commands that rerun a published demonstration',
  usage: USAGE,
  run: runLab,
};
