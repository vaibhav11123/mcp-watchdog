import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { execFile } from 'child_process';
import type { McpServerConfig, ServerOrigin } from './config-core';
import { resolveCliEntryPath, resolveNodeForGuard } from './catalogGuardHost';
import type { Logger } from './logger';
import {
  applyRecordWrapToConfigFile,
  launchLogsSince,
  previewRecordWrapForConfig,
  unwrapRecordInConfigFile,
} from './recordConfigEdit';

export interface ActiveInvestigation {
  serverName: string;
  configPath: string;
  workspaceRoot: string;
  logDir: string;
  backupPath: string;
  startedAtIso: string;
  addedEnvKeys: string[];
}

/** `ok` is false for a failing verdict too, so a written report is keyed on `report`. */
interface InvestigateCliResult {
  ok: boolean;
  verdict?: 'ok' | 'failing' | 'inconclusive';
  counts?: { outside_policy: number; superseded: number; unknown: number; holds: number };
  report?: { dir: string; index: string } | null;
  message?: string;
  summary?: string;
}

export interface StopResult {
  stopped: boolean;
  launches?: number;
  verdict?: InvestigateCliResult['verdict'];
  reportIndex?: string;
}

const ACTIVE_STATE_KEY = 'mcpWatchdog.investigation.active';
const SETTINGS_SECTION = 'mcpWatchdog';

