/**
 * Pure, reversible mcp.json edits for an investigation: route one stdio server through
 * `mcp-watchdog record` and back. Zero `vscode` imports. Never returns env or header values.
 */

import * as fs from 'fs';
import * as path from 'path';
import { recorderUpstream, watchdogLayers } from './config-core';
import { backupConfigFile, writeFileAtomic } from './guardConfigEdit';

export interface RecordWrapPreview {
  ok: true;
  serverName: string;
  configPath: string;
  rootKey: 'servers' | 'mcpServers';
  beforeSummary: string;
  afterSummary: string;
  wrappedEntry: Record<string, unknown>;
}

export interface RecordWrapFailure {
  ok: false;
  reason:
    | 'malformed_config'
    | 'missing_servers_block'
    | 'server_not_found'
    | 'not_stdio'
    | 'already_recording'
    | 'unrecognised_wrapper';
  detail: string;
}

export interface RecordWrapArgs {
  rawJson: string;
  configPath: string;
  serverName: string;
  nodeExecutable: string;
  cliEntryPath: string;
  /** Directory for this server's recordings; each launch writes its own file. */
  logDir: string;
  extraEnv?: Record<string, string>;
}

export function isRecordingRawEntry(entry: unknown): boolean {
  return recorderUpstream(entry) !== null;
}

/**
 * Why Watchdog will not add or remove the recorder layer of this entry, or null when it can.
 * The recorder is always outermost and wraps either the server or Catalog Guard around it.
 */
function unrecognisedStack(entry: unknown, recorderOutermost: boolean): string | null {
  const { layers, complete } = watchdogLayers(entry);
  const stack = [...layers.map((l) => l.kind), 'server'].join(' → ');
  if (!complete) return `a Watchdog wrapper with no server command (${stack})`;
  const below = recorderOutermost ? layers.slice(1) : layers;
  if (below.length === 0 || (below.length === 1 && below[0]!.kind === 'guard')) return null;
  return `wrappers in an order Watchdog does not edit (${stack})`;
}

function summarize(entry: Record<string, unknown>): string {
  const cmd = typeof entry.command === 'string' ? entry.command : '';
  const args = Array.isArray(entry.args) ? (entry.args as unknown[]).map(String) : [];
  const envKeys =
    entry.env && typeof entry.env === 'object' && !Array.isArray(entry.env)
      ? Object.keys(entry.env as Record<string, unknown>)
      : [];
  const base = [cmd, ...args].filter(Boolean).join(' ');
  return envKeys.length > 0 ? `${base} (env keys: ${envKeys.join(', ')})` : base;
}

function serversBlock(
  root: unknown,
): { rootKey: 'servers' | 'mcpServers'; block: Record<string, unknown> } | null {
  if (!root || typeof root !== 'object' || Array.isArray(root)) return null;
  const r = root as Record<string, unknown>;
  for (const rootKey of ['servers', 'mcpServers'] as const) {
    const b = r[rootKey];
    if (b && typeof b === 'object' && !Array.isArray(b)) {
      return { rootKey, block: b as Record<string, unknown> };
    }
  }
  return null;
}

export function previewRecordWrapForConfig(
  args: RecordWrapArgs,
): RecordWrapPreview | RecordWrapFailure {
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
  const found = serversBlock(parsed);
  if (!found) {
    return {
      ok: false,
      reason: 'missing_servers_block',
      detail: 'No servers or mcpServers object found',
    };
  }
  const entry = found.block[args.serverName];
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    return {
      ok: false,
      reason: 'server_not_found',
      detail: `Server "${args.serverName}" not found in ${found.rootKey}`,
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
      reason: 'not_stdio',
      detail: `Server "${args.serverName}" uses HTTP/SSE; investigations record stdio servers.`,
    };
  }
  if (isRecordingRawEntry(e)) {
    return {
      ok: false,
      reason: 'already_recording',
      detail: `Server "${args.serverName}" is already being recorded.`,
    };
  }
  const unrecognised = unrecognisedStack(e, false);
  if (unrecognised) {
    return {
      ok: false,
      reason: 'unrecognised_wrapper',
      detail: `Server "${args.serverName}" runs through ${unrecognised}. Watchdog leaves it untouched.`,
    };
  }
  const command = typeof e.command === 'string' ? e.command : '';
  if (!command) {
    return {
      ok: false,
      reason: 'malformed_config',
      detail: `Server "${args.serverName}" has no stdio command field.`,
    };
  }
  const origArgs = Array.isArray(e.args) ? (e.args as unknown[]).map(String) : [];
  const env =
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
    command: args.nodeExecutable,
    args: [
      args.cliEntryPath,
      'record',
      '--log-dir',
      args.logDir,
      '--session',
      args.serverName,
      '--',
      command,
      ...origArgs,
    ],
    ...(env !== undefined ? { env } : {}),
  };
  return {
    ok: true,
    serverName: args.serverName,
    configPath: args.configPath,
    rootKey: found.rootKey,
    beforeSummary: summarize(e),
    afterSummary: summarize(wrappedEntry),
    wrappedEntry,
  };
}

