import * as path from 'path';

export type McpServerConfig =
  | {
      type: 'stdio';
      command: string;
      args?: string[];
      env?: Record<string, string>;
      cwd?: string;
    }
  | {
      type: 'http';
      url: string;
      headers?: Record<string, string>;
    }
  | {
      type: 'sse';
      url: string;
      headers?: Record<string, string>;
    };

/** Project mcp.json paths for every workspace folder root (multi-root safe). */
export function projectMcpJsonPaths(folderRoots: string[]): string[] {
  const out: string[] = [];
  for (const root of folderRoots) {
    out.push(path.join(root, '.vscode', 'mcp.json'), path.join(root, '.cursor', 'mcp.json'));
  }
  return out;
}

export interface McpConfig {
  servers: Record<string, McpServerConfig>;
}

export type McpConfigStatus =
  | { kind: 'restricted' }
  | { kind: 'no_workspace' }
  | { kind: 'no_config' }
  | { kind: 'empty_servers'; sources: string[] }
  | { kind: 'untrusted'; sources: string[]; serverCount: number }
  | { kind: 'ok'; sources: string[] };

export interface ServerOrigin {
  path: string;
  label: string;
}

export interface McpConfigResult {
  status: McpConfigStatus;
  config: McpConfig | null;
  /** Winning layer path per server name (later layers overwrite). */
  origins?: Record<string, ServerOrigin>;
}

export type ParseConfigResult =
  | { ok: true; servers: Record<string, McpServerConfig> }
  | { ok: false; error: 'syntax' | 'no_block' };

export interface ConfigLayer {
  servers: Record<string, McpServerConfig>;
  label: string;
  /** Absolute path to the config file (required for Remove / Fix open). */
  path: string;
}

const WORKSPACE_FOLDER = /\$\{workspaceFolder\}/g;
const USER_HOME = /\$\{userHome\}/g;
const ENV_VAR = /\$\{env:([A-Za-z_][A-Za-z0-9_]*)\}/g;

export interface ExpandVarsContext {
  workspaceRoot?: string;
  userHome?: string;
  env?: NodeJS.ProcessEnv;
}

/**
 * Expand VS Code-style placeholders used in mcp.json.
 * Supports `${workspaceFolder}`, `${userHome}`, `${env:NAME}`.
 * Missing env vars are left as the literal `${env:NAME}` (never logged as values elsewhere).
 * `${input:…}` is intentionally not expanded.
 */
export function expandWorkspaceVars<V>(
  value: V,
  workspaceRootOrCtx: string | undefined | ExpandVarsContext,
): V {
  const ctx: ExpandVarsContext =
    typeof workspaceRootOrCtx === 'object' && workspaceRootOrCtx !== null
      ? workspaceRootOrCtx
      : { workspaceRoot: workspaceRootOrCtx };

  const expandString = (s: string): string => {
    let out = s;
    if (ctx.workspaceRoot) out = out.replace(WORKSPACE_FOLDER, ctx.workspaceRoot);
    if (ctx.userHome) out = out.replace(USER_HOME, ctx.userHome);
    const env = ctx.env ?? process.env;
    out = out.replace(ENV_VAR, (match, name: string) => {
      const v = env[name];
      return v !== undefined && v !== '' ? v : match;
    });
    return out;
  };

  if (typeof value === 'string') return expandString(value) as V;
  if (Array.isArray(value)) return value.map((item) => expandWorkspaceVars(item, ctx)) as V;
  if (value !== null && typeof value === 'object') {
    const o = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(o)) out[key] = expandWorkspaceVars(o[key], ctx);
    return out as V;
  }
  return value;
}

export function extractServersBlock(parsed: unknown): Record<string, unknown> | null {
  if (!parsed || typeof parsed !== 'object') return null;
  const o = parsed as Record<string, unknown>;
  const block = o.servers ?? o.mcpServers;
  if (!block || typeof block !== 'object' || Array.isArray(block)) return null;
  return block as Record<string, unknown>;
}

