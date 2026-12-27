import * as path from 'path';
import type { McpServerConfig } from '../config-core';
import {
  APPROVE_ENV,
  approvedServers,
  askApproval,
  describeServer,
  mergeApprovals,
  parseApproveValue,
  type ApprovalSpec,
} from './consent';
import { document, finding, type CliFinding } from './contract';
import type { CommandContext, CommandResult } from './commands/types';
import { UsageError } from './flags';
import { loadClaudeCodeServers, resolveHost } from './loadClaudeCode';
import { mapPool } from './mapPool';
import { probeServerOnce, type CliServerReport } from './probeOnce';

export const HOSTS = ['auto', 'claude-code', 'pi', 'codex', 'opencode'] as const;
const PROBE_CONCURRENCY = 4;
const HOST_LABEL = 'Claude Code';

export type ServerReport = CliServerReport & { origin?: { path: string; label: string } };

export interface ServerCheck {
  readonly servers: Record<string, McpServerConfig>;
  readonly sources: readonly string[];
  readonly configured: readonly string[];
  readonly approved: readonly string[];
  readonly skipped: readonly string[];
  readonly reports: readonly ServerReport[];
  readonly approvedBy: 'flag' | 'env' | 'prompt';
}

export type CheckStep =
  | { readonly kind: 'checked'; readonly check: ServerCheck }
  | { readonly kind: 'stopped'; readonly result: CommandResult };

export function tildify(file: string, home: string): string {
  const rel = path.relative(home, file);
  return rel && !rel.startsWith('..') && !path.isAbsolute(rel)
    ? `~/${rel.replace(/\\/g, '/')}`
    : file;
}

/** Config paths as a person would type them: `./.mcp.json` in the project, `~/…` under home. */
export function sourcesText(sources: readonly string[], home: string, cwd: string): string {
  return sources
    .map((s) => {
      const rel = path.relative(cwd, s);
      if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
        return `./${rel.replace(/\\/g, '/')}`;
      }
      return tildify(s, home);
    })
    .join(' and ');
}

/** Claude Code's own session is never read: say so as an unknown finding, every time. */
export function hostSessionFinding(): CliFinding {
  return finding({
    id: 'host-session',
    subject: `${HOST_LABEL} session`,
    severity: 'unknown',
    statement: `Whether ${HOST_LABEL}'s own connections to these servers work is unknown. Watchdog checks with its own connection and does not read ${HOST_LABEL}'s session.`,
    basis: 'unknown',
    evidence: ['/dualTruth'],
    source: 'not_observed',
    indeterminate: 'host_session_not_observed',
  });
}

export function skippedFinding(name: string, index: number): CliFinding {
  return finding({
    id: `skipped:${name}`,
    subject: name,
    severity: 'unknown',
    statement: `${name} was not checked: it was not approved, so Watchdog did not start or connect to it.`,
    basis: 'unknown',
    evidence: [`/skipped/${index}`],
    source: 'not_observed',
    indeterminate: 'not_approved',
  });
}

function latestObservation(report: CliServerReport): string | undefined {
  const ev = report.evidence as Record<string, unknown> | undefined;
  let latest = 0;
  for (const v of Object.values(ev ?? {})) {
    const at = (v as { observedAtMs?: unknown } | null)?.observedAtMs;
    if (typeof at === 'number' && at > latest) latest = at;
  }
  return latest > 0 ? new Date(latest).toISOString() : undefined;
}

