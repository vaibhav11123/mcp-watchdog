import * as path from 'path';
import {
  expandWorkspaceVars,
  extractServersBlock,
  normalizeServerEntry,
  type ExpandVarsContext,
  type McpServerConfig,
} from '../packages/core/src/config/entry';

export {
  expandWorkspaceVars,
  extractServersBlock,
  monitorUpstream,
  normalizeServerEntry,
  recorderUpstream,
  watchdogLayerOf,
  watchdogLayers,
  type ExpandVarsContext,
  type McpServerConfig,
  type StdioCommandLine,
  type WatchdogLayer,
} from '../packages/core/src/config/entry';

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
