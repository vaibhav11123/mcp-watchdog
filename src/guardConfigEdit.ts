/**
 * Pure, reversible MCP config wrapping & backup/restore helpers for Watchdog Catalog Guard.
 * Zero `vscode` module imports — safe in unit tests, CLI, and extension host.
 * Never logs or returns secret env/header values.
 */

import * as fs from 'fs';
import * as path from 'path';
import { recorderUpstream } from './config-core';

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
    | 'investigation_active';
  detail: string;
}

export function isGuardedRawEntry(entry: unknown): boolean {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false;
  const e = entry as Record<string, unknown>;
  if (!Array.isArray(e.args)) return false;
  const args = e.args as unknown[];
  const guardIdx = args.indexOf('guard');
  const sepIdx = args.indexOf('--');
  if (guardIdx < 0 || sepIdx < 0 || sepIdx <= guardIdx) return false;
  const firstArg = typeof args[0] === 'string' ? args[0].replace(/\\/g, '/') : '';
  return firstArg.endsWith('/dist/cli.js') || firstArg.endsWith('/bin/mcp-watchdog.mjs');
}

export function unwrapGuardedRawEntry(entry: unknown): Record<string, unknown> | null {
  if (!isGuardedRawEntry(entry)) return null;
  const e = entry as Record<string, unknown>;
  const args = e.args as string[];
  const sepIdx = args.indexOf('--');
  const upstreamCmd = args[sepIdx + 1];
  if (!upstreamCmd) return null;
  const upstreamArgs = args.slice(sepIdx + 2);
  const out: Record<string, unknown> = { ...e, command: upstreamCmd };
  if (upstreamArgs.length > 0) {
    out.args = upstreamArgs;
  } else {
    delete out.args;
  }
  return out;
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

  if (isGuardedRawEntry(e)) {
    return {
      ok: false,
      reason: 'already_guarded',
      detail: `Server "${args.serverName}" is already routed through Watchdog Catalog Guard.`,
    };
  }

  if (recorderUpstream(e)) {
    return {
      ok: false,
      reason: 'investigation_active',
      detail: `Server "${args.serverName}" is being recorded for an investigation. Stop the investigation first.`,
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
    command: args.nodeExecutable,
    args: [args.cliEntryPath, 'guard', '--', origCmd, ...origArgs],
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
  const dest = path.join(dir, `${stamp}-${base}`);
  fs.copyFileSync(configPath, dest);
  return dest;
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

export function unwrapGuardInConfigFile(args: {
  workspaceRoot: string;
  configPath: string;
  serverName: string;
  backupPath?: string;
}):
  | { ok: true; restoredFrom: 'backup' | 'unwrap'; detail: string }
  | { ok: false; detail: string } {
  if (args.backupPath) {
    const resolvedBackup = path.resolve(args.backupPath);
    const backupsDir = path.resolve(path.join(args.workspaceRoot, '.mcp-watchdog', 'backups'));
    if (resolvedBackup.startsWith(backupsDir + path.sep) && fs.existsSync(resolvedBackup)) {
      try {
        const parsedBackup = JSON.parse(fs.readFileSync(resolvedBackup, 'utf8')) as unknown;
        if (parsedBackup && typeof parsedBackup === 'object') {
          const content = fs.readFileSync(resolvedBackup, 'utf8');
          writeFileAtomic(args.configPath, content);
          return {
            ok: true,
            restoredFrom: 'backup',
            detail: `Restored ${path.basename(args.configPath)} from ${path.basename(resolvedBackup)}`,
          };
        }
      } catch {
        // Fall through to selective unwrap if backup JSON check failed
      }
    }
  }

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
  const rootKey: 'servers' | 'mcpServers' | null =
    parsed.servers && typeof parsed.servers === 'object'
      ? 'servers'
      : parsed.mcpServers && typeof parsed.mcpServers === 'object'
        ? 'mcpServers'
        : null;
  if (!rootKey) {
    return { ok: false, detail: 'No servers or mcpServers block found' };
  }
  const block = parsed[rootKey] as Record<string, unknown>;
  const unwrapped = unwrapGuardedRawEntry(block[args.serverName]);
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
    detail: `Removed Catalog Guard wrapper for "${args.serverName}" in ${path.basename(args.configPath)}.`,
  };
}
