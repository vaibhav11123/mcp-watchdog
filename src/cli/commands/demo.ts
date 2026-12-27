import { runDemo } from '../../demo/runDemo';
import { parseFlags } from '../flags';
import type { CliCommand, CommandContext, CommandResult } from './types';

const USAGE = `Usage: $0 demo [--json|--text]

A safe walkthrough on synthetic servers: see Watchdog diagnose a failure, fix it and
verify the fix, without touching your setup.

Creates a temporary demo project with its own .mcp.json and two synthetic stdio
servers bundled with Watchdog: demo-notes (healthy) and demo-weather (its API key
is blank in the config, so it exits at start). Watchdog then runs its real doctor
and fix --yes against that project: the probe fails, the cause is named, the fix
supplies the key from the demo's own shell environment in memory (never written to
the config) and the re-probe verifies it. Every result is labelled a simulation.

The demo never reads or writes your MCP configs, your home directory or your keys,
and uses no network. The synthetic key is random and never printed.

No --approve needed: approval guards commands from configs you wrote. The demo
starts only its own bundled synthetic servers, from the temporary directory it just
created, and nothing else.

When it finishes, fails or is interrupted (Ctrl-C), Watchdog stops every server it
started and deletes the temporary directory.

Exit codes: 0 the failure was diagnosed, fixed and verified, and cleanup finished;
1 it was not; 2 usage or internal error; 130 interrupted (after cleanup).
`;

async function runDemoCommand(ctx: CommandContext): Promise<CommandResult> {
  parseFlags(ctx.argv, {}, 'demo');
  return runDemo({
    version: ctx.version,
    invocation: ctx.invocation,
    now: ctx.io.now,
    handleSignals: true,
    onInterrupt: () =>
      ctx.io.stderr(
        'Demo interrupted: stopped its synthetic servers and removed its temporary directory.\n',
      ),
  });
}

export const demoCommand: CliCommand = {
  name: 'demo',
  summary: 'See a diagnosis and a verified fix on synthetic servers (touches nothing of yours)',
  usage: USAGE,
  run: runDemoCommand,
};
