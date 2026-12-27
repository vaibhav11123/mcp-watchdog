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
import {
  MCP_HOSTS as MCP_HOST_IDS,
  type ConfigLayerKind,
  type ConfigSourceRef,
  type McpHostId,
} from '../../packages/core/src/config';
import {
  CLI_HOSTS,
  HOST_LABELS,
  isCliHost,
  loadCliConfig,
  originText,
  resolveServerName,
  type CliConfig,
  type CliHost,
  type ServerOriginInfo,
} from './hostConfig';
import { mapPool } from './mapPool';
import { probeServerOnce, type CliServerReport } from './probeOnce';

export const HOSTS = CLI_HOSTS;
const PROBE_CONCURRENCY = 4;

/** The config layer that won a server name, and the definitions it overrode. */
export interface ServerOriginReport {
  /** The server's name in its host's config (a check name may add `@<host>`). */
  readonly name: string;
  readonly path: string;
  readonly label: string;
  readonly host: McpHostId;
  readonly layer: ConfigLayerKind;
  readonly scope: string;
  readonly shadowed: readonly ConfigSourceRef[];
  /** The same definition in other hosts, checked once. */
  readonly alsoIn?: readonly ConfigSourceRef[];
}

export type ServerReport = CliServerReport & { origin?: ServerOriginReport };

/** What the config files said, for the document: names, paths and reasons, never values. */
export interface ConfigSection {
  readonly hosts: readonly McpHostId[];
  readonly files: readonly (ConfigSourceRef & { serverCount: number })[];
  readonly unreadable: CliConfig['unreadable'];
  readonly skipped: readonly {
    name?: string;
    host: McpHostId;
    path: string;
    reason: string;
    detail?: string;
  }[];
  readonly warnings: readonly { name: string; host: McpHostId; path: string; warning: string }[];
}

