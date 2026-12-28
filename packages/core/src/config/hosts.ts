/**
 * Where each host keeps its MCP servers and how its entry fields map onto Watchdog's
 * normalised entry. Every format here is the host's documented one.
 */
import { extractServersBlock } from './entry';
import type { PosixExpandOptions } from './expand';
import {
  claudeCodeProjectPath,
  claudeCodeUserPath,
  claudeDesktopPath,
  codexProjectPath,
  codexUserPath,
  copilotUserPath,
  cursorProjectPath,
  cursorUserPath,
  geminiProjectPath,
  geminiUserPath,
  samePath,
  vscodeProjectPath,
  vscodeUserPath,
  windsurfUserPath,
} from './paths';
import type { ConfigLayerKind, LoaderContext, McpHostId, SkipReason } from './types';

export type RawEntries = Record<string, unknown>;

/** `absent`: the file exists but holds no section for this layer (e.g. no `projects[<cwd>]`). */
export type LayerEntries = RawEntries | 'absent' | 'invalid_shape';

export interface LayerSpec {
  layer: ConfigLayerKind;
  scope: string;
  label: string;
  format: 'json' | 'toml';
  path(ctx: LoaderContext): string;
  entries(doc: unknown, ctx: LoaderContext): LayerEntries;
  /** Shell-style expansion this layer documents, on top of the editor `${env:NAME}` form. */
  posix?: (ctx: LoaderContext) => PosixExpandOptions;
  /** A reason to skip the whole file, given the parsed documents of the host's other layers. */
  gate?(ctx: LoaderContext, docOf: (spec: LayerSpec) => unknown): SkipReason | null;
}

export interface AdaptedEntry {
  entry: Record<string, unknown>;
  warnings: string[];
  disabled: boolean;
}

export type AdaptResult = AdaptedEntry | { skip: SkipReason; detail?: string };

