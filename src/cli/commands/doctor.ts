import { document } from '../contract';
import { lastValue, parseFlags } from '../flags';
import {
  checkServers,
  checkedText,
  configFindings,
  configProblemCount,
  dualTruthOf,
  hostKey,
  hostSessionFinding,
  hostsLabel,
  layerFindings,
  probeFindings,
  skippedFinding,
} from '../serverCheck';
import type { CliCommand, CommandContext, CommandResult } from './types';

export const DOCTOR_USAGE = (
  name: string,
): string => `Usage: $0 ${name} [--approve <name,...|all>] [--host <host>] [--cwd <dir>] [--json|--text]

Checks each configured MCP server with Watchdog's own connection: starts stdio
servers, connects to remote URLs, pings them and lists their tools. Names the
likely cause of each failure.

Reads the MCP config of Cursor, VS Code (and Copilot CLI), Windsurf, Claude Code,
Claude Desktop, Codex CLI and Gemini CLI: user files under your home folder and
project files under --cwd. Within a host the more specific file wins a server
name (local over project over user), and each server reports the file it came
from and the definitions it overrode. A server defined the same way in two hosts
is checked once; different definitions are checked as <name>@<host>.

Starting servers needs approval. On a terminal Watchdog lists the servers and
asks. Otherwise pass --approve (or set MCP_WATCHDOG_APPROVE); without it Watchdog
lists what it would start and exits 4 without starting anything.

Watchdog's result is its own probe. It never claims a host's own session is
healthy: that stays unknown.

Options
  --approve <list>  Servers Watchdog may start: names separated by commas, or all
  --host <host>     Whose config to read: auto (default: every host with a config
                    file), cursor, vscode, windsurf, claude-code, claude-desktop,
                    codex or gemini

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
  const failedReports = check.reports.filter((r) => r.state !== 'healthy');
  const failedNames = failedReports.map((r) => r.name);
  // fix edits Claude Code's .mcp.json, so it is offered for Claude Code servers only.
  const fixable = failedReports
    .filter((r) => r.origin?.host === 'claude-code')
    .map((r) => r.origin!.name);
  const fixCmd = fixable.length ? ctx.cmd('fix', '--approve', fixable.join(',')) : undefined;
  const checkedCount = check.reports.length;
  const unreadable = configProblemCount(check.config);
  const failing = failed > 0 || unreadable > 0;

  let summary: string;
  if (failed > 0) {
    summary = `${failed} of ${checkedCount} checked MCP server${checkedCount === 1 ? '' : 's'} failed Watchdog's probe: ${failedNames.join(', ')}.`;
  } else if (unreadable > 0) {
    summary = `Every checked MCP server answered Watchdog's probe, but ${unreadable} config problem${unreadable === 1 ? '' : 's'} (a file that could not be read, or an entry its host refuses) kept servers from being checked.`;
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
      outcome: failing ? 'failing' : 'ok',
      summary,
      checked: checkedText(check, ctx.io.home, ctx.cwd),
      findings: [
        ...probeFindings(check.reports),
        ...check.skipped.map((n, i) => skippedFinding(n, i)),
        ...configFindings(check.config, ctx.io.home, ctx.cwd),
        ...layerFindings(check.reports),
        hostSessionFinding(check.hosts),
      ],
      nextAction: fixCmd
        ? {
            description:
              'Plan a fix for the failing servers. Planning re-checks them and changes nothing.',
            command: fixCmd,
            requiresApproval: false,
          }
        : failed > 0
          ? {
              description:
                "Open the config file each failing server comes from (servers[].origin.path) and correct the command, URL or credentials Watchdog's finding names.",
              requiresApproval: false,
            }
          : unreadable > 0
            ? {
                description: 'Fix the config file or entry Watchdog names, then run this again.',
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
                  description: `Nothing failed Watchdog's probe. If a tool still fails inside ${hostsLabel(check.hosts)}, restart that server there: its session is separate from Watchdog's check.`,
                  requiresApproval: false,
                },
    },
    {
      ok: !failing,
      scaffold: false,
      command: name,
      host: hostKey(check),
      hosts: check.hosts,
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
      config: check.config,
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
