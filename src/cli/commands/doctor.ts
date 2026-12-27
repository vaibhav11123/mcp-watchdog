import { document } from '../contract';
import { lastValue, parseFlags } from '../flags';
import {
  checkServers,
  checkedText,
  dualTruthOf,
  hostSessionFinding,
  probeFindings,
  skippedFinding,
} from '../serverCheck';
import type { CliCommand, CommandContext, CommandResult } from './types';

export const DOCTOR_USAGE = (
  name: string,
): string => `Usage: $0 ${name} [--approve <name,...|all>] [--host auto|claude-code] [--cwd <dir>] [--json|--text]

Checks each configured MCP server with Watchdog's own connection: starts stdio
servers, connects to remote URLs, pings them and lists their tools. Names the
likely cause of each failure. Reads Claude Code configs (~/.claude.json, then
<cwd>/.mcp.json; the project wins).

Starting servers needs approval. On a terminal Watchdog lists the servers and
asks. Otherwise pass --approve (or set MCP_WATCHDOG_APPROVE); without it Watchdog
lists what it would start and exits 4 without starting anything.

Watchdog's result is its own probe. It never claims Claude Code's own session
is healthy: that stays unknown.

Options
  --approve <list>  Servers Watchdog may start: names separated by commas, or all
  --host <host>     Which host's config to read (default auto: Claude Code)

Exit codes: 0 every checked server answered, 1 a server failed or no config,
2 usage error, 4 approval needed.
`;

export async function runDoctor(ctx: CommandContext, name: string): Promise<CommandResult> {
  const flags = parseFlags(
    ctx.argv,
    { values: { '--host': 'host', '--approve': 'approve' } },
    name,
  );
  const step = await checkServers(ctx, name, {
    host: lastValue(flags, 'host') ?? 'auto',
    approve: flags.values.get('approve') ?? [],
  });
  if (step.kind === 'stopped') return step.result;
  const check = step.check;
  const { failed, dualTruth } = dualTruthOf(check);
  const failedNames = check.reports.filter((r) => r.state !== 'healthy').map((r) => r.name);
  const fixCmd = failedNames.length
    ? ctx.cmd('fix', '--approve', failedNames.join(','))
    : undefined;
  const checkedCount = check.reports.length;

  let summary: string;
  if (failed > 0) {
    summary = `${failed} of ${checkedCount} checked MCP server${checkedCount === 1 ? '' : 's'} failed Watchdog's probe: ${failedNames.join(', ')}.`;
  } else if (check.skipped.length > 0) {
    summary = `${checkedCount} of ${check.configured.length} MCP servers checked, and each answered Watchdog's probe. ${check.skipped.length} not approved, so not checked.`;
  } else {
    summary = `All ${checkedCount} configured MCP server${checkedCount === 1 ? '' : 's'} answered Watchdog's probe.`;
  }

  const doc = document(
    {
      command: name,
      version: ctx.version,
      now: ctx.io.now(),
      outcome: failed > 0 ? 'failing' : 'ok',
      summary,
      checked: checkedText(check, ctx.io.home, ctx.cwd),
      findings: [
        ...probeFindings(check.reports),
        ...check.skipped.map((n, i) => skippedFinding(n, i)),
        hostSessionFinding(),
      ],
      nextAction: fixCmd
        ? {
            description:
              'Plan a fix for the failing servers. Planning re-checks them and changes nothing.',
            command: fixCmd,
            requiresApproval: false,
          }
        : check.skipped.length
          ? {
              description:
                'Servers that were not approved stay unchecked. Ask the user before checking them too.',
              command: ctx.cmd(name, '--approve', check.skipped.join(',')),
              requiresApproval: true,
            }
          : {
              description:
                "Nothing failed Watchdog's probe. If a tool still fails inside Claude Code, restart that server from Claude Code: its session is separate from Watchdog's check.",
              requiresApproval: false,
            },
    },
    {
      ok: failed === 0,
      scaffold: false,
      command: name,
      host: 'claude-code',
      cwd: ctx.cwd,
      sources: check.sources,
      serverCount: check.configured.length,
      checkedCount,
      failedCount: failed,
      hostConnection: 'unknown',
      dualTruth,
      servers: check.reports,
      ...(check.skipped.length
        ? { skipped: check.skipped.map((n) => ({ name: n, reason: 'not_approved' })) }
        : {}),
      next: fixCmd,
    },
  );
  return { exitCode: doc.exitCode, document: doc };
}

export const doctorCommand: CliCommand = {
  name: 'doctor',
  summary: "Check each configured MCP server with Watchdog's own connection (default command)",
  usage: DOCTOR_USAGE('doctor'),
  valueFlags: ['--host', '--approve'],
  run: (ctx) => runDoctor(ctx, 'doctor'),
};
