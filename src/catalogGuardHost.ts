import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { execFileSync } from 'child_process';
import type { McpServerConfig, ServerOrigin } from './config-core';
import {
  applyGuardWrapToConfigFile,
  isGuardedRawEntry,
  previewGuardWrapForConfig,
  unwrapGuardInConfigFile,
} from './guardConfigEdit';
import type { HostCapabilities } from './hostCapabilities';
import type { Logger } from './logger';

export interface CatalogGuardBackupRecord {
  serverName: string;
  configPath: string;
  backupPath: string;
  workspaceRoot: string;
  enabledAtIso: string;
}

export interface CatalogGuardProviderEntry {
  label: string;
  command: string;
  args: string[];
  env?: Record<string, string | null>;
  cwd?: string;
}

export interface GuardServerPresentation {
  guardMode: 'off' | 'config_wrapped' | 'provider' | 'unsupported_transport';
  guardNote?: string;
}

const GUARD_BACKUPS_STATE_KEY = 'mcpWatchdog.catalogGuard.backups';

/**
 * Resolve a real Node executable when running inside VS Code / Cursor Electron Extension Host
 * so spawned stdio guard wrappers never launch Electron without ELECTRON_RUN_AS_NODE=1.
 */
export function resolveNodeForGuard(): { command: string; needsElectronAsNode: boolean } {
  const envOverride = process.env.MCP_WATCHDOG_NODE_BIN?.trim();
  if (envOverride && fs.existsSync(envOverride)) {
    return { command: envOverride, needsElectronAsNode: false };
  }
  if (!process.versions.electron) {
    return { command: process.execPath, needsElectronAsNode: false };
  }
  const candidates: string[] = [];
  if (process.env.NVM_BIN) {
    candidates.push(
      path.join(process.env.NVM_BIN, process.platform === 'win32' ? 'node.exe' : 'node'),
    );
  }
  candidates.push('/opt/homebrew/bin/node', '/usr/local/bin/node', '/usr/bin/node');
  for (const c of candidates) {
    if (fs.existsSync(c)) return { command: c, needsElectronAsNode: false };
  }
  try {
    const cmd = process.platform === 'win32' ? 'where' : 'which';
    const resolved = execFileSync(cmd, ['node'], { encoding: 'utf8', timeout: 2_000 })
      .split(/\r?\n/)[0]
      ?.trim();
    if (resolved && fs.existsSync(resolved)) {
      return { command: resolved, needsElectronAsNode: false };
    }
  } catch {
    /* ignore */
  }
  return { command: process.execPath, needsElectronAsNode: true };
}

export function resolveCliEntryPath(extensionPath: string): string {
  return path.join(extensionPath, 'dist', 'cli.js');
}