export interface ServerCheck {
  /** `auto` or the one host asked for. */
  readonly host: CliHost;
  /** Hosts whose config was read. */
  readonly hosts: readonly McpHostId[];
  readonly config: ConfigSection;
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

export function hostsLabel(hosts: readonly McpHostId[]): string {
  const labels = hosts.map((h) => HOST_LABELS[h]);
  if (labels.length <= 1) return labels[0] ?? 'MCP';
  return `${labels.slice(0, -1).join(', ')} and ${labels[labels.length - 1]}`;
}

/** The legacy `host` key: the one host read, else `auto`. */
export function hostKey(check: Pick<ServerCheck, 'host' | 'hosts'>): string {
  return check.hosts.length === 1 ? check.hosts[0]! : check.host;
}

/** The host's own session is never read: say so as an unknown finding, every time. */
export function hostSessionFinding(hosts: readonly McpHostId[] = ['claude-code']): CliFinding {
  const label = hostsLabel(hosts);
  const whose = hosts.length > 1 ? `${label} each have` : `${label} has`;
  return finding({
    id: 'host-session',
    subject: `${label} session`,
    severity: 'unknown',
    statement:
      hosts.length > 1
        ? `Whether ${label} can use these servers in their own sessions is unknown. ${whose} a session Watchdog does not read; Watchdog checks with its own connection.`
        : `Whether ${label}'s own connections to these servers work is unknown. Watchdog checks with its own connection and does not read ${label}'s session.`,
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

function originReport(origins: readonly ServerOriginInfo[] | undefined) {
  const first = origins?.[0];
  if (!first) return undefined;
  const ref = (o: ServerOriginInfo): ConfigSourceRef => ({
    host: o.host,
    layer: o.layer,
    scope: o.scope,
    path: o.path,
    label: o.label,
  });
  const report: ServerOriginReport = {
    name: first.name,
    ...ref(first),
    shadowed: first.shadowed,
    ...(origins.length > 1 ? { alsoIn: origins.slice(1).map(ref) } : {}),
  };
  return report;
}

function configSection(loaded: CliConfig): ConfigSection {
  const warnings: ConfigSection['warnings'][number][] = [];
  for (const [name, origins] of Object.entries(loaded.origins)) {
    for (const o of origins) {
      for (const warning of o.warnings)
        warnings.push({ name, host: o.host, path: o.path, warning });
    }
  }
  return {
    hosts: loaded.hosts,
    files: loaded.files,
    unreadable: loaded.unreadable,
    skipped: [
      ...loaded.skipped.map((s) => ({
        ...(s.name ? { name: s.name } : {}),
        host: s.host,
        path: s.path,
        reason: s.reason,
        ...(s.detail ? { detail: s.detail } : {}),
      })),
      ...loaded.disabled.map((d) => ({ ...d, reason: 'disabled_in_host' })),
    ],
    warnings,
  };
}

const UNREADABLE_TEXT: Record<string, string> = {
  read_error: 'could not be read',
  empty: 'is empty',
  syntax: 'is not valid JSON or TOML',
  invalid_shape: 'does not have the shape its host expects',
};

const SKIP_TEXT: Record<string, string> = {
  invalid_entry: 'has no command or URL Watchdog can use',
  unsupported_transport: 'uses a transport Watchdog does not check',
  untrusted_project: 'is ignored by its host until the project is trusted',
  same_file_as_user: 'is the same file as the user config',
  rejected_by_host: 'is refused by its host',
  disabled_in_host: 'is turned off in its host',
};

function warningText(name: string, w: string): string {
  const [kind, arg] = [w.split(':')[0], w.slice(w.indexOf(':') + 1)];
  if (kind === 'missing_env') return `${name} references env var ${arg}, which is not set here.`;
  if (kind === 'needs_input') {
    return `${name} uses VS Code input "${arg}", which only VS Code prompts for; Watchdog checks it without that value.`;
  }
  return `${name}: ${w}.`;
}

function rejectedText(s: ConfigSection['skipped'][number], where: string): string {
  const host = HOST_LABELS[s.host];
  const entry = s.name ? `${s.name} in ${where}` : where;
  if (s.detail === 'missing_type') {
    return `${host} refuses ${entry}: it has a "url" but no "type". Add "type": "http" (or "sse") to the entry. Watchdog did not check it, because ${host} would not start it.`;
  }
  return `${host} refuses ${entry}${s.detail ? ` (${s.detail})` : ''}, so Watchdog did not check it.`;
}

/** Config files that could not be read, plus entries their host refuses: each fails the check. */
export function configProblemCount(config: ConfigSection): number {
  return (
    config.unreadable.length + config.skipped.filter((s) => s.reason === 'rejected_by_host').length
  );
}

/** Config problems as findings, with pointers into the document's `config` section. */
export function configFindings(
  config: ConfigSection,
  home: string,
  cwd: string,
  pointer = '/config',
): CliFinding[] {
  const out: CliFinding[] = [];
  config.unreadable.forEach((u, i) => {
    const where = sourcesText([u.path], home, cwd);
    const at = u.line ? ` (line ${u.line}${u.column ? `, column ${u.column}` : ''})` : '';
    out.push(
      finding({
        id: `config:unreadable:${u.path}`,
        subject: where,
        severity: 'fail',
        statement: `${where} ${UNREADABLE_TEXT[u.reason] ?? u.reason}${at}, so ${HOST_LABELS[u.host]} cannot load the servers in it.`,
        basis: 'observed',
        evidence: [`${pointer}/unreadable/${i}`],
        source: 'config_files',
      }),
    );
  });
  config.skipped.forEach((s, i) => {
    if (s.reason === 'same_file_as_user') return;
    const where = sourcesText([s.path], home, cwd);
    if (s.reason === 'rejected_by_host') {
      out.push(
        finding({
          id: `config:rejected:${s.host}:${s.name ?? s.path}`,
          subject: s.name ?? where,
          severity: 'fail',
          statement: rejectedText(s, where),
          basis: 'observed',
          evidence: [`${pointer}/skipped/${i}`],
          source: 'config_files',
        }),
      );
      return;
    }
    out.push(
      finding({
        id: `config:skipped:${s.host}:${s.name ?? s.path}`,
        subject: s.name ?? where,
        severity: s.reason === 'invalid_entry' ? 'warn' : 'info',
        statement: `${s.name ? `${s.name} in ${where}` : where} ${SKIP_TEXT[s.reason] ?? s.reason}${s.detail ? ` (${s.detail})` : ''}, so Watchdog did not check it.`,
        basis: 'observed',
        evidence: [`${pointer}/skipped/${i}`],
        source: 'config_files',
      }),
    );
  });
  config.warnings.forEach((w, i) => {
    out.push(
      finding({
        id: `config:warning:${w.name}:${w.warning}`,
        subject: w.name,
        severity: 'warn',
        statement: warningText(w.name, w.warning),
        basis: 'observed',
        evidence: [`${pointer}/warnings/${i}`],
        source: 'config_files',
      }),
    );
  });
  return out;
}

/** For each checked server that overrode another definition, which layer won. */
export function layerFindings(
  reports: readonly ServerReport[],
  pointer = '/servers',
): CliFinding[] {
  const out: CliFinding[] = [];
  reports.forEach((r, i) => {
    if (!r.origin?.shadowed.length) return;
    out.push(
      finding({
        id: `layer:${r.name}`,
        subject: r.name,
        severity: 'info',
        statement: `${r.name} comes from ${originText({ ...r.origin, shadowed: [...r.origin.shadowed], warnings: [] })}.`,
        basis: 'observed',
        evidence: [`${pointer}/${i}/origin`],
        source: 'config_files',
      }),
    );
  });
  return out;
}

/** `--approve` names as check names: `<name>@<host>` and plain names resolve when unambiguous. */
function resolveApprovedNames(
  spec: ApprovalSpec,
  config: CliConfig,
  command: string,
): ApprovalSpec {
  if (spec.kind !== 'names') return spec;
  const names = spec.names.map((n) => {
    const match = resolveServerName(config, n);
    if (match.kind === 'ambiguous') {
      throw new UsageError(
        `--approve ${n} matches servers defined differently in several hosts: ${match.names.join(', ')}. Name the one to check.`,
        { helpFor: command },
      );
    }
    return match.kind === 'match' ? match.name : n;
  });
  return { kind: 'names', names: [...new Set(names)] };
}

/**
 * Commands that edit one host's config (`fix`: Claude Code) say so, and name the file to edit
 * by hand, when asked about another host or a server that only another host configures.
 */
function refuseOtherHosts(
  ctx: CommandContext,
  command: string,
  only: McpHostId,
  requested: CliHost,
  spec: ApprovalSpec | null,
  loaderCtx: Parameters<typeof loadCliConfig>[1],
): void {
  const own = HOST_LABELS[only];
  const filesOf = (config: CliConfig, host: McpHostId) => {
    const found = config.files.filter((f) => f.host === host).map((f) => f.path);
    const paths = found.length
      ? found
      : config.searched.filter((s) => s.host === host).map((s) => s.path);
    return sourcesText([...new Set(paths)], ctx.io.home, ctx.cwd);
  };
  if (requested !== 'auto' && requested !== only) {
    const config = loadCliConfig(requested, loaderCtx);
    throw new UsageError(
      `${command} edits ${own} configs only; Watchdog cannot edit ${HOST_LABELS[requested]}'s config. Edit ${filesOf(config, requested)} yourself; doctor --host ${requested} names what to change.`,
      { next: ['doctor', '--host', requested] },
    );
  }
  if (spec?.kind !== 'names') return;
  const mine = loadCliConfig(only, loaderCtx);
  const foreign = spec.names.filter((n) => resolveServerName(mine, n).kind === 'none');
  if (!foreign.length) return;
  const all = loadCliConfig('auto', loaderCtx);
  for (const n of foreign) {
    const match = resolveServerName(all, n);
    const names =
      match.kind === 'match' ? [match.name] : match.kind === 'ambiguous' ? match.names : [];
    const origin = names.flatMap((c) => all.origins[c] ?? []).find((o) => o.host !== only);
    if (!origin) continue;
    throw new UsageError(
      `${command} edits ${own} configs only; Watchdog cannot edit ${HOST_LABELS[origin.host]}'s config, where ${origin.name} is defined. Edit ${sourcesText([origin.path], ctx.io.home, ctx.cwd)} yourself; doctor --host ${origin.host} names what to change.`,
      { next: ['doctor', '--host', origin.host, '--approve', origin.name] },
    );
  }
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
  opts: { host: string; approve: readonly string[]; only?: McpHostId },
): Promise<CheckStep> {
  if (!isCliHost(opts.host)) {
    throw new UsageError(`unknown --host ${opts.host}. Hosts: ${HOSTS.join(', ')}`, {
      helpFor: command,
    });
  }
  const loaderCtx = {
    cwd: ctx.cwd,
    home: ctx.io.home,
    platform: process.platform,
    env: ctx.io.env,
  };
  const { spec, by } = approvalSpecs(ctx, opts.approve);
  if (opts.only) refuseOtherHosts(ctx, command, opts.only, opts.host, spec, loaderCtx);
  const host: CliHost = opts.only ?? opts.host;
  const base = { command, version: ctx.version, now: ctx.io.now() };
  const loaded = loadCliConfig(host, loaderCtx);
  const config = configSection(loaded);
  const legacyHost = hostKey({ host, hosts: loaded.hosts });
  const label = hostsLabel(loaded.hosts);

  if (loaded.files.length === 0 && loaded.unreadable.length === 0) {
    const looked = sourcesText(
      [...new Set(loaded.searched.map((s) => s.path))],
      ctx.io.home,
      ctx.cwd,
    ).replace(/ and (?=[^]*? and )/g, ', ');
    const message =
      host === 'auto'
        ? `No MCP config found for ${hostsLabel([...MCP_HOST_IDS])}.`
        : `No ${HOST_LABELS[host]} MCP config found (looked for ${looked}).`;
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
                'Run from the project that has the MCP config, or point Watchdog at it with --cwd.',
              command: ctx.cmd(command, '--cwd', '<project dir>'),
              requiresApproval: false,
            },
          },
          {
            ok: false,
            host: host === 'auto' ? 'auto' : host,
            cwd: ctx.cwd,
            message,
            searched: loaded.searched.map((s) => s.path),
          },
        ),
      },
    };
  }

  const configured = Object.keys(loaded.servers);
  const where = sourcesText(loaded.sources, ctx.io.home, ctx.cwd);
  if (configured.length === 0) {
    const problems = configProblemCount(config);
    const unreadable = problems > 0;
    const message = unreadable
      ? `No MCP server could be loaded: ${problems} config problem${problems === 1 ? '' : 's'} (a file that could not be read, or an entry its host refuses).`
      : `No MCP server entries found in ${label} configs.`;
    return {
      kind: 'stopped',
      result: {
        exitCode: 1,
        document: document(
          {
            ...base,
            outcome: 'failing',
            summary: unreadable ? message : `No MCP servers are configured in ${where}.`,
            checked: `${label} config: ${where || 'no readable file'}. No server was started.`,
            findings: [
              ...(unreadable
                ? []
                : [
                    finding({
                      id: 'config',
                      subject: 'config',
                      severity: 'fail',
                      statement: `${where} has no MCP server entries Watchdog can check.`,
                      basis: 'observed',
                      evidence: ['/sources'],
                      source: 'config_files',
                    }),
                  ]),
              ...configFindings(config, ctx.io.home, ctx.cwd),
            ],
            nextAction: unreadable
              ? {
                  description: 'Fix the config file or entry Watchdog names, then run this again.',
                  requiresApproval: false,
                }
              : {
                  description:
                    'Add a server to the config (for example under "mcpServers" in .mcp.json), then run this again.',
                  requiresApproval: false,
                },
          },
          { ok: false, host: legacyHost, cwd: ctx.cwd, sources: loaded.sources, message, config },
        ),
      },
    };
  }

  const items = configured.map((n) => describeServer(n, loaded.servers[n]!));
  let approved: string[];
  if (spec) {
    approved = approvedServers(resolveApprovedNames(spec, loaded, command), configured, command);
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
            checked: `${label} config: ${where}. No server was started.`,
            findings: [
              ...configured.map((n, i) => skippedFinding(n, i)),
              ...configFindings(config, ctx.io.home, ctx.cwd),
              hostSessionFinding(loaded.hosts),
            ],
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
            host: legacyHost,
            hosts: loaded.hosts,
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
            config,
          },
        ),
      },
    };
  }

  const reports = await mapPool(approved, PROBE_CONCURRENCY, async (name) => {
    const report = await probeServerOnce(name, loaded.servers[name]!);
    return { ...report, origin: originReport(loaded.origins[name]) } as ServerReport;
  });
  return {
    kind: 'checked',
    check: {
      host,
      hosts: loaded.hosts,
      config,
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
    `${hostsLabel(check.hosts)} config: ${sourcesText(check.sources, home, cwd)}. ` +
    `Watchdog started or connected to ${n < of ? `${n} of ${of} servers` : of === 1 ? 'the server' : of === 2 ? 'both servers' : `all ${of} servers`} with its own connection` +
    (check.skipped.length ? ` (not approved: ${check.skipped.join(', ')}).` : '.')
  );
}