export interface StdioCommandLine {
  command: string;
  args: string[];
}

/**
 * One Watchdog wrapper around a stdio command: `<node> <watchdog cli> record|guard ... -- <cmd>`.
 * `head` is the wrapper's own argv up to and including `--`; `inner` is the command it wraps,
 * or null when nothing follows `--` (a wrapper Watchdog cannot edit safely).
 */
export interface WatchdogLayer {
  kind: 'record' | 'guard';
  command: string;
  head: string[];
  inner: StdioCommandLine | null;
}

function isWatchdogCliPath(arg: string | undefined): boolean {
  const cli = (arg ?? '').replace(/\\/g, '/');
  return cli.endsWith('/dist/cli.js') || cli.endsWith('/bin/mcp-watchdog.mjs');
}

/** The Watchdog wrapper a command line starts with, or null for any other command. */
export function watchdogLayerOf(line: { command?: unknown; args?: unknown }): WatchdogLayer | null {
  if (typeof line.command !== 'string' || !Array.isArray(line.args)) return null;
  if (!line.args.every((a) => typeof a === 'string')) return null;
  const args = line.args as string[];
  if (!isWatchdogCliPath(args[0])) return null;
  const sep = args.indexOf('--');
  const ownArgs = sep >= 0 ? args.slice(1, sep) : args.slice(1);
  const kind: WatchdogLayer['kind'] | null =
    args[1] === 'record' ? 'record' : ownArgs.includes('guard') ? 'guard' : null;
  if (!kind) return null;
  const innerCommand = sep >= 0 ? args[sep + 1] : undefined;
  return {
    kind,
    command: line.command,
    head: sep >= 0 ? args.slice(0, sep + 1) : args.slice(),
    inner: innerCommand ? { command: innerCommand, args: args.slice(sep + 2) } : null,
  };
}

const MAX_LAYERS = 4;

/**
 * Splits an entry's command into its Watchdog wrapper layers, outermost first, and the command
 * they wrap. `complete` is false when a layer has nothing after `--`; `inner` is then the
 * command line of the last layer that could be read.
 */
export function watchdogLayers(entry: unknown): {
  layers: WatchdogLayer[];
  inner: StdioCommandLine | null;
  complete: boolean;
} {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    return { layers: [], inner: null, complete: true };
  }
  const e = entry as Record<string, unknown>;
  if (typeof e.command !== 'string') return { layers: [], inner: null, complete: true };
  let line: StdioCommandLine = {
    command: e.command,
    args: Array.isArray(e.args) ? (e.args as unknown[]).map(String) : [],
  };
  const layers: WatchdogLayer[] = [];
  for (let layer = watchdogLayerOf(e); layer; layer = watchdogLayerOf(line)) {
    layers.push(layer);
    if (!layer.inner || layers.length > MAX_LAYERS) return { layers, inner: line, complete: false };
    line = layer.inner;
  }
  return { layers, inner: line, complete: true };
}

/**
 * The upstream server of an entry wrapped as `<node> <watchdog cli> record ... -- <cmd> [args]`,
 * or null when the entry is not a recorder wrapper. The upstream may itself be the Catalog Guard
 * wrapper: the recorder is always the outermost layer.
 */
export function recorderUpstream(
  entry: unknown,
): { command: string; args: string[]; env?: unknown; cwd?: unknown } | null {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null;
  const e = entry as Record<string, unknown>;
  const layer = watchdogLayerOf(e);
  if (layer?.kind !== 'record' || !layer.inner) return null;
  return { ...layer.inner, env: e.env, cwd: e.cwd };
}

/**
 * The command Watchdog's own monitor launches for a recorded entry: the recorder and a Catalog
 * Guard inside it are both unwrapped, so health probes never land in the host's recording and
 * never pass through the guard. Null when the entry is not recorded.
 */