export interface HostSpec {
  host: McpHostId;
  /** Lowest precedence first. */
  layers: LayerSpec[];
  adapt(raw: Record<string, unknown>, ctx: LoaderContext): AdaptResult;
  /** Servers the host turns off outside the entry itself (Claude Code, Gemini CLI lists). */
  disabledBy?(
    ctx: LoaderContext,
    docOf: (spec: LayerSpec) => unknown,
    layer: LayerSpec,
  ): (name: string) => boolean;
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** `servers` (VS Code) or `mcpServers` (everyone else); a file without either has no servers. */
function mcpFileEntries(doc: unknown): LayerEntries {
  if (!isObject(doc)) return 'invalid_shape';
  const raw = doc.servers ?? doc.mcpServers;
  if (raw === undefined) return {};
  return extractServersBlock(doc) ?? 'invalid_shape';
}

/** A key in a settings file that holds much more than MCP (`~/.claude.json`, Gemini settings). */
function keyEntries(doc: unknown, key: string): LayerEntries {
  if (!isObject(doc)) return 'invalid_shape';
  const block = doc[key];
  if (block === undefined) return {};
  return isObject(block) ? block : 'invalid_shape';
}

/** The `projects[<abs path>]` entry for the cwd, as Claude Code and Codex key them. */
function projectEntry(doc: unknown, ctx: LoaderContext): Record<string, unknown> | undefined {
  if (!isObject(doc) || !isObject(doc.projects)) return undefined;
  for (const [key, value] of Object.entries(doc.projects)) {
    if (samePath(key, ctx.cwd, ctx.platform) && isObject(value)) return value;
  }
  return undefined;
}

function stringList(v: unknown): string[] | undefined {
  return Array.isArray(v) ? v.filter((n): n is string => typeof n === 'string') : undefined;
}

const UNSUPPORTED_TYPES = new Set(['ws', 'websocket', 'sdk']);
const HTTP_ALIASES = new Set(['streamable-http', 'streamableHttp', 'streamable_http']);

/** Shared field mapping: type aliases, unsupported transports, `disabled: true`. */
function adaptCommon(raw: Record<string, unknown>): AdaptResult {
  const entry = { ...raw };
  const type = typeof entry.type === 'string' ? entry.type : undefined;
  if (type && UNSUPPORTED_TYPES.has(type)) return { skip: 'unsupported_transport', detail: type };
  if (type === 'local') entry.type = 'stdio';
  if (type && HTTP_ALIASES.has(type)) entry.type = 'http';
  return { entry, warnings: [], disabled: raw.disabled === true };
}

function adaptWindsurf(raw: Record<string, unknown>): AdaptResult {
  const common = adaptCommon(raw);
  if ('skip' in common) return common;
  const e = common.entry;
  if (typeof e.serverUrl === 'string' && typeof e.url !== 'string') e.url = e.serverUrl;
  return common;
}

/** Claude Code refuses a remote entry without `type`, so it is never started there. */
function adaptClaudeCode(raw: Record<string, unknown>): AdaptResult {
  if (typeof raw.url === 'string' && raw.type === undefined && raw.command === undefined) {
    return { skip: 'rejected_by_host', detail: 'missing_type' };
  }
  return adaptCommon(raw);
}

/** Gemini CLI: `httpUrl` is Streamable HTTP, `url` is SSE unless `type` says otherwise. */
function adaptGemini(raw: Record<string, unknown>): AdaptResult {
  const common = adaptCommon(raw);
  if ('skip' in common) return common;
  const e = common.entry;
  if (typeof e.httpUrl === 'string' && e.httpUrl) {
    e.url = e.httpUrl;
    e.type = 'http';
  } else if (typeof e.url === 'string' && e.url && e.type !== 'http') {
    e.type = 'sse';
  }
  return common;
}

/**
 * Codex `[mcp_servers.<name>]`: stdio (`command`, `args`, `env`, `cwd`) or Streamable HTTP
 * (`url`, `http_headers`, `env_http_headers`, `bearer_token_env_var`), `enabled = false` off.
 */
function adaptCodex(raw: Record<string, unknown>, ctx: LoaderContext): AdaptResult {
  const common = adaptCommon(raw);
  if ('skip' in common) return common;
  const e = common.entry;
  common.disabled = raw.enabled === false;
  if (Array.isArray(raw.env_vars)) {
    // Forwarded from Codex's own environment; the probe needs them in the child env too.
    const env: Record<string, string> = isObject(raw.env)
      ? { ...(raw.env as Record<string, string>) }
      : {};
    for (const item of raw.env_vars) {
      const name = typeof item === 'string' ? item : isObject(item) ? item.name : undefined;
      if (typeof name !== 'string') continue;
      if (isObject(item) && item.source === 'remote') continue;
      const v = ctx.env[name];
      if (v === undefined) common.warnings.push(`missing_env:${name}`);
      else env[name] = v;
    }
    e.env = env;
  }
  if (typeof e.url === 'string') {
    e.type = 'http';
    const headers: Record<string, string> = {};
    if (isObject(raw.http_headers)) {
      for (const [k, v] of Object.entries(raw.http_headers)) {
        if (typeof v === 'string') headers[k] = v;
      }
    }
    if (isObject(raw.env_http_headers)) {
      for (const [k, envName] of Object.entries(raw.env_http_headers)) {
        if (typeof envName !== 'string') continue;
        const v = ctx.env[envName];
        if (v === undefined) common.warnings.push(`missing_env:${envName}`);
        else headers[k] = v;
      }
    }
    if (typeof raw.bearer_token_env_var === 'string') {
      const v = ctx.env[raw.bearer_token_env_var];
      if (v === undefined) common.warnings.push(`missing_env:${raw.bearer_token_env_var}`);
      else headers.Authorization = `Bearer ${v}`;
    }
    e.headers = Object.keys(headers).length ? headers : undefined;
  }
  return common;
}

const POSIX_CLAUDE = (): PosixExpandOptions => ({ bare: false, defaults: true, missing: 'keep' });
const POSIX_COPILOT = (): PosixExpandOptions => ({ bare: true, defaults: true, missing: 'keep' });
const POSIX_GEMINI = (ctx: LoaderContext): PosixExpandOptions => ({
  bare: true,
  defaults: false,
  missing: 'empty',
  percent: ctx.platform === 'win32',
});

function codexTrusted(ctx: LoaderContext, userDoc: unknown): boolean {
  return projectEntry(userDoc, ctx)?.trust_level === 'trusted';
}

const codexUser: LayerSpec = {
  layer: 'user',
  scope: 'user',
  label: 'Codex ~/.codex/config.toml',
  format: 'toml',
  path: codexUserPath,
  entries: (doc) => keyEntries(doc, 'mcp_servers'),
};

const claudeUser: LayerSpec = {
  layer: 'user',
  scope: 'user',
  label: 'Claude Code user (~/.claude.json)',
  format: 'json',
  path: claudeCodeUserPath,
  entries: (doc) => keyEntries(doc, 'mcpServers'),
  posix: POSIX_CLAUDE,
};

const geminiUser: LayerSpec = {
  layer: 'user',
  scope: 'user',
  label: 'Gemini CLI ~/.gemini/settings.json',
  format: 'json',
  path: geminiUserPath,
  entries: (doc) => keyEntries(doc, 'mcpServers'),
  posix: POSIX_GEMINI,
};

const geminiProject: LayerSpec = {
  layer: 'project',
  scope: 'workspace',
  label: 'Gemini CLI .gemini/settings.json',
  format: 'json',
  path: geminiProjectPath,
  entries: (doc) => keyEntries(doc, 'mcpServers'),
  posix: POSIX_GEMINI,
};

export const HOST_SPECS: Record<McpHostId, HostSpec> = {
  cursor: {
    host: 'cursor',
    layers: [
      {
        layer: 'user',
        scope: 'global',
        label: 'Cursor ~/.cursor/mcp.json',
        format: 'json',
        path: cursorUserPath,
        entries: mcpFileEntries,
      },
      {
        layer: 'project',
        scope: 'project',
        label: 'Cursor .cursor/mcp.json',
        format: 'json',
        path: cursorProjectPath,
        entries: mcpFileEntries,
      },
    ],
    adapt: adaptCommon,
  },
  vscode: {
    host: 'vscode',
    layers: [
      {
        layer: 'user',
        scope: 'copilot-cli',
        label: 'Copilot CLI ~/.copilot/mcp-config.json',
        format: 'json',
        path: copilotUserPath,
        entries: mcpFileEntries,
        posix: POSIX_COPILOT,
      },
      {
        layer: 'user',
        scope: 'user',
        label: 'VS Code user mcp.json',
        format: 'json',
        path: vscodeUserPath,
        entries: mcpFileEntries,
      },
      {
        layer: 'project',
        scope: 'workspace',
        label: 'VS Code .vscode/mcp.json',
        format: 'json',
        path: vscodeProjectPath,
        entries: mcpFileEntries,
      },
    ],
    adapt: adaptCommon,
  },
  windsurf: {
    host: 'windsurf',
    layers: [
      {
        layer: 'user',
        scope: 'global',
        label: 'Windsurf ~/.codeium/windsurf/mcp_config.json',
        format: 'json',
        path: windsurfUserPath,
        entries: mcpFileEntries,
      },
    ],
    adapt: adaptWindsurf,
  },
  'claude-code': {
    host: 'claude-code',
    layers: [
      claudeUser,
      {
        layer: 'project',
        scope: 'project',
        label: 'Claude Code project (.mcp.json)',
        format: 'json',
        path: claudeCodeProjectPath,
        entries: (doc) => keyEntries(doc, 'mcpServers'),
        posix: POSIX_CLAUDE,
      },
      {
        layer: 'workspace',
        scope: 'local',
        label: 'Claude Code local (~/.claude.json projects)',
        format: 'json',
        path: claudeCodeUserPath,
        entries: (doc, ctx) => {
          if (!isObject(doc)) return 'invalid_shape';
          const project = projectEntry(doc, ctx);
          if (!project || project.mcpServers === undefined) return 'absent';
          return isObject(project.mcpServers) ? project.mcpServers : 'invalid_shape';
        },
        posix: POSIX_CLAUDE,
      },
    ],
    adapt: adaptClaudeCode,
    disabledBy: (ctx, docOf, layer) => {
      const project = projectEntry(docOf(claudeUser), ctx);
      const list = layer.scope === 'project' ? 'disabledMcpjsonServers' : 'disabledMcpServers';
      const names = stringList(project?.[list]) ?? [];
      return (name) => names.includes(name);
    },
  },
  'claude-desktop': {
    host: 'claude-desktop',
    layers: [
      {
        layer: 'user',
        scope: 'user',
        label: 'Claude Desktop claude_desktop_config.json',
        format: 'json',
        path: claudeDesktopPath,
        entries: (doc) => keyEntries(doc, 'mcpServers'),
      },
    ],
    adapt: adaptCommon,
  },
  codex: {
    host: 'codex',
    layers: [
      codexUser,
      {
        layer: 'project',
        scope: 'project',
        label: 'Codex .codex/config.toml',
        format: 'toml',
        path: codexProjectPath,
        entries: (doc) => keyEntries(doc, 'mcp_servers'),
        gate: (ctx, docOf) => (codexTrusted(ctx, docOf(codexUser)) ? null : 'untrusted_project'),
      },
    ],
    adapt: adaptCodex,
  },
  gemini: {
    host: 'gemini',
    layers: [geminiUser, geminiProject],
    adapt: adaptGemini,
    disabledBy: (_ctx, docOf) => {
      // Gemini merges settings with the workspace file over the user file.
      const mcp = [docOf(geminiProject), docOf(geminiUser)]
        .map((doc) => (isObject(doc) && isObject(doc.mcp) ? doc.mcp : undefined))
        .find((m) => m !== undefined);
      const excluded = stringList(mcp?.excluded) ?? [];
      const allowed = stringList(mcp?.allowed);
      return (name) =>
        excluded.includes(name) || (allowed !== undefined && !allowed.includes(name));
    },
  },
};
