import * as path from 'path';
import { checkReport } from '../../../packages/core/src/report';
import { document, finding } from '../contract';
import { UsageError, lastValue, parseFlags } from '../flags';
import { REPORT_USAGE } from '../investigate';
import type { CliCommand, CommandContext, CommandResult } from './types';

async function runReport(ctx: CommandContext): Promise<CommandResult> {
  const flags = parseFlags(ctx.argv, { values: { '--check': 'check' } }, 'report');
  const target = lastValue(flags, 'check');
  if (!target) {
    throw new UsageError('report needs --check <dir>', {
      next: ['report', '--check', 'watchdog-report'],
    });
  }
  const dir = path.resolve(ctx.cwd, target);
  const result = checkReport(dir);
  const doc = document(
    {
      command: 'report',
      version: ctx.version,
      now: ctx.io.now(),
      outcome: result.ok ? 'ok' : 'failing',
      summary: result.ok
        ? `Every file in ${dir} matches its manifest.json.`
        : `${result.problems.length} file${result.problems.length === 1 ? '' : 's'} in ${dir} do not match manifest.json.`,
      checked: `The report folder ${dir}: each file's presence, size and sha256 against manifest.json.`,
      findings: result.ok
        ? [
            finding({
              id: 'manifest',
              subject: path.basename(dir),
              severity: 'pass',
              statement: 'Every listed file is present with the recorded size and sha256.',
              basis: 'observed',
              evidence: ['/problems'],
              source: 'report_manifest',
            }),
          ]
        : result.problems.map((p, i) =>
            finding({
              id: `manifest:${p.file}`,
              subject: p.file,
              severity: 'fail',
              statement: `${p.file}: ${p.problem}`,
              basis: 'observed',
              evidence: [`/problems/${i}`],
              source: 'report_manifest',
            }),
          ),
      nextAction: result.ok
        ? null
        : {
            description:
              'The folder changed after it was written. Write it again from the recordings.',
            command: ctx.cmd('investigate', '--log', '<recording.jsonl>', '--report', target),
            requiresApproval: false,
          },
    },
    { command: 'report', dir, ...result },
  );
  return { exitCode: doc.exitCode, document: doc };
}

export const reportCommand: CliCommand = {
  name: 'report',
  summary: 'Check a written watchdog-report/ folder against its manifest',
  usage: REPORT_USAGE,
  valueFlags: ['--check'],
  run: runReport,
};