export class CatalogGuardHost implements vscode.Disposable {
  private readonly emitter = new vscode.EventEmitter<void>();
  private providerEntries: vscode.McpServerDefinition[] = [];
  private providerGeneration = 0;
  private providerCalls = { provideCalls: 0, resolveCalls: 0, registered: false };
  private readonly disposables: vscode.Disposable[] = [];

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly logger: Logger,
    private readonly getState: () => {
      configs: Record<string, McpServerConfig>;
      origins: Record<string, ServerOrigin>;
      hostCaps?: HostCapabilities;
    },
    private readonly onReloadRequested: () => Promise<void>,
  ) {
    this.disposables.push(this.emitter);
    if (typeof vscode.lm?.registerMcpServerDefinitionProvider === 'function') {
      const disp = vscode.lm.registerMcpServerDefinitionProvider('mcpWatchdog.guardedServers', {
        onDidChangeMcpServerDefinitions: this.emitter.event,
        provideMcpServerDefinitions: () => {
          this.providerCalls.provideCalls += 1;
          return this.providerEntries;
        },
        resolveMcpServerDefinition: (server) => {
          this.providerCalls.resolveCalls += 1;
          return server;
        },
      });
      this.providerCalls.registered = true;
      this.disposables.push(disp);
    }
  }

  dispose(): void {
    for (const d of this.disposables) d.dispose();
  }

  getStats(): {
    provideCalls: number;
    resolveCalls: number;
    registered: boolean;
    activeProviderDefinitions: number;
    enabledServers: string[];
  } {
    return {
      ...this.providerCalls,
      activeProviderDefinitions: this.providerEntries.length,
      enabledServers: this.getEnabledServersSetting(),
    };
  }

  getEnabledServersSetting(): string[] {
    const raw = vscode.workspace
      .getConfiguration('mcpWatchdog')
      .get<string[]>('catalogGuard.enabledServers', []);
    return Array.isArray(raw) ? raw.filter((x) => typeof x === 'string' && x.length > 0) : [];
  }

  private getBackupMap(): Record<string, CatalogGuardBackupRecord> {
    return (
      this.context.workspaceState.get<Record<string, CatalogGuardBackupRecord>>(
        GUARD_BACKUPS_STATE_KEY,
      ) ?? {}
    );
  }

  private async saveBackupRecord(rec: CatalogGuardBackupRecord): Promise<void> {
    const map = { ...this.getBackupMap(), [rec.serverName]: rec };
    await this.context.workspaceState.update(GUARD_BACKUPS_STATE_KEY, map);
  }

  private async removeBackupRecord(serverName: string): Promise<void> {
    const map = { ...this.getBackupMap() };
    delete map[serverName];
    await this.context.workspaceState.update(GUARD_BACKUPS_STATE_KEY, map);
  }

  /**
   * Provide guarded VS Code MCP definitions when explicitly requested via
   * `providerDefs` (used by provider-only routing or host tests) without duplicating
   * servers already active in `.vscode/mcp.json`.
   */
  setProviderDefinitions(defs: CatalogGuardProviderEntry[]): void {
    const cliEntry = resolveCliEntryPath(this.context.extensionPath);
    const nodeInfo = resolveNodeForGuard();
    this.providerGeneration += 1;
    const versionTag = `0.1.${this.providerGeneration}`;
    this.providerEntries = defs.map((d) => {
      const env: Record<string, string | null> = { ...(d.env ?? {}) };
      if (nodeInfo.needsElectronAsNode) env.ELECTRON_RUN_AS_NODE = '1';
      const upstreamCmd =
        d.command === 'node' && !nodeInfo.needsElectronAsNode ? nodeInfo.command : d.command;
      return new vscode.McpStdioServerDefinition(
        d.label,
        nodeInfo.command,
        [cliEntry, 'guard', '--', upstreamCmd, ...d.args],
        env,
        versionTag,
      );
    });
    this.emitter.fire();
  }

  describeServerGuard(
    serverName: string,
    cfg: McpServerConfig | undefined,
  ): GuardServerPresentation {
    const { origins, hostCaps } = this.getState();
    const enabledList = new Set(this.getEnabledServersSetting());
    const originPath = origins[serverName]?.path;
    let wrappedInConfig = false;
    if (originPath && fs.existsSync(originPath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(originPath, 'utf8')) as Record<string, unknown>;
        const block = (parsed.servers ?? parsed.mcpServers) as Record<string, unknown> | undefined;
        wrappedInConfig = Boolean(block && isGuardedRawEntry(block[serverName]));
      } catch {
        wrappedInConfig = false;
      }
    }

    if (cfg && cfg.type !== 'stdio') {
      if (enabledList.has(serverName)) {
        return {
          guardMode: 'unsupported_transport',
          guardNote: 'Catalog Guard unsupported for HTTP/SSE (stdio preview only)',
        };
      }
      return { guardMode: 'off' };
    }

    if (wrappedInConfig || enabledList.has(serverName)) {
      const canInspectHostCatalog = Boolean(hostCaps?.canObserveConnectionState);
      return {
        guardMode: wrappedInConfig ? 'config_wrapped' : 'provider',
        guardNote: canInspectHostCatalog
          ? 'Catalog Guard active (proxy race fence)'
          : 'Catalog Guard active (proxy) · Host model catalog: Unknown (cannot verify host refresh)',
      };
    }

    return { guardMode: 'off' };
  }

  async enableCatalogGuardInteractive(preselectedServer?: string): Promise<boolean> {
    const { configs, origins } = this.getState();
    const names = Object.keys(configs);
    if (names.length === 0) {
      void vscode.window.showInformationMessage(
        'No MCP servers configured. Add .vscode/mcp.json or .cursor/mcp.json first.',
      );
      return false;
    }

    let serverName = preselectedServer;
    if (!serverName) {
      const picked = await vscode.window.showQuickPick(
        names.map((n) => ({
          label: n,
          description:
            configs[n]?.type === 'stdio'
              ? `stdio (${origins[n]?.label ?? 'config'})`
              : `${configs[n]?.type ?? 'unknown'} — unsupported in stdio guard v1`,
          serverName: n,
        })),
        { placeHolder: 'Select an MCP server to route through Watchdog Catalog Guard' },
      );
      if (!picked) return false;
      serverName = picked.serverName;
    }

    const cfg = configs[serverName];
    const origin = origins[serverName];
    if (!cfg || !origin) {
      void vscode.window.showWarningMessage(
        `Catalog Guard requires a workspace/user MCP config file for "${serverName}".`,
      );
      return false;
    }
    if (cfg.type !== 'stdio') {
      void vscode.window.showWarningMessage(
        `Catalog Guard preview supports stdio servers only. "${serverName}" uses ${cfg.type}.`,
      );
      return false;
    }

    const cliEntryPath = resolveCliEntryPath(this.context.extensionPath);
    const nodeInfo = resolveNodeForGuard();
    const rawJson = fs.existsSync(origin.path) ? fs.readFileSync(origin.path, 'utf8') : '';
    const extraEnv = nodeInfo.needsElectronAsNode ? { ELECTRON_RUN_AS_NODE: '1' } : undefined;
    const preview = previewGuardWrapForConfig({
      rawJson,
      configPath: origin.path,
      serverName,
      nodeExecutable: nodeInfo.command,
      cliEntryPath,
      extraEnv,
    });
    if (!preview.ok) {
      void vscode.window.showWarningMessage(`Cannot enable Catalog Guard: ${preview.detail}`);
      return false;
    }

    const autoConfirm = process.env.MCP_WATCHDOG_HOST_AUTOCONFIRM === '1';
    if (!autoConfirm) {
      const choice = await vscode.window.showWarningMessage(
        `Enable Watchdog Catalog Guard for "${serverName}"?\n\n` +
          `Before: ${preview.beforeSummary}\n` +
          `After: ${preview.afterSummary}\n\n` +
          `Backup saved in .mcp-watchdog/backups/. Guard stops stale in-flight tools/list overwrites, ` +
          `but cannot force a host that ignores idle notifications to refresh its model catalog.`,
        { modal: true },
        'Enable & Backup',
      );
      if (choice !== 'Enable & Backup') return false;
    }

    const workspaceRoot =
      vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? path.dirname(path.dirname(origin.path));
    const applied = applyGuardWrapToConfigFile({
      workspaceRoot,
      configPath: origin.path,
      serverName,
      nodeExecutable: nodeInfo.command,
      cliEntryPath,
      extraEnv,
    });
    if (!applied.ok) {
      void vscode.window.showErrorMessage(`Catalog Guard update failed: ${applied.detail}`);
      return false;
    }

    await this.saveBackupRecord({
      serverName,
      configPath: origin.path,
      backupPath: applied.backupPath,
      workspaceRoot,
      enabledAtIso: new Date().toISOString(),
    });

    const cur = new Set(this.getEnabledServersSetting());
    cur.add(serverName);
    await vscode.workspace
      .getConfiguration('mcpWatchdog')
      .update('catalogGuard.enabledServers', [...cur].sort(), vscode.ConfigurationTarget.Workspace);

    this.logger.info(
      `[Watchdog] Catalog Guard enabled for ${serverName} (backup=${path.basename(applied.backupPath)})`,
    );
    await this.onReloadRequested();
    void vscode.window.showInformationMessage(
      `Catalog Guard enabled for "${serverName}". Backup saved in .mcp-watchdog/backups/.`,
    );
    return true;
  }

  async disableCatalogGuardInteractive(preselectedServer?: string): Promise<boolean> {
    const backups = this.getBackupMap();
    const enabled = this.getEnabledServersSetting();
    const candidates = [...new Set([...enabled, ...Object.keys(backups)])];
    if (candidates.length === 0) {
      void vscode.window.showInformationMessage('No servers currently have Catalog Guard enabled.');
      return false;
    }

    let serverName = preselectedServer;
    if (!serverName) {
      const picked = await vscode.window.showQuickPick(
        candidates.map((n) => ({
          label: n,
          description: backups[n]
            ? `restore from ${path.basename(backups[n].backupPath)}`
            : 'unwrap config',
          serverName: n,
        })),
        { placeHolder: 'Select a server to disable Catalog Guard and restore original config' },
      );
      if (!picked) return false;
      serverName = picked.serverName;
    }

    const { origins } = this.getState();
    const backup = backups[serverName];
    const configPath = backup?.configPath ?? origins[serverName]?.path;
    const workspaceRoot =
      backup?.workspaceRoot ??
      vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ??
      (configPath ? path.dirname(path.dirname(configPath)) : process.cwd());

    let keptRecorder = false;
    if (configPath) {
      const res = unwrapGuardInConfigFile({
        workspaceRoot,
        configPath,
        serverName,
        backupPath: backup?.backupPath,
      });
      if (!res.ok) {
        void vscode.window.showWarningMessage(`Catalog Guard restore note: ${res.detail}`);
      } else {
        keptRecorder = res.keptRecorder;
        this.logger.info(`[Watchdog] Catalog Guard disabled for ${serverName}: ${res.detail}`);
      }
    }

    await this.removeBackupRecord(serverName);
    const next = enabled.filter((n) => n !== serverName);
    await vscode.workspace
      .getConfiguration('mcpWatchdog')
      .update('catalogGuard.enabledServers', next, vscode.ConfigurationTarget.Workspace);

    this.providerEntries = [];
    this.emitter.fire();
    await this.onReloadRequested();
    void vscode.window.showInformationMessage(
      keptRecorder
        ? `Catalog Guard disabled for "${serverName}". The investigation keeps recording the server directly.`
        : `Catalog Guard disabled and original setup restored for "${serverName}".`,
    );
    return true;
  }
}
