import type { McpServerConfig } from './entry';

export const MCP_HOSTS = [
  'cursor',
  'vscode',
  'windsurf',
  'claude-code',
  'claude-desktop',
  'codex',
  'gemini',
] as const;

export type McpHostId = (typeof MCP_HOSTS)[number];

/**
 * Where a config file applies, from least to most specific:
 * - `user`: every project for this person (`~/.cursor/mcp.json`, `~/.claude.json` top level).
 * - `project`: a file inside the project folder, usually committed (`.cursor/mcp.json`,
 *   `.mcp.json`, `.gemini/settings.json`).
 * - `workspace`: private to this person and this project, stored outside it (Claude Code local
 *   scope under `projects[<path>]` in `~/.claude.json`).
 *
 * Within one host the more specific layer wins a server name.
 */
export type ConfigLayerKind = 'user' | 'project' | 'workspace';

export const LAYER_PRECEDENCE: readonly ConfigLayerKind[] = ['workspace', 'project', 'user'];

/** Everything a loader reads from the machine, injectable so tests never touch the real home. */
export interface LoaderContext {
  cwd: string;
  home: string;
  platform: NodeJS.Platform;
  env: Readonly<Record<string, string | undefined>>;
  /** Defaults to `fs.readFileSync(path, 'utf8')`. Throw an `ENOENT` error for a missing file. */
  readFile?: (filePath: string) => string;
}

export interface ConfigSourceRef {
  host: McpHostId;
  layer: ConfigLayerKind;
  /** The host's own name for this layer, e.g. Claude Code `local`, Gemini `workspace`. */
  scope: string;
  path: string;
  label: string;
}

/** How Watchdog shows a server without its secrets: values that came from env stay unexpanded. */
export interface ServerDisplay {
  command?: string;
  /** Secret-looking flags redacted. */
  args?: string[];
  /** Without userinfo, query or fragment. */
  url?: string;
  envNames: string[];
  headerNames: string[];
  /** Watchdog wrappers around the command (ADR 0008), outermost first. */
  watchdogLayers?: Array<'record' | 'guard'>;
}

export interface LoadedServer extends ConfigSourceRef {
  name: string;
  transport: McpServerConfig['type'];
  /**
   * The expanded config the probe launches. It can hold env and header values, so it is
   * non-enumerable: `JSON.stringify` of a loader result never includes it.
   */
  readonly config: McpServerConfig;
  display: ServerDisplay;
  disabled: boolean;
  /** Names only, e.g. `missing_env:API_KEY`, `needs_input:token`. */
  warnings: string[];
  /** Lower-precedence definitions of the same name in this host that this entry overrides. */
  shadowed: ConfigSourceRef[];
}

export type UnreadableReason = 'read_error' | 'empty' | 'syntax' | 'invalid_shape';

export interface UnreadableConfig extends ConfigSourceRef {
  reason: UnreadableReason;
  /** Error code for `read_error` (e.g. `EACCES`); never file content. */
  code?: string;
  line?: number;
  column?: number;
}

export type SkipReason =
  | 'invalid_entry'
  /** The host itself refuses the entry (`detail` says why, e.g. `missing_type`). */
  | 'rejected_by_host'
  | 'unsupported_transport'
  | 'untrusted_project'
  | 'same_file_as_user';

export interface SkippedConfig extends ConfigSourceRef {
  /** Absent when the whole file is skipped. */
  name?: string;
  reason: SkipReason;
  detail?: string;
}

export interface ConfigFileSummary extends ConfigSourceRef {
  serverCount: number;
}

export interface HostConfigResult {
  host: McpHostId;
  /** Layers in precedence order, highest first. */
  precedence: ConfigLayerKind[];
  /** Every path this host reads, found or not. */
  searched: ConfigSourceRef[];
  /** Files that exist and parsed, lowest precedence first. */
  files: ConfigFileSummary[];
  /** One entry per server name: the definition that won. Sorted by name. */
  servers: LoadedServer[];
  unreadable: UnreadableConfig[];
  skipped: SkippedConfig[];
}

export interface DiscoveryResult {
  /** Hosts with at least one config file on disk (readable or not). */
  detected: McpHostId[];
  hosts: HostConfigResult[];
}
