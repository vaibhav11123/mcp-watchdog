import type { McpConfigStatus } from '../config-core';
import type { ServerStatus, ServerState } from '../monitor';
import { sparklineSvg } from '../latencyHistory';
import { causeSentence } from '../../packages/probe-core/src/diagnostics/index';
import { diagnoseFailure } from '../failureTriage';
import { redactSecrets } from '../secretRedact';
import { STATE_LABELS } from './stateLabels';

export interface OverviewSnapshot {
  empty: boolean;
  configStatus: McpConfigStatus;
  healthy: number;
  attention: number;
  failed: number;
  total: number;
  servers: Array<{
    name: string;
    state: ServerState;
    label: string;
    ping: string;
    /** Raw lastError — only for non-Doctor rows; failed/degraded use causeSentence. */
    error?: string;
    causeSentence?: string;
    firstActionLabel?: string;
    /** DoctorActionId for the overview primary link — must match click handler, not always reconnect. */
    firstActionId?: string;
    hostSessionUnknown?: boolean;
    verifiedOutcome?: string;
    dotClass: string;
    mode?: string;
    disabled?: boolean;
    accepted?: boolean;
    flapping?: boolean;
    watchdogOnlyCred?: boolean;
    toolCount?: number;
    guardMode?: ServerStatus['guardMode'];
    guardNote?: string;
    sparkline?: string;
  }>;
}

export function statusesSnapshot(
  statuses: ServerStatus[],
  configStatus: McpConfigStatus,
  latencyByServer: Record<string, number[]>,
): OverviewSnapshot {
  const servers = statuses.map((s) => {
    const p = STATE_LABELS[s.state];
    const dotClass =
      s.state === 'healthy'
        ? 'ok'
        : s.state === 'failed'
          ? 'bad'
          : s.state === 'connecting' || s.state === 'degraded'
            ? 'warn'
            : 'muted';
    const samples = latencyByServer[s.name] ?? [];
    const spark = sparklineSvg(samples);
    const needsDoctor = s.state === 'failed' || s.state === 'degraded';
    const diagnosis = needsDoctor
      ? diagnoseFailure({
          serverName: s.name,
          lastError: s.lastError,
          lastProbeError: s.lastProbeError,
          failureContext: s.failureContext,
        })
      : undefined;
    return {
      name: s.name,
      state: s.state,
      label: p.label,
      ping: s.lastPingMs !== undefined ? `${s.lastPingMs} ms` : '—',
      error: needsDoctor ? undefined : s.lastError ? redactSecrets(s.lastError) : undefined,
      causeSentence: diagnosis ? causeSentence(diagnosis.causeId) : undefined,
      firstActionLabel: diagnosis?.actions[0]?.label,
      firstActionId: diagnosis?.actions[0]?.id,
      hostSessionUnknown: needsDoctor,
      verifiedOutcome: s.verifiedOutcome,
      dotClass,
      mode:
        s.probeMode === 'interval'
          ? 'interval probe'
          : s.probeMode === 'persistent'
            ? 'persistent'
            : undefined,
      disabled: s.disabled,
      accepted: s.accepted,
      flapping: s.flapping,
      watchdogOnlyCred: s.watchdogOnlyCred,
      toolCount: s.toolCount,
      guardMode: s.guardMode,
      guardNote: s.guardNote ? redactSecrets(s.guardNote) : undefined,
      sparkline: spark || undefined,
    };
  });

  const healthy = statuses.filter((s) => s.state === 'healthy').length;
  const failed = statuses.filter((s) => s.state === 'failed').length;
  const attention = statuses.filter(
    (s) => s.state === 'degraded' || s.state === 'connecting',
  ).length;

  return {
    empty: statuses.length === 0,
    configStatus,
    healthy,
    attention,
    failed,
    total: statuses.length,
    servers,
  };
}

/** Body HTML only (no document chrome) — for unit tests and webview. */
export function renderOverviewBody(data: OverviewSnapshot): string {
  if (data.configStatus.kind === 'untrusted') {
    return renderUntrustedState(data);
  }
  if (data.empty) {
    return renderEmptyState(data.configStatus);
  }
  return renderDashboard(data);
}

