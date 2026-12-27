import {
  discoverMcpConfigs,
  isMcpHostId,
  MCP_HOSTS,
  type ConfigFileSummary,
  type ConfigLayerKind,
  type ConfigSourceRef,
  type LoadedServer,
  type LoaderContext,
  type McpHostId,
  type SkippedConfig,
  type UnreadableConfig,
} from '../../packages/core/src/config';
import type { McpServerConfig } from '../config-core';

export const CLI_HOSTS = ['auto', ...MCP_HOSTS] as const;
export type CliHost = (typeof CLI_HOSTS)[number];

export const HOST_LABELS: Record<McpHostId, string> = {
  cursor: 'Cursor',
  vscode: 'VS Code',
  windsurf: 'Windsurf',
  'claude-code': 'Claude Code',
  'claude-desktop': 'Claude Desktop',
  codex: 'Codex CLI',
  gemini: 'Gemini CLI',
};

export function isCliHost(value: string): value is CliHost {
  return value === 'auto' || isMcpHostId(value);
}

/** The definition a check uses, and the layer that won it in its host. */
export interface ServerOriginInfo {
  /** The server's name in its host's config (a check name may add `@<host>`). */
  name: string;
  host: McpHostId;
  layer: ConfigLayerKind;
  scope: string;
  path: string;
  label: string;
  shadowed: ConfigSourceRef[];
  warnings: string[];
}

export interface CliConfig {
  /** Hosts whose config was read: every detected host for `auto`, else the one asked for. */
  hosts: McpHostId[];
  /** Probe input keyed by check name. Holds env and header values: never emit it. */
  servers: Record<string, McpServerConfig>;
  /** Every host definition behind each check name (one unless identical across hosts). */
  origins: Record<string, ServerOriginInfo[]>;
  /** Config file paths that exist and parsed. */
  sources: string[];
  files: ConfigFileSummary[];
  /** Every path the hosts read, found or not. */
  searched: ConfigSourceRef[];
  /** Servers a host has turned off; Watchdog lists them and does not start them. */
  disabled: Array<{ name: string; host: McpHostId; path: string }>;
  unreadable: UnreadableConfig[];
  skipped: SkippedConfig[];
}

function originOf(s: LoadedServer): ServerOriginInfo {
  return {
    name: s.name,
    host: s.host,
    layer: s.layer,
    scope: s.scope,
    path: s.path,
    label: s.label,
    shadowed: s.shadowed,
    warnings: s.warnings,
  };
}

/**
 * Servers from one host, or from every host with a config file (`auto`). A name defined in
 * several hosts is checked once when every definition is identical; otherwise each host's
 * definition is checked as `<name>@<host>`.
 */
export function loadCliConfig(host: CliHost, ctx: LoaderContext): CliConfig {
  const discovery = discoverMcpConfigs(ctx, host === 'auto' ? MCP_HOSTS : [host]);
  const results =
    host === 'auto'
      ? discovery.hosts.filter((h) => discovery.detected.includes(h.host))
      : discovery.hosts;

  const byName = new Map<string, LoadedServer[]>();
  const disabled: CliConfig['disabled'] = [];
  for (const r of results) {
    for (const s of r.servers) {
      if (s.disabled) {
        disabled.push({ name: s.name, host: s.host, path: s.path });
        continue;
      }
      byName.set(s.name, [...(byName.get(s.name) ?? []), s]);
    }
  }

  const servers: Record<string, McpServerConfig> = {};
  const origins: Record<string, ServerOriginInfo[]> = {};
  for (const [name, defs] of byName) {
    const first = JSON.stringify(defs[0]!.config);
    if (defs.every((d) => JSON.stringify(d.config) === first)) {
      servers[name] = defs[0]!.config;
      origins[name] = defs.map(originOf);
      continue;
    }
    for (const d of defs) {
      servers[`${name}@${d.host}`] = d.config;
      origins[`${name}@${d.host}`] = [originOf(d)];
    }
  }

  return {
    hosts: results.map((r) => r.host),
    servers,
    origins,
    sources: [...new Set(results.flatMap((r) => r.files.map((f) => f.path)))],
    files: results.flatMap((r) => r.files),
    searched: discovery.hosts.flatMap((r) => r.searched),
    disabled,
    unreadable: results.flatMap((r) => r.unreadable),
    skipped: results.flatMap((r) => r.skipped),
  };
}

export type NameMatch =
  | { kind: 'match'; name: string }
  | { kind: 'ambiguous'; names: string[] }
  | { kind: 'none' };

/**
 * A server named the way the user wrote it: the check name, `<name>@<host>` for a server
 * checked under its plain name, or the plain name when only one check carries it.
 */
export function resolveServerName(config: CliConfig, requested: string): NameMatch {
  if (Object.hasOwn(config.servers, requested)) return { kind: 'match', name: requested };
  const at = requested.lastIndexOf('@');
  const host = at > 0 ? requested.slice(at + 1) : '';
  const [base, onHost] = isMcpHostId(host)
    ? [requested.slice(0, at), host]
    : [requested, undefined];
  const names = Object.keys(config.origins).filter((check) =>
    config.origins[check]!.some((o) => o.name === base && (!onHost || o.host === onHost)),
  );
  if (names.length === 1) return { kind: 'match', name: names[0]! };
  return names.length ? { kind: 'ambiguous', names } : { kind: 'none' };
}

/** The winning layer in words, e.g. "Cursor .cursor/mcp.json, overriding Cursor ~/.cursor/mcp.json". */
export function originText(origin: ServerOriginInfo): string {
  const over = origin.shadowed.length
    ? `, overriding ${origin.shadowed.map((s) => s.label).join(', ')}`
    : '';
  return `${origin.label}${over}`;
}