export function applyRecordWrapToConfigFile(
  args: Omit<RecordWrapArgs, 'rawJson'> & { workspaceRoot: string },
): { ok: true; backupPath: string; preview: RecordWrapPreview } | RecordWrapFailure {
  if (!fs.existsSync(args.configPath)) {
    return { ok: false, reason: 'server_not_found', detail: `Missing file: ${args.configPath}` };
  }
  const rawJson = fs.readFileSync(args.configPath, 'utf8');
  const preview = previewRecordWrapForConfig({ ...args, rawJson });
  if (!preview.ok) return preview;
  const parsed = JSON.parse(rawJson) as Record<string, Record<string, unknown>>;
  const backupPath = backupConfigFile(args.workspaceRoot, args.configPath);
  parsed[preview.rootKey]![args.serverName] = preview.wrappedEntry;
  writeFileAtomic(args.configPath, JSON.stringify(parsed, null, 2) + '\n');
  return { ok: true, backupPath, preview };
}

/**
 * Removes only the recorder layer of one entry, in place, keeping any other edits made to the
 * file while the investigation ran and any Catalog Guard inside the recorder. Env keys the wrap
 * added (`extraEnv`) are removed again.
 */
export function unwrapRecordInConfigFile(args: {
  configPath: string;
  serverName: string;
  addedEnvKeys?: readonly string[];
}): { ok: true; detail: string } | { ok: false; detail: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(args.configPath, 'utf8'));
  } catch (err) {
    return { ok: false, detail: err instanceof Error ? err.message : 'Invalid JSON' };
  }
  const found = serversBlock(parsed);
  const entry = found?.block[args.serverName];
  const upstream = recorderUpstream(entry);
  if (!found || !upstream) {
    return { ok: false, detail: `Server "${args.serverName}" is not being recorded.` };
  }
  const unrecognised = unrecognisedStack(entry, true);
  if (unrecognised) {
    return {
      ok: false,
      detail: `Server "${args.serverName}" runs through ${unrecognised}. Watchdog leaves it untouched.`,
    };
  }
  const restored: Record<string, unknown> = {
    ...(entry as Record<string, unknown>),
    command: upstream.command,
  };
  if (upstream.args.length > 0) restored.args = upstream.args;
  else delete restored.args;
  if (args.addedEnvKeys?.length && restored.env && typeof restored.env === 'object') {
    const env = { ...(restored.env as Record<string, unknown>) };
    for (const k of args.addedEnvKeys) delete env[k];
    if (Object.keys(env).length > 0) restored.env = env;
    else delete restored.env;
  }
  found.block[args.serverName] = restored;
  writeFileAtomic(args.configPath, JSON.stringify(parsed, null, 2) + '\n');
  return { ok: true, detail: `Restored "${args.serverName}" in ${args.configPath}.` };
}

/** Recordings of one investigation: launch logs written since it started, oldest first. */
export function launchLogsSince(logDir: string, startedAtIso: string): string[] {
  if (!fs.existsSync(logDir)) return [];
  const since = Date.parse(startedAtIso) - 1_000;
  return fs
    .readdirSync(logDir)
    .filter((f) => f.endsWith('.jsonl'))
    .map((f) => path.join(logDir, f))
    .filter((f) => fs.statSync(f).mtimeMs >= since && fs.statSync(f).size > 0)
    .sort();
}
