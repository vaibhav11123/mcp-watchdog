import * as path from 'path';
import { emitJson } from './emitJson';
import { applyFixPlan } from './fixApply';
import { buildFixPlan } from './fixPlan';
import { loadClaudeCodeServers, resolveHost } from './loadClaudeCode';
import { mapPool } from './mapPool';
import { probeServerOnce } from './probeOnce';
import { restoreMcpJsonFromBackup } from './restore';
import { runCliRate } from './rate';
import { runGuardCli } from './guardCommand';
import { runInvestigateCli, runReportCli } from './investigate';
import { resolveLab } from './labReproduce';
import { runRecordCli } from './record';

const HOSTS = new Set(['claude-code', 'pi', 'codex', 'opencode', 'auto']);
const COMMANDS = [
  'doctor',
  'status',
  'fix',
  'restore',
  'rate',
  'guard',
  'record',
  'investigate',
  'report',
  'lab',
] as const;
type CliCommand = (typeof COMMANDS)[number];
const PROBE_CONCURRENCY = 4;

export function parseArgs(argv: string[]): {
  host: string;
  cwd: string;
  help: boolean;
  command: CliCommand;
  yes: boolean;
  pretty: boolean;
  from?: string;
} {
  const out = {
    host: 'auto',
    cwd: process.cwd(),
    help: false,
    command: 'doctor' as CliCommand,
    yes: false,
    pretty: false,
    from: undefined as string | undefined,
  };
  let commandSeen = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') break;
    if (a === '-h' || a === '--help') out.help = true;
    else if (a === '--host' && argv[i + 1]) out.host = argv[++i]!;
    else if (a === '--cwd' && argv[i + 1]) out.cwd = path.resolve(argv[++i]!);
    else if (a === '--from' && argv[i + 1]) out.from = argv[++i]!;
    else if (a === '--yes' || a === '-y') out.yes = true;
    else if (a === '--full' || a === '--pretty') out.pretty = true;
    else if (!commandSeen && (COMMANDS as readonly string[]).includes(a)) {
      out.command = a as CliCommand;
      commandSeen = true;
    }
  }
  return out;
}

export function usage(): string {
  return `mcp-watchdog — Doctor MCP configs for terminal harnesses

Supported invoke (repo clone after npm run build — not on PATH from a VSIX install):
  node bin/mcp-watchdog.mjs [--host claude-code|pi|codex|opencode|auto] [--cwd <path>] [--full]
                            [doctor|status|fix|restore|rate] [--yes] [--from <backup>]
  node bin/mcp-watchdog.mjs guard [--off] [--strict-tools-only] [--cwd <dir>] -- <cmd> [args...]
  node bin/mcp-watchdog.mjs record --log <file.jsonl> [--session <label>] -- <cmd> [args...]
  node bin/mcp-watchdog.mjs investigate --log <file.jsonl> [--config <session.json>] [--log ...]
                            [--report <dir>] [--profile local|share|public] [--text]
  node bin/mcp-watchdog.mjs report --check <dir>
  node bin/mcp-watchdog.mjs lab reproduce [harness|field-study|effective-access|mcp-001..mcp-004]

Notes:
  - Same Doctor taxonomy as the VS Code/Cursor extension (causeId + Fix).
  - hostConnection is Unknown unless a documented harness status CLI is used (v1: always Unknown).
  - Never prints secret env/header values.
  - Default JSON is compact (token-efficient); pass --full for pretty indent.
  - fix: plan only by default; --yes applies allowlisted retry.probe + verify (Act+Prove).
  - Kill switch: MCP_WATCHDOG_FIX=0 disables mutate.
  - Rate limit: max 3 mutates per cwd per 5 minutes.
  - restore --from <path>: restore .mcp.json from .mcp-watchdog/backups/ only.
  - guard: Catalog Guard stdio proxy preventing stale in-flight tools/list overwrites.
  - record: passive stdio recorder; the host launches it as the server (env var names only).
  - investigate: offline diagnosis of recordings; --report writes a watchdog-report/ folder.
    Exit 1 when a finding fails. Each command takes --help.
  - report --check: verify a written report against its manifest.json.
  - lab reproduce: print the commands that rerun a published demonstration (never runs them).
  - rate: try gh star + open one store listing (does not auto-post reviews).
  - v1 loader: Claude Code (~/.claude.json + <cwd>/.mcp.json).
`;
}

