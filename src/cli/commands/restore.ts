import { document, finding } from '../contract';
import { UsageError, lastValue, parseFlags } from '../flags';
import { restoreMcpJsonFromBackup } from '../restore';
import type { CliCommand, CommandContext, CommandResult } from './types';

const USAGE = `Usage: $0 restore --from <backup> [--cwd <dir>]

Puts <cwd>/.mcp.json back from a backup that fix --yes wrote under
.mcp-watchdog/backups/. Refuses any path outside that folder.

Exit codes: 0 restored, 1 the backup was refused or missing, 2 usage error.
`;

async function runRestore(ctx: CommandContext): Promise<CommandResult> {
  const flags = parseFlags(ctx.argv, { values: { '--from': 'from' } }, 'restore');
  const from = lastValue(flags, 'from');
  if (!from) {
    throw new UsageError('restore needs --from <backup under .mcp-watchdog/backups/>', {
      next: ['restore', '--from', '.mcp-watchdog/backups/<file>'],
    });
  }
  const base = { command: 'restore', version: ctx.version, now: ctx.io.now() };
  const legacy = { dualTruth: { watchdog: 'unknown', host: 'unknown' }, hostConnection: 'unknown' };
  const recheck = {
    description:
      'Re-check the servers. Watchdog lists what it would start and asks before starting anything.',
    command: ctx.cmd('doctor'),
    requiresApproval: true,
  };
  const restored = restoreMcpJsonFromBackup(ctx.cwd, from);
  if (!restored.ok) {
    const doc = document(
      {
        ...base,
        outcome: 'failing',
        summary: `Not restored: ${restored.reason}.`,
        checked: `The backup path ${from}; .mcp.json was not changed.`,
        findings: [
          finding({
            id: 'restore',
            subject: from,
            severity: 'fail',
            statement: `Not restored: ${restored.reason}.`,
            basis: 'observed',
            evidence: ['/reason'],
            source: 'backup_file',
          }),
        ],
        nextAction: {
          description: 'Pick a file from .mcp-watchdog/backups/ in this project.',
          command: ctx.cmd('restore', '--from', '.mcp-watchdog/backups/<file>'),
          requiresApproval: false,
        },
      },
      {
        ok: false,
        command: 'restore',
        reason: restored.reason,
        ...legacy,
        next: ctx.cmd('doctor'),
      },
    );
    return { exitCode: doc.exitCode, document: doc };
  }
  const doc = document(
    {
      ...base,
      outcome: 'ok',
      summary: `Restored ${restored.to} from ${restored.from}.`,
      checked: 'The backup file and .mcp.json; no server was started.',
      findings: [
        finding({
          id: 'restore',
          subject: '.mcp.json',
          severity: 'pass',
          statement: `.mcp.json now matches the backup ${restored.from}.`,
          basis: 'observed',
          evidence: ['/from', '/to'],
          source: 'backup_file',
        }),
      ],
      nextAction: recheck,
    },
    {
      ok: true,
      command: 'restore',
      from: restored.from,
      to: restored.to,
      ...legacy,
      next: ctx.cmd('doctor'),
    },
  );
  return { exitCode: doc.exitCode, document: doc };
}

export const restoreCommand: CliCommand = {
  name: 'restore',
  summary: 'Put .mcp.json back from a backup that fix --yes made',
  usage: USAGE,
  valueFlags: ['--from'],
  run: runRestore,
};
