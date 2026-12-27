/**
 * Pure, reversible MCP config wrapping & backup/restore helpers for Watchdog Catalog Guard.
 * Zero `vscode` module imports — safe in unit tests, CLI, and extension host.
 * Never logs or returns secret env/header values.
 */

import * as fs from 'fs';
import * as path from 'path';
import { watchdogLayers, type StdioCommandLine, type WatchdogLayer } from './config-core';

export interface GuardWrapPreview {
  ok: true;
  serverName: string;
  configPath: string;
  rootKey: 'servers' | 'mcpServers';
  beforeSummary: string;
  afterSummary: string;
  wrappedEntry: Record<string, unknown>;
  originalEntry: Record<string, unknown>;
}

export interface GuardWrapFailure {
  ok: false;
  reason:
    | 'malformed_config'
    | 'missing_servers_block'
    | 'server_not_found'
    | 'http_sse_unsupported_in_stdio_guard_v1'
    | 'already_guarded'
    | 'unrecognised_wrapper';
  detail: string;
}

/**
 * Where Catalog Guard sits in an entry's wrapper stack. Watchdog edits exactly two shapes besides
 * a bare server: `guard → server` and `record → guard → server`. Anything else it leaves alone.
 */
type GuardPlacement =
  | { kind: 'none'; recorder: WatchdogLayer | null }
  | { kind: 'outermost'; guard: WatchdogLayer }
  | { kind: 'inside_recorder'; recorder: WatchdogLayer; guard: WatchdogLayer }
  | { kind: 'unrecognised'; detail: string };

function describeStack(layers: readonly WatchdogLayer[]): string {
  return [...layers.map((l) => l.kind), 'server'].join(' → ');
}

function guardPlacement(entry: unknown): GuardPlacement {
  const { layers, complete } = watchdogLayers(entry);
  const stack = describeStack(layers);
  if (!complete) {
    return { kind: 'unrecognised', detail: `a Watchdog wrapper with no server command (${stack})` };
  }
  const [first, second, third] = layers;
  if (!first) return { kind: 'none', recorder: null };
  if (first.kind === 'guard' && !second) return { kind: 'outermost', guard: first };
  if (first.kind === 'record' && !second) return { kind: 'none', recorder: first };
  if (first.kind === 'record' && second?.kind === 'guard' && !third) {
    return { kind: 'inside_recorder', recorder: first, guard: second };
  }
  return { kind: 'unrecognised', detail: `wrappers in an order Watchdog does not edit (${stack})` };
}

function withCommandLine(
  entry: Record<string, unknown>,
  line: StdioCommandLine,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...entry, command: line.command };
  if (line.args.length > 0) out.args = line.args;
  else delete out.args;
  return out;
}

/** True when the entry runs through Catalog Guard, on its own or inside an investigation recorder. */
export function isGuardedRawEntry(entry: unknown): boolean {
  const p = guardPlacement(entry);
  return p.kind === 'outermost' || p.kind === 'inside_recorder';
}

/**
 * The entry with only its Catalog Guard layer removed: a recorder around the guard keeps
 * recording the server directly. Null when the entry has no guard layer Watchdog can remove.
 */
export function unwrapGuardedRawEntry(entry: unknown): Record<string, unknown> | null {
  const p = guardPlacement(entry);
  const e = entry as Record<string, unknown>;
  if (p.kind === 'outermost') return withCommandLine(e, p.guard.inner!);
  if (p.kind === 'inside_recorder') {
    return withCommandLine(e, {
      command: p.recorder.command,
      args: [...p.recorder.head, p.guard.inner!.command, ...p.guard.inner!.args],
    });
  }
  return null;
}

function summarizeCommandEntry(entry: Record<string, unknown>): string {
  const cmd = typeof entry.command === 'string' ? entry.command : '';
  const args = Array.isArray(entry.args) ? (entry.args as unknown[]).map(String) : [];
  const envKeys =
    entry.env && typeof entry.env === 'object' && !Array.isArray(entry.env)
      ? Object.keys(entry.env as Record<string, unknown>)
      : [];
  const base = [cmd, ...args].filter(Boolean).join(' ');
  return envKeys.length > 0 ? `${base} (env keys: ${envKeys.join(', ')})` : base;
}

