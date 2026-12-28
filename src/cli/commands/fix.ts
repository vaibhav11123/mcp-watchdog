import { document, finding, type CliFinding } from '../contract';
import { applyFixPlan } from '../fixApply';
import { buildFixPlan, type FixPlanStep } from '../fixPlan';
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

const USAGE = `Usage: $0 fix [--approve <name,...|all>] [--yes] [--cwd <dir>]

fix edits Claude Code configs only (.mcp.json). For a server in another host's
config (Cursor, VS Code, Windsurf, Claude Desktop, Codex CLI, Gemini CLI), fix
says which file to edit, and doctor --host <host> names what to change.

Re-checks the approved servers and plans an allowlisted fix for each failure:
use matching shell env vars in memory (never written to config), add -y to npx,
retry the probe. Planning changes nothing and exits 4 while the plan waits for
approval. On a terminal Watchdog asks before applying.

--yes applies the plan: backs up .mcp.json under .mcp-watchdog/backups/, applies
each step, then re-probes to verify. The result says resolved, partial or
unresolved, and gives the restore command when it is not resolved.

Options
  --approve <list>  Servers Watchdog may start (names separated by commas, or all)
  --yes, -y         Apply the plan (approval to change config and re-probe)
  --host <host>     claude-code (the default); any other host names its file instead

Limits: MCP_WATCHDOG_FIX=0 turns applying off; at most 3 changes per project
every 5 minutes.

Exit codes: 0 nothing to fix or the fix verified, 1 a fix did not verify or was
blocked, 2 usage error, 4 approval needed (to start servers or to apply the plan).
`;

function planItems(plan: readonly FixPlanStep[]) {
  return plan.map((p) => ({ name: p.server, detail: p.label }));
}

