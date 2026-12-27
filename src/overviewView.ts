import * as vscode from 'vscode';
import type { ServerStatus } from './monitor';
import type { McpConfigStatus } from './config';
import {
  statusesSnapshot,
  renderOverviewBody,
  wrapOverviewDocument,
  type OverviewContext,
} from './ui/overviewHtml';

export interface OverviewMessage {
  type?: string;
  server?: string;
  fingerprint?: string;
}

export class OverviewViewProvider implements vscode.WebviewViewProvider {
  private view?: vscode.WebviewView;
  /** Last full document HTML — re-applied on resolve/visibility so untrusted never sticks as no_workspace. */
  private lastHtml?: string;
  private lastBody?: string;

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly onReviewMessage: (msg: OverviewMessage) => void = () => {},
  ) {}

  resolveWebviewView(
    webviewView: vscode.WebviewView,
    _context: vscode.WebviewViewResolveContext,
    _token: vscode.CancellationToken,
  ): void {
    this.view = webviewView;
    const webview = webviewView.webview;
    webview.options = {
      enableScripts: true,
      localResourceRoots: [this.extensionUri],
    };

    webview.html =
      this.lastHtml ??
      wrapOverviewDocument(
        renderOverviewBody(statusesSnapshot([], { kind: 'no_workspace' }, {})),
        String(Date.now()),
      );

    webviewView.onDidChangeVisibility(() => {
      if (webviewView.visible && this.lastHtml) {
        webviewView.webview.html = this.lastHtml;
      }
    });

    webview.onDidReceiveMessage((msg: OverviewMessage) => {
      void this.dispatchMessage(msg);
    });
  }

  /** Host-test hook: body HTML of the last render (what the webview shows). */
  getLastBodyForTests(): string | undefined {
    return this.lastBody;
  }

  /**
   * Host-test / EH hook: same path as Overview webview button clicks
   * (failed-row Show Log → showOutput, not reconnect).
   */
  dispatchMessage(msg: OverviewMessage): void {
    switch (msg.type) {
      case 'reconnectAll':
        void vscode.commands.executeCommand('mcpWatchdog.reconnectAll');
        break;
      case 'openConfig':
        void vscode.commands.executeCommand('mcpWatchdog.openMcpConfig');
        break;
      case 'showOutput':
        void vscode.commands.executeCommand('mcpWatchdog.showOutput');
        break;
      case 'openFolder':
        void vscode.commands.executeCommand('vscode.openFolder');
        break;
      case 'manageTrust':
        void vscode.commands.executeCommand('workbench.trust.manage');
        break;
      case 'openDemo':
        void vscode.commands.executeCommand('mcpWatchdog.openDemo');
        break;
      case 'reviewTrust':
        void vscode.commands.executeCommand('mcpWatchdog.reviewTrust');
        break;
      case 'approveReview':
      case 'deferReview':
      case 'resumeReview':
        this.onReviewMessage(msg);
        break;
      case 'reconnect':
        if (typeof msg.server === 'string') {
          void vscode.commands.executeCommand('mcpWatchdog.reconnectOne', msg.server);
        }
        break;
      case 'fixFailure':
        if (typeof msg.server === 'string') {
          void vscode.commands.executeCommand('mcpWatchdog.fixFailure', msg.server);
        }
        break;
      case 'starOnGitHub':
        void vscode.commands.executeCommand('mcpWatchdog.starOnGitHub');
        break;
    }
  }

  update(
    statuses: ServerStatus[],
    configStatus: McpConfigStatus,
    latencyByServer: Record<string, number[]> = {},
    context?: OverviewContext,
  ): void {
    const snapshot = statusesSnapshot(statuses, configStatus, latencyByServer, context);
    const body = renderOverviewBody(snapshot);
    const html = wrapOverviewDocument(body, String(Date.now()));
    this.lastBody = body;
    this.lastHtml = html;
    if (this.view) {
      this.view.webview.html = html;
    }
    if (!this.view) return;
    if (configStatus.kind === 'untrusted') {
      this.view.description = 'Needs review';
    } else if (statuses.some((s) => s.state === 'failed' || s.state === 'degraded')) {
      this.view.description = 'Needs attention';
    } else if (statuses.length > 0 && statuses.every((s) => s.state === 'healthy')) {
      this.view.description = 'All healthy';
    } else {
      this.view.description = undefined;
    }
  }
}