export function wrapOverviewDocument(body: string, nonce: string): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <style>
    * { box-sizing: border-box; }
    body {
      margin: 0;
      padding: 12px 14px 16px;
      font-family: var(--vscode-font-family);
      font-size: var(--vscode-font-size);
      color: var(--vscode-foreground);
      background: var(--vscode-sideBar-background);
      line-height: 1.45;
      overflow-x: hidden;
    }
    h1 {
      margin: 0 0 4px;
      font-size: 11px;
      font-weight: 600;
      letter-spacing: 0.06em;
      text-transform: uppercase;
      color: var(--vscode-descriptionForeground);
    }
    .summary {
      font-size: 15px;
      font-weight: 600;
      margin-bottom: 12px;
    }
    .metrics {
      display: grid;
      grid-template-columns: repeat(3, 1fr);
      gap: 8px;
      margin-bottom: 14px;
    }
    .metric {
      padding: 10px 8px;
      border-radius: 6px;
      background: var(--vscode-editor-inactiveSelectionBackground);
      border: 1px solid var(--vscode-widget-border, transparent);
      text-align: center;
    }
    .metric strong {
      display: block;
      font-size: 18px;
      font-weight: 600;
      margin-bottom: 2px;
    }
    .metric span {
      font-size: 10px;
      text-transform: uppercase;
      letter-spacing: 0.04em;
      color: var(--vscode-descriptionForeground);
    }
    .metric.ok strong { color: #22c55e; }
    .metric.warn strong { color: var(--vscode-editorWarning-foreground); }
    .metric.bad strong { color: var(--vscode-errorForeground); }
    ul {
      list-style: none;
      margin: 0 0 14px;
      padding: 0;
    }
    li {
      display: flex;
      align-items: flex-start;
      gap: 8px;
      padding: 8px 0;
      border-bottom: 1px solid var(--vscode-sideBarSectionHeader-border, var(--vscode-widget-border, #333));
    }
    li:last-child { border-bottom: none; }
    .dot {
      width: 8px;
      height: 8px;
      border-radius: 50%;
      margin-top: 5px;
      flex-shrink: 0;
    }
    .dot.ok { background: #22c55e; }
    .dot.warn { background: var(--vscode-editorWarning-foreground); }
    .dot.bad { background: var(--vscode-errorForeground); }
    .dot.muted { background: var(--vscode-descriptionForeground); }
    .server-name { font-weight: 600; overflow-wrap: anywhere; }
    .server-meta {
      font-size: 12px;
      color: var(--vscode-descriptionForeground);
      overflow-wrap: anywhere;
    }
    .server-error {
      font-size: 11px;
      color: var(--vscode-errorForeground);
      margin-top: 4px;
      word-break: break-word;
    }
    .sparkline {
      display: inline-block;
      vertical-align: middle;
      margin-left: 6px;
      color: var(--vscode-descriptionForeground);
      opacity: 0.9;
    }
    .actions {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
    }
    button {
      cursor: pointer;
      border: none;
      border-radius: 4px;
      padding: 6px 10px;
      font-size: 12px;
      font-family: inherit;
      background: var(--vscode-button-background);
      color: var(--vscode-button-foreground);
    }
    button:hover { background: var(--vscode-button-hoverBackground); }
    button:focus-visible {
      outline: 2px solid var(--vscode-focusBorder, #007fd4);
      outline-offset: 2px;
    }
    button.secondary {
      background: var(--vscode-button-secondaryBackground);
      color: var(--vscode-button-secondaryForeground);
    }
    button.secondary:hover { background: var(--vscode-button-secondaryHoverBackground); }
    button.link {
      background: transparent;
      color: var(--vscode-textLink-foreground);
      padding: 6px 4px;
      text-decoration: underline;
    }
    .empty {
      padding: 8px 0;
    }
    .empty p { margin: 0 0 10px; color: var(--vscode-descriptionForeground); }
    @media (prefers-reduced-motion: reduce) {
      * { transition: none !important; }
    }
  </style>
</head>
<body>
  ${body}
  <script nonce="${nonce}">
    const vscode = acquireVsCodeApi();
    document.querySelectorAll('[data-action]').forEach((el) => {
      el.addEventListener('click', () => {
        const action = el.getAttribute('data-action');
        const server = el.getAttribute('data-server');
        if ((action === 'reconnect' || action === 'fixFailure') && server) {
          vscode.postMessage({ type: action, server });
        } else if (action) {
          vscode.postMessage({ type: action });
        }
      });
    });
  </script>
</body>
</html>`;
}

function renderUntrustedState(data: OverviewSnapshot): string {
  const rows = data.servers
    .map(
      (s) => `
    <li>
      <span class="dot muted" aria-hidden="true"></span>
      <div style="flex:1;min-width:0">
        <div class="server-name">${escapeHtml(s.name)}</div>
        <div class="server-meta">Awaiting approval</div>
      </div>
    </li>`,
    )
    .join('');

  const count =
    data.configStatus.kind === 'untrusted' ? data.configStatus.serverCount : data.servers.length;

  return `
    <h1>MCP Watchdog</h1>
    <div class="empty">
      <p>${escapeHtml(`${count} MCP server(s) need your approval before Watchdog can connect (stdio commands / HTTP URLs).`)}</p>
      ${rows ? `<ul>${rows}</ul>` : ''}
      <div class="actions">
        <button data-action="reviewTrust">Review &amp; allow</button>
        <button class="secondary" data-action="openConfig">MCP config</button>
      </div>
    </div>`;
}

function renderEmptyState(configStatus: McpConfigStatus): string {
  // Defensive: untrusted must never fall through here, but never show "Open a folder" for it.
  if (configStatus.kind === 'untrusted') {
    return renderUntrustedState({
      empty: true,
      configStatus,
      healthy: 0,
      attention: 0,
      failed: 0,
      total: 0,
      servers: [],
    });
  }

  let message = 'Open a folder to start monitoring MCP servers.';
  let primary = { action: 'openFolder', label: 'Open folder' };
  if (configStatus.kind === 'no_config') {
    message = 'Add MCP config for this workspace (.cursor/mcp.json or .vscode/mcp.json).';
    primary = { action: 'openConfig', label: 'Create MCP config' };
  } else if (configStatus.kind === 'empty_servers') {
    message = 'Config file found but no valid server entries.';
    primary = { action: 'openConfig', label: 'Edit MCP config' };
  } else if (configStatus.kind === 'ok') {
    message = 'No servers are being monitored yet. Check Settings or Review Trusted Servers.';
    primary = { action: 'reviewTrust', label: 'Review & allow' };
  }

  return `
    <h1>MCP Watchdog</h1>
    <div class="empty">
      <p>${escapeHtml(message)}</p>
      <div class="actions">
        <button data-action="${primary.action}">${escapeHtml(primary.label)}</button>
        <button class="secondary" data-action="showOutput">View logs</button>
      </div>
    </div>`;
}

function renderDashboard(data: OverviewSnapshot): string {
  const summary =
    data.failed > 0
      ? `${data.failed} failed · ${data.healthy}/${data.total} healthy`
      : data.attention > 0
        ? `${data.attention} reconnecting · ${data.healthy}/${data.total} healthy`
        : data.healthy === data.total && data.total > 0
          ? `All ${data.total} servers healthy`
          : `${data.healthy}/${data.total} healthy`;

  const rows = data.servers
    .map(
      (s) => `
    <li>
      <span class="dot ${s.dotClass}" aria-hidden="true"></span>
      <div style="flex:1;min-width:0">
        <div class="server-name">${escapeHtml(s.name)}${s.accepted ? ' <span class="server-meta">(Accepted)</span>' : ''}${s.sparkline ? `<span class="sparkline">${s.sparkline}</span>` : ''}</div>
        <div class="server-meta">${escapeHtml(s.label)} · ${escapeHtml(s.ping)}${s.mode ? ` · ${escapeHtml(s.mode)}` : ''}${s.toolCount !== undefined ? ` · ${s.toolCount} tools` : ''}${s.guardMode === 'config_wrapped' || s.guardMode === 'provider' ? ' · Catalog Guard' : s.guardMode === 'unsupported_transport' ? ' · Guard unsupported (stdio only)' : ''}${s.flapping ? ' · flapping' : ''}${s.disabled ? ' · disabled' : ''}${s.accepted ? ' · accepted' : ''}</div>
        ${s.watchdogOnlyCred ? `<div class="server-meta">Watchdog authenticated; editor may still need key</div>` : ''}
        ${s.guardNote ? `<div class="server-meta">${escapeHtml(s.guardNote)}</div>` : ''}
        ${s.causeSentence ? `<div class="server-error">${escapeHtml(s.causeSentence)}</div>` : ''}
        ${s.error && !s.causeSentence ? `<div class="server-error">${escapeHtml(s.error)}</div>` : ''}
        ${s.hostSessionUnknown ? `<div class="server-meta">Editor session: Unknown</div>` : ''}
        ${s.verifiedOutcome ? `<div class="server-meta">Verified: ${escapeHtml(s.verifiedOutcome)}</div>` : ''}
        ${
          s.state === 'failed' || s.state === 'degraded'
            ? `<div class="actions" style="margin-top:6px">${renderRowPrimaryAction(s.name, s.firstActionId, s.firstActionLabel)}</div>`
            : ''
        }
      </div>
    </li>`,
    )
    .join('');

  return `
    <h1>MCP Watchdog</h1>
    <div class="summary">${escapeHtml(summary)}</div>
    <div class="metrics">
      <div class="metric ok"><strong>${data.healthy}</strong><span>Healthy</span></div>
      <div class="metric warn"><strong>${data.attention}</strong><span>Reconnecting</span></div>
      <div class="metric bad"><strong>${data.failed}</strong><span>Failed</span></div>
    </div>
    <ul>${rows}</ul>
    <div class="actions">
      <button data-action="reconnectAll">Retry all probes</button>
      <button class="secondary" data-action="openConfig">MCP config</button>
      <button class="secondary" data-action="showOutput">Logs</button>
    </div>`;
}

/** Map Doctor first action → webview click (label must match behavior). */
export function renderRowPrimaryAction(
  serverName: string,
  actionId: string | undefined,
  actionLabel: string | undefined,
): string {
  const label = escapeHtml(actionLabel ?? 'Retry probe');
  const server = escapeHtml(serverName);
  switch (actionId) {
    case 'show.log':
      return `<button class="link" data-action="showOutput">${label}</button>`;
    case 'open.config':
      return `<button class="link" data-action="openConfig">${label}</button>`;
    case 'retry.probe':
      return `<button class="link" data-action="reconnect" data-server="${server}">${label}</button>`;
    default:
      // Unknown primary step → open Fix QP (never pretend a Show Log click is a retry).
      return `<button class="link" data-action="fixFailure" data-server="${server}">${label}</button>`;
  }
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}