export class InvestigationHost {
  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly logger: Logger,
    private readonly getState: () => {
      configs: Record<string, McpServerConfig>;
      origins: Record<string, ServerOrigin>;
    },
    private readonly onReloadRequested: () => Promise<void>,
  ) {}

  private settings(): vscode.WorkspaceConfiguration {
    return vscode.workspace.getConfiguration(SETTINGS_SECTION);
  }

  private active(): Record<string, ActiveInvestigation> {
    return (
      this.context.workspaceState.get<Record<string, ActiveInvestigation>>(ACTIVE_STATE_KEY) ?? {}
    );
  }

  private async setActive(map: Record<string, ActiveInvestigation>): Promise<void> {
    await this.context.workspaceState.update(ACTIVE_STATE_KEY, map);
  }

  activeServers(): string[] {
    return Object.keys(this.active()).sort();
  }

  private ensureEnabled(): boolean {
    if (this.settings().get<boolean>('investigation.enabled', false)) return true;
    void vscode.window
      .showInformationMessage(
        'Investigations are off. Turn on mcpWatchdog.investigation.enabled to record a server session.',
        'Open Settings',
      )
      .then((choice) => {
        if (choice === 'Open Settings') {
          void vscode.commands.executeCommand(
            'workbench.action.openSettings',
            'mcpWatchdog.investigation',
          );
        }
      });
    return false;
  }

  async startInteractive(preselectedServer?: string): Promise<boolean> {
    if (!this.ensureEnabled()) return false;
    const { configs, origins } = this.getState();
    const running = new Set(this.activeServers());
    let serverName = preselectedServer;
    if (!serverName) {
      const names = Object.keys(configs).filter((n) => !running.has(n));
      if (names.length === 0) {
        void vscode.window.showInformationMessage('No MCP servers available to investigate.');
        return false;
      }
      const picked = await vscode.window.showQuickPick(
        names.map((n) => ({
          label: n,
          description:
            configs[n]?.type === 'stdio'
              ? `stdio (${origins[n]?.label ?? 'config'})`
              : `${configs[n]?.type ?? 'unknown'}: investigations record stdio servers`,
          serverName: n,
        })),
        { placeHolder: 'Select an MCP server to record for an investigation' },
      );
      if (!picked) return false;
      serverName = picked.serverName;
    }

    const cfg = configs[serverName];
    const origin = origins[serverName];
    if (!cfg || !origin) {
      void vscode.window.showWarningMessage(
        `Investigating "${serverName}" needs its entry in a workspace or user MCP config file.`,
      );
      return false;
    }

    const workspaceRoot =
      vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? path.dirname(path.dirname(origin.path));
    const dirSetting = this.settings().get<string>(
      'investigation.recordingsDir',
      '.mcp-watchdog/recordings',
    );
    const logDir = path.resolve(
      workspaceRoot,
      dirSetting || '.mcp-watchdog/recordings',
      serverName,
    );
    const nodeInfo = resolveNodeForGuard();
    const originalEnv =
      cfg.type === 'stdio' && cfg.env ? new Set(Object.keys(cfg.env)) : new Set<string>();
    const extraEnv = nodeInfo.needsElectronAsNode ? { ELECTRON_RUN_AS_NODE: '1' } : undefined;
    const wrapArgs = {
      workspaceRoot,
      configPath: origin.path,
      serverName,
      nodeExecutable: nodeInfo.command,
      cliEntryPath: resolveCliEntryPath(this.context.extensionPath),
      logDir,
      extraEnv,
    };

    const autoConfirm = process.env.MCP_WATCHDOG_HOST_AUTOCONFIRM === '1';
    if (!autoConfirm) {
      const preview = previewRecordWrapForConfig({
        ...wrapArgs,
        rawJson: fs.existsSync(origin.path) ? fs.readFileSync(origin.path, 'utf8') : '',
      });
      if (!preview.ok) {
        void vscode.window.showWarningMessage(`Cannot investigate: ${preview.detail}`);
        return false;
      }
      const choice = await vscode.window.showWarningMessage(
        `Record "${serverName}" for an investigation?\n\n` +
          `Before: ${preview.beforeSummary}\n` +
          `After: ${preview.afterSummary}\n\n` +
          `The recorder forwards every byte unchanged and writes one log per launch under ` +
          `${path.relative(workspaceRoot, logDir) || logDir}. Env var names are recorded, values never. ` +
          `Backup saved in .mcp-watchdog/backups/.`,
        { modal: true },
        'Record & Backup',
      );
      if (choice !== 'Record & Backup') return false;
    }

    const applied = applyRecordWrapToConfigFile(wrapArgs);
    if (!applied.ok) {
      void vscode.window.showWarningMessage(`Cannot investigate: ${applied.detail}`);
      return false;
    }
    await this.setActive({
      ...this.active(),
      [serverName]: {
        serverName,
        configPath: origin.path,
        workspaceRoot,
        logDir,
        backupPath: applied.backupPath,
        startedAtIso: new Date().toISOString(),
        addedEnvKeys: Object.keys(extraEnv ?? {}).filter((k) => !originalEnv.has(k)),
      },
    });
    this.logger.info(
      `[Watchdog] Investigation started for ${serverName} (backup=${path.basename(applied.backupPath)})`,
    );
    await this.onReloadRequested();
    void vscode.window.showInformationMessage(
      `Recording "${serverName}". Restart it in your MCP host so it launches through the recorder, ` +
        `reproduce the problem, then run "MCP Watchdog: Stop Investigation & Open Report".`,
    );
    return true;
  }

  async stopInteractive(preselectedServer?: string): Promise<StopResult> {
    const active = this.active();
    const names = Object.keys(active).sort();
    if (names.length === 0) {
      void vscode.window.showInformationMessage('No investigation is running.');
      return { stopped: false };
    }
    let serverName = preselectedServer && active[preselectedServer] ? preselectedServer : undefined;
    if (!serverName) {
      serverName =
        names.length === 1
          ? names[0]
          : (
              await vscode.window.showQuickPick(
                names.map((n) => ({
                  label: n,
                  description: `since ${active[n]!.startedAtIso}`,
                  serverName: n,
                })),
                { placeHolder: 'Select the investigation to stop' },
              )
            )?.serverName;
      if (!serverName) return { stopped: false };
    }
    const inv = active[serverName]!;

    const restored = fs.existsSync(inv.configPath)
      ? unwrapRecordInConfigFile({
          configPath: inv.configPath,
          serverName,
          addedEnvKeys: inv.addedEnvKeys,
        })
      : { ok: false as const, detail: `Config file missing: ${inv.configPath}` };
    if (!restored.ok) {
      void vscode.window.showWarningMessage(`Investigation restore note: ${restored.detail}`);
    }
    const rest = { ...active };
    delete rest[serverName];
    await this.setActive(rest);
    await this.onReloadRequested();

    const logs = launchLogsSince(inv.logDir, inv.startedAtIso);
    if (logs.length === 0) {
      void vscode.window.showWarningMessage(
        `Investigation stopped for "${serverName}". No launch was recorded: restart the server in ` +
          `your MCP host after starting an investigation so it runs through the recorder.`,
      );
      return { stopped: true, launches: 0 };
    }

    const stamp = inv.startedAtIso.replace(/[:.]/g, '-');
    const reportDir = path.join(path.dirname(inv.logDir), `${serverName}-${stamp}-report`);
    const result = await this.runInvestigate(logs, reportDir, inv.workspaceRoot);
    if (!result.report) {
      void vscode.window.showErrorMessage(
        `Investigation report for "${serverName}" was not written: ${result.message ?? result.summary ?? 'unknown error'}`,
      );
      return { stopped: true, launches: logs.length };
    }
    this.logger.info(
      `[Watchdog] Investigation report for ${serverName}: verdict=${result.verdict} launches=${logs.length}`,
    );
    this.openReport(serverName, result.report.index);
    return {
      stopped: true,
      launches: logs.length,
      verdict: result.verdict,
      reportIndex: result.report.index,
    };
  }

  private runInvestigate(
    logs: string[],
    reportDir: string,
    cwd: string,
  ): Promise<InvestigateCliResult> {
    const nodeInfo = resolveNodeForGuard();
    const args = [
      resolveCliEntryPath(this.context.extensionPath),
      'investigate',
      ...logs.flatMap((l) => ['--log', l]),
      '--report',
      reportDir,
      '--profile',
      'local',
      '--cwd',
      cwd,
      '--json',
      '--full',
    ];
    const env = nodeInfo.needsElectronAsNode
      ? { ...process.env, ELECTRON_RUN_AS_NODE: '1' }
      : process.env;
    return new Promise((resolve) => {
      execFile(
        nodeInfo.command,
        args,
        { env, maxBuffer: 64 * 1024 * 1024, timeout: 120_000 },
        (_err, stdout) => {
          try {
            resolve(JSON.parse(stdout) as InvestigateCliResult);
          } catch {
            resolve({ ok: false, message: 'investigate produced no result' });
          }
        },
      );
    });
  }

  private openReport(serverName: string, indexPath: string): void {
    const panel = vscode.window.createWebviewPanel(
      'mcpWatchdog.investigationReport',
      `Watchdog report: ${serverName}`,
      vscode.ViewColumn.Active,
      { enableScripts: true, localResourceRoots: [] },
    );
    panel.webview.html = fs.readFileSync(indexPath, 'utf8');
    void vscode.window
      .showInformationMessage(
        `Report written to ${path.dirname(indexPath)}.`,
        'Reveal Folder',
        'Open in Browser',
      )
      .then((choice) => {
        if (choice === 'Reveal Folder') {
          void vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(indexPath));
        } else if (choice === 'Open in Browser') {
          void vscode.env.openExternal(vscode.Uri.file(indexPath));
        }
      });
  }
}