/** One observed finding per probed server, plus an inferred cause for each failure. */
export function probeFindings(
  reports: readonly ServerReport[],
  pointer = '/servers',
): CliFinding[] {
  const out: CliFinding[] = [];
  reports.forEach((r, i) => {
    const at = latestObservation(r);
    const evidence = r.evidence ? [`${pointer}/${i}/evidence`] : [`${pointer}/${i}`];
    if (r.state === 'healthy') {
      const ping = r.lastPingMs !== undefined ? ` in ${r.lastPingMs} ms` : '';
      const tools = r.toolCount !== undefined ? ` and listed ${r.toolCount} tools` : '';
      out.push(
        finding({
          id: `probe:${r.name}`,
          subject: r.name,
          severity: 'pass',
          statement: `Watchdog's own connection to ${r.name} succeeded: it answered ping${ping}${tools}.`,
          basis: 'observed',
          evidence,
          source: 'watchdog_probe',
          observedAt: at,
          confidence: 'high',
        }),
      );
      return;
    }
    out.push(
      finding({
        id: `probe:${r.name}`,
        subject: r.name,
        severity: 'fail',
        statement:
          r.state === 'connecting'
            ? `Watchdog's probe of ${r.name} did not finish connecting in time.`
            : `Watchdog could not get a working connection to ${r.name} (${r.state}).`,
        basis: 'observed',
        observed: r.lastError,
        evidence: [`${pointer}/${i}`],
        source: 'watchdog_probe',
        observedAt: at,
        confidence: 'high',
      }),
    );
    if (r.sentence) {
      out.push(
        finding({
          id: `cause:${r.name}`,
          subject: r.name,
          severity: 'info',
          statement: `Likely cause: ${r.sentence}`,
          basis: 'inferred',
          evidence: [`${pointer}/${i}/causeId`],
          source: 'watchdog_probe',
          observedAt: at,
          confidence: r.causeId && r.causeId !== 'unknown' ? 'medium' : 'low',
        }),
      );
    }
  });
  return out;
}

function approvalSpecs(ctx: CommandContext, flagValues: readonly string[]) {
  if (flagValues.length) {
    return { spec: mergeApprovals(flagValues.map(parseApproveValue)), by: 'flag' as const };
  }
  const env = ctx.io.env[APPROVE_ENV];
  if (env !== undefined && env.trim() !== '') {
    return { spec: parseApproveValue(env), by: 'env' as const };
  }
  return { spec: null as ApprovalSpec | null, by: 'prompt' as const };
}

/**
 * Loads the host config, settles which servers the user approved, and probes
 * only those. Stops with a document when there is nothing to check or no approval.
 */