export function previewGuardWrapForConfig(args: {
  rawJson: string;
  configPath: string;
  serverName: string;
  nodeExecutable: string;
  cliEntryPath: string;
  extraEnv?: Record<string, string>;
}): GuardWrapPreview | GuardWrapFailure {
  let parsed: unknown;
  try {
    parsed = JSON.parse(args.rawJson);
  } catch (err) {
    return {
      ok: false,
      reason: 'malformed_config',
      detail: err instanceof Error ? err.message : 'Invalid JSON',
    };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return {
      ok: false,
      reason: 'missing_servers_block',
      detail: 'Config root is not a JSON object',
    };
  }
  const root = parsed as Record<string, unknown>;
  const rootKey: 'servers' | 'mcpServers' | null =
    root.servers && typeof root.servers === 'object' && !Array.isArray(root.servers)
      ? 'servers'
      : root.mcpServers && typeof root.mcpServers === 'object' && !Array.isArray(root.mcpServers)
        ? 'mcpServers'
        : null;
  if (!rootKey) {
    return {
      ok: false,
      reason: 'missing_servers_block',
      detail: 'No servers or mcpServers object found',
    };
  }

  const block = root[rootKey] as Record<string, unknown>;
  const entry = block[args.serverName];
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    return {
      ok: false,
      reason: 'server_not_found',
      detail: `Server "${args.serverName}" not found in ${rootKey}`,
    };
  }

  const e = entry as Record<string, unknown>;
  if (
    e.type === 'http' ||
    e.type === 'sse' ||
    e.transport === 'sse' ||
    (typeof e.url === 'string' && e.url.length > 0)
  ) {
    return {
      ok: false,
      reason: 'http_sse_unsupported_in_stdio_guard_v1',
      detail: `Server "${args.serverName}" uses HTTP/SSE; Catalog Guard v1 wraps stdio servers only.`,
    };
  }

  const placement = guardPlacement(e);
  if (placement.kind === 'outermost' || placement.kind === 'inside_recorder') {
    return {
      ok: false,
      reason: 'already_guarded',
      detail: `Server "${args.serverName}" is already routed through Watchdog Catalog Guard.`,
    };
  }
  if (placement.kind === 'unrecognised') {
    return {
      ok: false,
      reason: 'unrecognised_wrapper',
      detail: `Server "${args.serverName}" runs through ${placement.detail}. Watchdog leaves it untouched.`,
    };
  }

  const origCmd = typeof e.command === 'string' ? e.command : '';
  if (!origCmd) {
    return {
      ok: false,
      reason: 'malformed_config',
      detail: `Server "${args.serverName}" has no stdio command field.`,
    };
  }
  const origArgs = Array.isArray(e.args) ? (e.args as unknown[]).map(String) : [];
  // An investigation recorder stays outermost: the guard goes between it and the server.
  const recorder = placement.recorder;
  const guarded: StdioCommandLine = recorder
    ? { command: recorder.inner!.command, args: recorder.inner!.args }
    : { command: origCmd, args: origArgs };
  const guardLine = [args.cliEntryPath, 'guard', '--', guarded.command, ...guarded.args];

  const mergedEnv =
    args.extraEnv && Object.keys(args.extraEnv).length > 0
      ? {
          ...(e.env && typeof e.env === 'object' && !Array.isArray(e.env)
            ? (e.env as Record<string, unknown>)
            : {}),
          ...args.extraEnv,
        }
      : e.env;

  const wrappedEntry: Record<string, unknown> = {
    ...e,
    command: recorder ? origCmd : args.nodeExecutable,
    args: recorder ? [...recorder.head, args.nodeExecutable, ...guardLine] : guardLine,
    ...(mergedEnv !== undefined ? { env: mergedEnv } : {}),
  };

  return {
    ok: true,
    serverName: args.serverName,
    configPath: args.configPath,
    rootKey,
    beforeSummary: summarizeCommandEntry(e),
    afterSummary: summarizeCommandEntry(wrappedEntry),
    wrappedEntry,
    originalEntry: { ...e },
  };
}