export function monitorUpstream(
  entry: unknown,
): { command: string; args: string[]; env?: unknown; cwd?: unknown } | null {
  const upstream = recorderUpstream(entry);
  if (!upstream) return null;
  const guard = watchdogLayerOf(upstream);
  return guard?.kind === 'guard' && guard.inner ? { ...upstream, ...guard.inner } : upstream;
}

export function normalizeServerEntry(entry: unknown): McpServerConfig | null {
  if (!entry || typeof entry !== 'object') return null;
  const upstream = monitorUpstream(entry);
  const e = upstream
    ? { ...(entry as Record<string, unknown>), ...upstream }
    : (entry as Record<string, unknown>);

  const explicitType = e.type;
  const transport = typeof e.transport === 'string' ? e.transport : undefined;
  const wantsSse = explicitType === 'sse' || transport === 'sse';
  const hasUrl = typeof e.url === 'string' && e.url.length > 0;

  if (explicitType === 'http' || explicitType === 'sse' || hasUrl) {
    const url = hasUrl ? (e.url as string) : '';
    if (!url) return null;
    const headers =
      e.headers && typeof e.headers === 'object' && !Array.isArray(e.headers)
        ? (e.headers as Record<string, string>)
        : undefined;
    if (wantsSse) {
      return { type: 'sse', url, headers };
    }
    return { type: 'http', url, headers };
  }

  const command = typeof e.command === 'string' ? e.command : '';
  if (!command) return null;

  return {
    type: 'stdio',
    command,
    args: Array.isArray(e.args) ? (e.args as string[]) : undefined,
    env:
      e.env && typeof e.env === 'object' && !Array.isArray(e.env)
        ? (e.env as Record<string, string>)
        : undefined,
    cwd: typeof e.cwd === 'string' ? e.cwd : undefined,
  };
}

export function parseConfigFile(
  raw: string,
  workspaceRoot?: string,
  expandCtx?: Omit<ExpandVarsContext, 'workspaceRoot'>,
): ParseConfigResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, error: 'syntax' };
  }

  const block = extractServersBlock(parsed);
  if (!block) return { ok: false, error: 'no_block' };

  const ctx: ExpandVarsContext = {
    workspaceRoot,
    userHome: expandCtx?.userHome,
    env: expandCtx?.env,
  };

  const servers: Record<string, McpServerConfig> = {};
  for (const key of Object.keys(block)) {
    const normalized = normalizeServerEntry(block[key]);
    if (normalized) {
      servers[key] = expandWorkspaceVars(normalized, ctx);
    }
  }
  return { ok: true, servers };
}

export function mergeConfigLayers(layers: (ConfigLayer | null)[]): {
  merged: Record<string, McpServerConfig>;
  sources: string[];
  origins: Record<string, ServerOrigin>;
} {
  const merged: Record<string, McpServerConfig> = {};
  const sources: string[] = [];
  const origins: Record<string, ServerOrigin> = {};
  for (const layer of layers) {
    if (!layer) continue;
    sources.push(layer.label);
    for (const [name, cfg] of Object.entries(layer.servers)) {
      merged[name] = cfg;
      origins[name] = { path: layer.path, label: layer.label };
    }
  }
  return { merged, sources: [...new Set(sources)], origins };
}

export function emptyViewMessage(status: McpConfigStatus): string {
  switch (status.kind) {
    case 'restricted':
      return 'Restricted Mode: Watchdog does not read MCP config or start servers in a folder you have not trusted.';
    case 'no_workspace':
      return 'Open a folder to monitor MCP servers.';
    case 'no_config':
      return 'Add MCP config: .vscode/mcp.json or .cursor/mcp.json (workspace), or globals ~/.cursor/mcp.json, VS Code User mcp.json, Windsurf, Claude Code (~/.claude.json), Claude Desktop.';
    case 'empty_servers':
      return 'mcp.json found but no valid servers. Use a "servers" or "mcpServers" object with stdio (command), http (url), or sse (url) entries.';
    case 'untrusted':
      return 'Approval required before Watchdog connects. Review these servers in Overview to run the first check.';
    default:
      return '';
  }
}