export async function checkServers(
  ctx: CommandContext,
  command: string,
  opts: { host: string; approve: readonly string[] },
): Promise<CheckStep> {
  if (!(HOSTS as readonly string[]).includes(opts.host)) {
    throw new UsageError(`unknown --host ${opts.host}. Hosts: ${HOSTS.join(', ')}`, {
      helpFor: command,
    });
  }
  const base = { command, version: ctx.version, now: ctx.io.now() };
  if (resolveHost(opts.host, ctx.cwd, ctx.io.home) === 'unsupported') {
    const message =
      opts.host === 'auto'
        ? `No Claude Code MCP config found (looked for ${tildify(path.join(ctx.io.home, '.claude.json'), ctx.io.home)} and ${path.join(ctx.cwd, '.mcp.json')}).`
        : `Reading ${opts.host} configs is not supported yet; Watchdog reads Claude Code configs.`;
    return {
      kind: 'stopped',
      result: {
        exitCode: 1,
        document: document(
          {
            ...base,
            outcome: 'failing',
            summary: message,
            checked: 'Config files only; no server was started.',
            findings: [
              finding({
                id: 'config',
                subject: 'config',
                severity: 'fail',
                statement: message,
                basis: 'observed',
                evidence: ['/message'],
                source: 'config_files',
              }),
            ],
            nextAction: {
              description:
                'Run from the project that has the .mcp.json, or point Watchdog at it with --cwd.',
              command: ctx.cmd(command, '--cwd', '<project dir>'),
              requiresApproval: false,
            },
          },
          { ok: false, host: opts.host, cwd: ctx.cwd, message },
        ),
      },
    };
  }

  const loaded = loadClaudeCodeServers(ctx.cwd, ctx.io.home);
  const configured = Object.keys(loaded.servers);
  const where = sourcesText(loaded.sources, ctx.io.home, ctx.cwd);
  if (configured.length === 0) {
    const message = 'No mcpServers entries found in Claude Code configs.';
    return {
      kind: 'stopped',
      result: {
        exitCode: 1,
        document: document(
          {
            ...base,
            outcome: 'failing',
            summary: `No MCP servers are configured in ${where}.`,
            checked: `Claude Code config: ${where}. No server was started.`,
            findings: [
              finding({
                id: 'config',
                subject: 'config',
                severity: 'fail',
                statement: `${where} has no mcpServers entries.`,
                basis: 'observed',
                evidence: ['/sources'],
                source: 'config_files',
              }),
            ],
            nextAction: {
              description: 'Add a server under "mcpServers" in .mcp.json, then run this again.',
              requiresApproval: false,
            },
          },
          { ok: false, host: 'claude-code', cwd: ctx.cwd, sources: loaded.sources, message },
        ),
      },
    };
  }

  const items = configured.map((n) => describeServer(n, loaded.servers[n]!));
  const { spec, by } = approvalSpecs(ctx, opts.approve);
  let approved: string[];
  if (spec) {
    approved = approvedServers(spec, configured, command);
  } else if (ctx.interactive) {
    approved = await askApproval(ctx.io.ask, items, where);
    ctx.io.stderr('\n');
  } else {
    approved = [];
  }

  if (approved.length === 0) {
    const approveCmd = ctx.cmd(command, '--approve', configured.join(','));
    const declined = spec !== null || ctx.interactive;
    return {
      kind: 'stopped',
      result: {
        exitCode: 4,
        document: document(
          {
            ...base,
            outcome: 'approval_required',
            summary: declined
              ? `No server approved, so Watchdog checked nothing. ${configured.length} configured in ${where}.`
              : `Found ${configured.length} MCP server${configured.length === 1 ? '' : 's'} in ${where}. Checking them starts each one on this machine, so Watchdog needs approval first.`,
            checked: `Claude Code config: ${where}. No server was started.`,
            findings: [...configured.map((n, i) => skippedFinding(n, i)), hostSessionFinding()],
            approval: {
              required: true,
              action: 'start_servers',
              reason:
                'Checking a server starts its command on this machine or connects to its URL with your configured credentials.',
              items,
              command: approveCmd,
            },
            nextAction: {
              description:
                'Ask the user which servers Watchdog may start, then rerun with --approve and those names (or all).',
              command: approveCmd,
              requiresApproval: true,
            },
          },
          {
            ok: false,
            scaffold: false,
            host: 'claude-code',
            cwd: ctx.cwd,
            sources: loaded.sources,
            serverCount: configured.length,
            checkedCount: 0,
            failedCount: 0,
            hostConnection: 'unknown',
            dualTruth: {
              watchdog: 'unknown',
              host: 'unknown',
              note: 'Watchdog probe only — harness session not claimed',
            },
            servers: [],
            skipped: configured.map((name) => ({ name, reason: 'not_approved' })),
          },
        ),
      },
    };
  }

  const reports = await mapPool(approved, PROBE_CONCURRENCY, async (name) => {
    const report = await probeServerOnce(name, loaded.servers[name]!);
    const origin = loaded.origins[name];
    return {
      ...report,
      origin: origin ? { path: origin.path, label: origin.label } : undefined,
    } as ServerReport;
  });
  return {
    kind: 'checked',
    check: {
      servers: loaded.servers,
      sources: loaded.sources,
      configured,
      approved,
      skipped: configured.filter((n) => !approved.includes(n)),
      reports,
      approvedBy: by,
    },
  };
}

/** The doctor fields shared by doctor, status and fix (pre-v1 keys, kept as they were). */
export function dualTruthOf(check: ServerCheck) {
  const failed = check.reports.filter((s) => s.state !== 'healthy').length;
  const watchdog = failed > 0 ? 'failed' : check.skipped.length > 0 ? 'partial' : 'healthy';
  return {
    failed,
    dualTruth: {
      watchdog,
      host: 'unknown' as const,
      note: 'Watchdog probe only — harness session not claimed',
    },
  };
}

export function checkedText(check: ServerCheck, home: string, cwd: string): string {
  const n = check.approved.length;
  const of = check.configured.length;
  return (
    `Claude Code config: ${sourcesText(check.sources, home, cwd)}. ` +
    `Watchdog started or connected to ${n < of ? `${n} of ${of} servers` : of === 1 ? 'the server' : of === 2 ? 'both servers' : `all ${of} servers`} with its own connection` +
    (check.skipped.length ? ` (not approved: ${check.skipped.join(', ')}).` : '.')
  );
}
