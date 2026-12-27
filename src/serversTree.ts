import * as vscode from 'vscode';
import { ServerStatus } from './monitor';
import { redactSecrets } from './secretRedact';
import { escapeMarkdownPlain } from './ui/markdownEscape';
import {
  formatTreeDescription,
  stateThemeIcon,
  STATE_PRESENTATION,
  UNTRUSTED_PRESENTATION,
} from './ui/statePresentation';
import { AWAITING_APPROVAL, NOT_APPROVED } from './onboarding';

class ServerTreeItem extends vscode.TreeItem {
  constructor(
    readonly serverName: string,
    status: ServerStatus,
  ) {
    super(status.name, vscode.TreeItemCollapsibleState.None);

    if (
      status.state === 'disconnected' &&
      (status.lastError === AWAITING_APPROVAL || status.lastError === NOT_APPROVED)
    ) {
      const pending = status.lastError === AWAITING_APPROVAL;
      this.description = pending ? UNTRUSTED_PRESENTATION.label : 'Not approved';
      this.contextValue = pending ? 'mcpWatchdogPending' : 'mcpWatchdogNotApproved';
      this.iconPath = pending
        ? new vscode.ThemeIcon(
            UNTRUSTED_PRESENTATION.icon,
            new vscode.ThemeColor(UNTRUSTED_PRESENTATION.themeColor),
          )
        : new vscode.ThemeIcon('circle-slash');
      this.tooltip = pending
        ? 'Not checked yet. Watchdog starts nothing until you approve. Select to review.'
        : 'You left this server out when approving. Select to change the approved servers.';
      this.command = pending
        ? { command: 'mcpWatchdog.reviewAndStart', title: 'Review and run first check' }
        : { command: 'mcpWatchdog.reviewTrust', title: 'Review trusted servers' };
      return;
    }

    const mode =
      status.probeMode === 'interval'
        ? 'interval probe'
        : status.probeMode === 'persistent'
          ? 'persistent'
          : undefined;
    const flapping = status.flapping ? ' (flapping)' : '';
    const disabled = status.disabled ? ' (disabled)' : '';
    const modeSuffix = mode ? ` · ${mode}` : '';
    const toolsSuffix =
      status.toolCount === 0
        ? ' · 0 tools'
        : status.toolCount !== undefined
          ? ` · ${status.toolCount} tools`
          : '';
    const accepted = status.accepted ? ' · accepted' : '';
    const guarded =
      status.guardMode === 'config_wrapped' || status.guardMode === 'provider' ? ' · guarded' : '';
    this.description =
      formatTreeDescription(status.state, status.lastPingMs) +
      modeSuffix +
      toolsSuffix +
      guarded +
      flapping +
      disabled +
      accepted;
    if (status.accepted) {
      this.contextValue = 'mcpWatchdogServerAccepted';
    } else if (status.state === 'failed') {
      this.contextValue = 'mcpWatchdogServerFailed';
    } else if (status.state === 'degraded') {
      this.contextValue = 'mcpWatchdogServerDegraded';
    } else {
      this.contextValue = 'mcpWatchdogServer';
    }

    const md = new vscode.MarkdownString();
    md.isTrusted = true;
    md.supportHtml = false;
    const p = STATE_PRESENTATION[status.state];
    const safeName = escapeMarkdownPlain(redactSecrets(status.name));
    md.appendMarkdown(`**${safeName}**\n\n`);
    md.appendMarkdown(`Status: **${p.label}**\n\n`);
    md.appendMarkdown(
      `Latency: ${status.lastPingMs !== undefined ? `${status.lastPingMs} ms` : '—'}\n\n`,
    );
    if (status.toolCount !== undefined) {
      md.appendMarkdown(`Tools: **${status.toolCount}**\n\n`);
    }
    if (status.probeMode) {
      md.appendMarkdown(
        `Mode: **${status.probeMode === 'interval' ? 'interval probe' : 'persistent'}**\n\n`,
      );
    }
    if (status.disabled) {
      md.appendMarkdown('Monitoring: **disabled** (per-server setting)\n\n');
    }
    if (status.guardNote) {
      md.appendMarkdown(`${escapeMarkdownPlain(status.guardNote)}\n\n`);
    }
    if (status.retryCount > 0) {
      md.appendMarkdown(`Retries: ${status.retryCount}\n\n`);
    }
    if (status.lastError) {
      md.appendMarkdown(`Error: ${escapeMarkdownPlain(redactSecrets(status.lastError))}\n\n`);
    }
    if (status.failureContext) {
      const snippet = status.failureContext.split('\n').slice(-3).join('\n');
      md.appendMarkdown('```\n' + escapeMarkdownPlain(redactSecrets(snippet)) + '\n```\n\n');
    }
    const args = encodeURIComponent(JSON.stringify([serverName]));
    md.appendMarkdown(`[Retry probe](command:mcpWatchdog.reconnectOne?${args})`);
    this.tooltip = md;

    this.iconPath = stateThemeIcon(status.state);

    this.command = {
      command: 'mcpWatchdog.reconnectOne',
      title: 'Retry probe',
      arguments: [serverName],
    };
  }
}

export class ServersTreeProvider implements vscode.TreeDataProvider<ServerTreeItem> {
  private readonly _onDidChange = new vscode.EventEmitter<ServerTreeItem | undefined | void>();
  readonly onDidChangeTreeData = this._onDidChange.event;

  constructor(private readonly getStatuses: () => ServerStatus[]) {}

  refresh(): void {
    this._onDidChange.fire();
  }

  getTreeItem(element: ServerTreeItem): vscode.TreeItem {
    return element;
  }

  getChildren(): ServerTreeItem[] {
    const statuses = this.getStatuses();
    return statuses.map((s) => new ServerTreeItem(s.name, s));
  }

  getParent(): undefined {
    return undefined;
  }
}