export async function runCli(argv: string[]): Promise<number> {
  const args = parseArgs(argv);
  if (args.command === 'guard') {
    return runGuardCli(argv);
  }
  if (args.command === 'record') {
    return runRecordCli(argv.slice(argv.indexOf('record') + 1), args.cwd);
  }
  if (args.command === 'investigate') {
    return runInvestigateCli(argv.slice(argv.indexOf('investigate') + 1), args.cwd);
  }
  if (args.command === 'report') {
    return runReportCli(argv.slice(argv.indexOf('report') + 1), args.cwd);
  }
  if (args.command === 'lab') {
    const rest = argv.slice(argv.indexOf('lab') + 1).filter((a) => !a.startsWith('-'));
    if (rest[0] !== 'reproduce') {
      emitJson(
        { ok: false, command: 'lab', message: 'usage: mcp-watchdog lab reproduce <id>' },
        { pretty: args.pretty, cwd: args.cwd },
      );
      return 2;
    }
    const resolved = resolveLab(rest[1], args.cwd);
    emitJson(resolved, { pretty: args.pretty, cwd: args.cwd });
    return resolved.ok ? 0 : 2;
  }
  if (args.help) {
    process.stdout.write(usage());
    return 0;
  }

  if (args.command === 'rate') {
    const result = await runCliRate();
    emitJson(result, { pretty: args.pretty, cwd: args.cwd });
    return 0;
  }

  if (args.command === 'restore') {
    if (!args.from) {
      emitJson(
        {
          ok: false,
          command: 'restore',
          message: 'restore requires --from <backup under .mcp-watchdog/backups/>',
          next: 'node bin/mcp-watchdog.mjs restore --from .mcp-watchdog/backups/<file>',
          dualTruth: { watchdog: 'unknown', host: 'unknown' },
          hostConnection: 'unknown',
        },
        { pretty: args.pretty, cwd: args.cwd },
      );
      return 2;
    }
    const restored = restoreMcpJsonFromBackup(args.cwd, args.from);
    if (!restored.ok) {
      emitJson(
        {
          ok: false,
          command: 'restore',
          reason: restored.reason,
          dualTruth: { watchdog: 'unknown', host: 'unknown' },
          hostConnection: 'unknown',
          next: 'node bin/mcp-watchdog.mjs doctor',
        },
        { pretty: args.pretty, cwd: args.cwd },
      );
      return 1;
    }
    emitJson(
      {
        ok: true,
        command: 'restore',
        from: restored.from,
        to: restored.to,
        dualTruth: { watchdog: 'unknown', host: 'unknown' },
        hostConnection: 'unknown',
        next: 'node bin/mcp-watchdog.mjs doctor',
      },
      { pretty: args.pretty, cwd: args.cwd },
    );
    return 0;
  }

  if (!HOSTS.has(args.host)) {
    process.stderr.write(`Unknown --host ${args.host}\n${usage()}`);
    return 2;
  }

  const resolved = resolveHost(args.host, args.cwd);
  if (resolved === 'unsupported') {
    emitJson(
      {
        ok: false,
        host: args.host,
        cwd: args.cwd,
        message:
          args.host === 'auto'
            ? 'No Claude Code MCP config found under --cwd / ~/.claude.json. Pass --host explicitly when Pi/Codex/OpenCode loaders ship.'
            : `Host ${args.host} loader not enabled yet (v1 = claude-code).`,
      },
      { pretty: args.pretty, cwd: args.cwd },
    );
    return 1;
  }

  const loaded = loadClaudeCodeServers(args.cwd);
  const names = Object.keys(loaded.servers);
  if (names.length === 0) {
    emitJson(
      {
        ok: false,
        host: 'claude-code',
        cwd: args.cwd,
        sources: loaded.sources,
        message: 'No mcpServers entries found in Claude Code configs.',
      },
      { pretty: args.pretty, cwd: args.cwd },
    );
    return 1;
  }

  const servers = await mapPool(names, PROBE_CONCURRENCY, async (name) => {
    const cfg = loaded.servers[name]!;
    const report = await probeServerOnce(name, cfg);
    const origin = loaded.origins[name];
    return {
      ...report,
      origin: origin ? { path: origin.path, label: origin.label } : undefined,
    };
  });

  const failed = servers.filter((s) => s.state !== 'healthy').length;
  const dualTruth = {
    watchdog: failed === 0 ? 'healthy' : 'failed',
    host: 'unknown' as const,
    note: 'Watchdog probe only — harness session not claimed',
  };

  if (args.command === 'fix') {
    const plan = buildFixPlan(servers, loaded.servers);
    if (!args.yes) {
      emitJson(
        {
          ok: failed === 0,
          status: plan.length ? 'confirmation_required' : 'ok',
          command: 'fix',
          host: 'claude-code',
          cwd: args.cwd,
          hostConnection: 'unknown',
          dualTruth,
          plan,
          confirmCommand: plan.length
            ? `node bin/mcp-watchdog.mjs fix --yes --cwd ${args.cwd}`
            : undefined,
          servers,
        },
        { pretty: args.pretty, cwd: args.cwd },
      );
      if (plan.length) return 2;
      return failed > 0 ? 1 : 0;
    }

    const applied = await applyFixPlan({
      cwd: args.cwd,
      servers: loaded.servers,
      beforeReports: servers,
      plan,
      yes: true,
    });
    if (applied.blocked) {
      emitJson(
        {
          ok: false,
          command: 'fix',
          blocked: applied.blocked,
          dualTruth,
          hostConnection: 'unknown',
        },
        { pretty: args.pretty, cwd: args.cwd },
      );
      return 1;
    }

    const verifyResults = applied.results.filter((r) => r.stepId === 'retry.probe');
    const allResolved =
      verifyResults.length > 0 &&
      verifyResults.every((r) => r.applied && r.verifiedOutcome === 'resolved') &&
      applied.results.every((r) => r.applied);
    const anyResolved = verifyResults.some((r) => r.verifiedOutcome === 'resolved');
    const verified = allResolved ? 'resolved' : anyResolved ? 'partial' : 'unresolved';
    const next =
      !allResolved && applied.backupPath
        ? `node bin/mcp-watchdog.mjs restore --from ${applied.backupPath}`
        : undefined;

    emitJson(
      {
        ok: allResolved,
        command: 'fix',
        host: 'claude-code',
        cwd: args.cwd,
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
      { pretty: args.pretty, cwd: args.cwd },
    );
    return allResolved ? 0 : 1;
  }

  emitJson(
    {
      ok: failed === 0,
      scaffold: false,
      command: args.command,
      host: 'claude-code',
      cwd: args.cwd,
      sources: loaded.sources,
      serverCount: servers.length,
      failedCount: failed,
      hostConnection: 'unknown',
      dualTruth,
      servers,
      next: failed > 0 ? 'node bin/mcp-watchdog.mjs fix --cwd .' : undefined,
    },
    { pretty: args.pretty, cwd: args.cwd },
  );
  return failed > 0 ? 1 : 0;
}

async function main(): Promise<void> {
  const code = await runCli(process.argv.slice(2));
  process.exit(code);
}

/** Avoid running when Vitest (or other importers) load parseArgs/runCli. */
const invokedAsCli = (() => {
  const entry = process.argv[1]?.replace(/\\/g, '/') ?? '';
  return /(?:cli\/main\.(?:ts|js)|[/]cli\.js|mcp-watchdog(?:\.mjs)?)$/.test(entry);
})();

if (invokedAsCli) {
  void main().catch((err) => {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  });
}