async function runFix(ctx: CommandContext): Promise<CommandResult> {
  const flags = parseFlags(
    ctx.argv,
    {
      booleans: { '--yes': 'yes', '-y': 'yes' },
      values: { '--host': 'host', '--approve': 'approve' },
    },
    'fix',
  );
  const step = await checkServers(ctx, 'fix', {
    host: lastValue(flags, 'host') ?? 'auto',
    approve: flags.values.get('approve') ?? [],
    // Applying edits .mcp.json, so fix reads Claude Code configs only.
    only: 'claude-code',
  });
  if (step.kind === 'stopped') return step.result;
  const check = step.check;
  const servers = check.reports;
  const { failed, dualTruth } = dualTruthOf(check);
  const plan = buildFixPlan([...servers], check.servers, ctx.io.env);
  const planServers = [...new Set(plan.map((p) => p.server))];
  const applyCmd = ctx.cmd('fix', '--approve', planServers.join(','), '--yes');
  const base = { command: 'fix', version: ctx.version, now: ctx.io.now() };
  const checked = checkedText(check, ctx.io.home, ctx.cwd);
  const probe = [
    ...probeFindings(servers),
    ...check.skipped.map((n, i) => skippedFinding(n, i)),
    hostSessionFinding(),
  ];
  const skipped = check.skipped.length
    ? { skipped: check.skipped.map((n) => ({ name: n, reason: 'not_approved' })) }
    : {};

  let yes = flags.booleans.has('yes');
  if (!yes && plan.length > 0 && ctx.interactive) {
    ctx.io.stderr(
      `Fix plan:\n${plan.map((p) => `  ${p.server}: ${p.label}`).join('\n')}\n` +
        'Applying backs up .mcp.json first, then re-checks each server.\n',
    );
    const answer = await ctx.io.ask('Apply this plan? [y/N]: ');
    yes = /^y(es)?$/i.test(answer.trim());
  }

  if (!yes || plan.length === 0) {
    const pending = plan.length > 0;
    const doc = document(
      {
        ...base,
        outcome: pending ? 'approval_required' : failed > 0 ? 'failing' : 'ok',
        summary: pending
          ? `Fix plan ready: ${plan.length} step${plan.length === 1 ? '' : 's'} for ${planServers.join(', ')}. Nothing has changed yet.`
          : `Nothing to fix: every checked server answered Watchdog's probe.`,
        checked,
        findings: probe,
        approval: pending
          ? {
              required: true,
              action: 'apply_fix',
              reason:
                'Applying may edit .mcp.json (after backing it up), then starts the servers again to verify.',
              items: planItems(plan),
              command: applyCmd,
            }
          : { required: false },
        nextAction: pending
          ? {
              description: 'Ask the user to approve the plan, then apply it with --yes.',
              command: applyCmd,
              requiresApproval: true,
            }
          : null,
      },
      {
        ok: failed === 0,
        status: pending ? 'confirmation_required' : 'ok',
        command: 'fix',
        host: 'claude-code',
        cwd: ctx.cwd,
        hostConnection: 'unknown',
        dualTruth,
        plan,
        confirmCommand: pending ? applyCmd : undefined,
        servers,
        ...skipped,
      },
    );
    return { exitCode: doc.exitCode, document: doc };
  }

  const applied = await applyFixPlan({
    cwd: ctx.cwd,
    servers: check.servers,
    beforeReports: [...servers],
    plan,
    yes: true,
    env: ctx.io.env,
  });
  if (applied.blocked) {
    const doc = document(
      {
        ...base,
        outcome: 'failing',
        summary: `Fix not applied: ${applied.blocked}.`,
        checked,
        findings: [
          finding({
            id: 'fix:blocked',
            subject: 'fix',
            severity: 'fail',
            statement: `Watchdog did not apply the plan: ${applied.blocked}.`,
            basis: 'observed',
            evidence: ['/blocked'],
            source: 'watchdog_probe',
          }),
          ...probe,
        ],
        nextAction: {
          description: 'Wait for the limit to clear (or unset MCP_WATCHDOG_FIX=0), then retry.',
          command: applyCmd,
          requiresApproval: true,
        },
      },
      { ok: false, command: 'fix', blocked: applied.blocked, dualTruth, hostConnection: 'unknown' },
    );
    return { exitCode: doc.exitCode, document: doc };
  }

  const verifyResults = applied.results.filter((r) => r.stepId === 'retry.probe');
  const allResolved =
    verifyResults.length > 0 &&
    verifyResults.every((r) => r.applied && r.verifiedOutcome === 'resolved') &&
    applied.results.every((r) => r.applied);
  const anyResolved = verifyResults.some((r) => r.verifiedOutcome === 'resolved');
  const verified = allResolved ? 'resolved' : anyResolved ? 'partial' : 'unresolved';
  const restoreCmd = applied.backupPath
    ? ctx.cmd('restore', '--from', applied.backupPath)
    : undefined;
  const next = !allResolved && restoreCmd ? restoreCmd : undefined;

  const results: CliFinding[] = applied.results.map((r, i) => {
    const ok = r.applied && (r.stepId !== 'retry.probe' || r.verifiedOutcome === 'resolved');
    return finding({
      id: `fix:${r.server}:${r.stepId}`,
      subject: r.server,
      severity: ok ? 'pass' : 'fail',
      statement:
        r.stepId === 'retry.probe'
          ? r.verifiedOutcome === 'resolved'
            ? `After the fix, Watchdog's own connection to ${r.server} succeeded.`
            : `After the fix, Watchdog's own connection to ${r.server} still fails (${r.after.state}).`
          : r.applied
            ? `Applied: ${r.stepId}.`
            : `Not applied: ${r.stepId}${r.detail ? ` (${r.detail})` : ''}.`,
      basis: 'observed',
      observed: !ok ? r.after.lastError : undefined,
      evidence: [`/results/${i}`],
      source: 'watchdog_probe',
      confidence: 'high',
    });
  });
  const restartHost = finding({
    id: 'host-session',
    subject: 'Claude Code session',
    severity: 'unknown',
    statement:
      "Whether Claude Code's own session picked up the fix is unknown. Watchdog verified with its own connection; Claude Code may still hold the old one until the server restarts there.",
    basis: 'unknown',
    evidence: ['/dualTruth'],
    source: 'not_observed',
    indeterminate: 'host_session_not_observed',
  });

  const doc = document(
    {
      ...base,
      outcome: allResolved ? 'ok' : 'failing',
      summary: allResolved
        ? `Fixed and verified: ${planServers.join(', ')} now answer Watchdog's probe.`
        : `Fix applied, but verification is ${verified}: Watchdog's probe still fails for ${results
            .filter((f) => f.severity === 'fail')
            .map((f) => f.subject)
            .filter((s, i, all) => all.indexOf(s) === i)
            .join(', ')}.`,
      checked: `${checked} Applied ${applied.results.filter((r) => r.applied).length} step(s), then re-probed.`,
      findings: [...results, restartHost],
      verification: {
        outcome: verified,
        method:
          'Watchdog re-probed each fixed server with its own connection after applying the plan.',
        at: ctx.io.now().toISOString(),
      },
      nextAction: allResolved
        ? {
            description: `Restart ${planServers.join(', ')} from Claude Code so its session uses the fixed setup.`,
            requiresApproval: false,
          }
        : {
            description: restoreCmd
              ? 'Put .mcp.json back from the backup Watchdog made, then look at the server log.'
              : 'Look at the server log: the command, its path or its credentials need a manual change.',
            command: restoreCmd,
            requiresApproval: Boolean(restoreCmd),
          },
    },
    {
      ok: allResolved,
      command: 'fix',
      host: 'claude-code',
      cwd: ctx.cwd,
      hostConnection: 'unknown',
      dualTruth: {
        watchdog: allResolved ? 'healthy' : dualTruth.watchdog,
        host: 'unknown',
        note: dualTruth.note,
      },
      backupPath: applied.backupPath,
      plan,
      results: applied.results,
      verified,
      next,
    },
  );
  return { exitCode: doc.exitCode, document: doc };
}

export const fixCommand: CliCommand = {
  name: 'fix',
  summary: 'Plan a fix for failing servers; --yes applies it, then re-checks',
  usage: USAGE,
  valueFlags: ['--host', '--approve'],
  run: runFix,
};