export function backupConfigFile(workspaceRoot: string, configPath: string): string {
  const dir = path.join(workspaceRoot, '.mcp-watchdog', 'backups');
  fs.mkdirSync(dir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const base = path.basename(configPath);
  // Guard and investigation edits can land in the same millisecond; each keeps its own backup.
  for (let n = 0; ; n++) {
    const dest = path.join(dir, n === 0 ? `${stamp}-${base}` : `${stamp}-${n}-${base}`);
    try {
      fs.copyFileSync(configPath, dest, fs.constants.COPYFILE_EXCL);
      return dest;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST' || n >= 100) throw err;
    }
  }
}

export function writeFileAtomic(targetPath: string, content: string): void {
  const tmp = `${targetPath}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, content, 'utf8');
  fs.renameSync(tmp, targetPath);
}

export function applyGuardWrapToConfigFile(args: {
  workspaceRoot: string;
  configPath: string;
  serverName: string;
  nodeExecutable: string;
  cliEntryPath: string;
  extraEnv?: Record<string, string>;
}): { ok: true; backupPath: string; preview: GuardWrapPreview } | GuardWrapFailure {
  if (!fs.existsSync(args.configPath)) {
    return { ok: false, reason: 'server_not_found', detail: `Missing file: ${args.configPath}` };
  }
  const rawJson = fs.readFileSync(args.configPath, 'utf8');
  const preview = previewGuardWrapForConfig({ ...args, rawJson });
  if (!preview.ok) return preview;

  const parsed = JSON.parse(rawJson) as Record<string, Record<string, unknown>>;
  const backupPath = backupConfigFile(args.workspaceRoot, args.configPath);
  parsed[preview.rootKey]![args.serverName] = preview.wrappedEntry;
  writeFileAtomic(args.configPath, JSON.stringify(parsed, null, 2) + '\n');
  return { ok: true, backupPath, preview };
}

function serversRootKey(parsed: Record<string, unknown>): 'servers' | 'mcpServers' | null {
  return parsed.servers && typeof parsed.servers === 'object'
    ? 'servers'
    : parsed.mcpServers && typeof parsed.mcpServers === 'object'
      ? 'mcpServers'
      : null;
}

/**
 * The backup's bytes when restoring it changes nothing but this one server's entry, and that
 * entry is the bare server Catalog Guard wrapped. Otherwise null: the backup predates an
 * investigation or other edits, and restoring the whole file would undo them.
 */
function backupRestoringOnlyGuard(
  args: { workspaceRoot: string; serverName: string; backupPath?: string },
  current: Record<string, unknown>,
  rootKey: 'servers' | 'mcpServers',
): string | null {
  if (!args.backupPath) return null;
  const resolvedBackup = path.resolve(args.backupPath);
  const backupsDir = path.resolve(path.join(args.workspaceRoot, '.mcp-watchdog', 'backups'));
  if (!resolvedBackup.startsWith(backupsDir + path.sep) || !fs.existsSync(resolvedBackup)) {
    return null;
  }
  try {
    const content = fs.readFileSync(resolvedBackup, 'utf8');
    const backup = JSON.parse(content) as Record<string, unknown>;
    if (!backup || typeof backup !== 'object' || serversRootKey(backup) !== rootKey) return null;
    const original = (backup[rootKey] as Record<string, unknown>)[args.serverName];
    if (original === undefined || watchdogLayers(original).layers.length > 0) return null;
    const candidate = {
      ...current,
      [rootKey]: { ...(current[rootKey] as Record<string, unknown>), [args.serverName]: original },
    };
    return JSON.stringify(candidate) === JSON.stringify(backup) ? content : null;
  } catch {
    return null;
  }
}

/**
 * Removes only the Catalog Guard layer of one entry, in place. An investigation recorder around
 * the guard keeps running. The backup file is written back byte-for-byte only when nothing else
 * in the file changed since Catalog Guard was enabled.
 */
export function unwrapGuardInConfigFile(args: {
  workspaceRoot: string;
  configPath: string;
  serverName: string;
  backupPath?: string;
}):
  | { ok: true; restoredFrom: 'backup' | 'unwrap'; keptRecorder: boolean; detail: string }
  | { ok: false; detail: string } {
  if (!fs.existsSync(args.configPath)) {
    return { ok: false, detail: `Config file missing: ${args.configPath}` };
  }
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(fs.readFileSync(args.configPath, 'utf8')) as Record<string, unknown>;
  } catch (err) {
    return {
      ok: false,
      detail: err instanceof Error ? err.message : 'Invalid JSON in config file',
    };
  }
  const rootKey = parsed && typeof parsed === 'object' ? serversRootKey(parsed) : null;
  if (!rootKey) {
    return { ok: false, detail: 'No servers or mcpServers block found' };
  }
  const block = parsed[rootKey] as Record<string, unknown>;
  const entry = block[args.serverName];
  const placement = guardPlacement(entry);
  if (placement.kind === 'unrecognised') {
    return {
      ok: false,
      detail: `Server "${args.serverName}" runs through ${placement.detail}. Watchdog leaves it untouched.`,
    };
  }
  if (placement.kind === 'outermost') {
    const backupContent = backupRestoringOnlyGuard(args, parsed, rootKey);
    if (backupContent !== null) {
      writeFileAtomic(args.configPath, backupContent);
      return {
        ok: true,
        restoredFrom: 'backup',
        keptRecorder: false,
        detail: `Restored ${path.basename(args.configPath)} from ${path.basename(args.backupPath!)}`,
      };
    }
  }
  const unwrapped = unwrapGuardedRawEntry(entry);
  if (!unwrapped) {
    return {
      ok: false,
      detail: `Server "${args.serverName}" is not currently wrapped by Watchdog Catalog Guard.`,
    };
  }
  block[args.serverName] = unwrapped;
  writeFileAtomic(args.configPath, JSON.stringify(parsed, null, 2) + '\n');
  return {
    ok: true,
    restoredFrom: 'unwrap',
    keptRecorder: placement.kind === 'inside_recorder',
    detail:
      placement.kind === 'inside_recorder'
        ? `Removed Catalog Guard for "${args.serverName}" in ${path.basename(args.configPath)}; the investigation keeps recording.`
        : `Removed Catalog Guard wrapper for "${args.serverName}" in ${path.basename(args.configPath)}.`,
  };
}
