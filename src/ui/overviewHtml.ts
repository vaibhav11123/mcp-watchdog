import type { McpConfigStatus } from '../config-core';
import type { ServerStatus, ServerState } from '../monitor';
import { sparklineSvg } from '../latencyHistory';
import { causeSentence } from '../../packages/probe-core/src/diagnostics/index';
import { diagnoseFailure } from '../failureTriage';
import { redactSecrets } from '../secretRedact';
import { STATE_LABELS } from './stateLabels';
import { AWAITING_APPROVAL, NOT_APPROVED, type ReviewModel } from '../onboarding';

/** First-run inputs the extension host knows and the status list does not. */
export interface OverviewContext {
  review?: ReviewModel;
  /** User chose Not now for the current review. */
  deferred?: boolean;
  /** Files Watchdog reads, shown when none of them has servers. */
  searchLocations?: Array<{ label: string; path: string }>;
  /** The demo command is registered. */
  demoAvailable?: boolean;
}

export interface OverviewSnapshot {
  empty: boolean;
  context?: OverviewContext;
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
    notApproved?: boolean;
  }>;
}

export function statusesSnapshot(
  statuses: ServerStatus[],
  configStatus: McpConfigStatus,
  latencyByServer: Record<string, number[]>,
  context?: OverviewContext,
): OverviewSnapshot {
  const servers = statuses.map((s) => {
    const p = STATE_LABELS[s.state];
    const notApproved = s.state === 'disconnected' && s.lastError === NOT_APPROVED;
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
      label: notApproved ? 'Not approved' : p.label,
      ping: s.lastPingMs !== undefined ? `${s.lastPingMs} ms` : '—',
      error:
        needsDoctor || notApproved
          ? undefined
          : s.lastError
            ? redactSecrets(s.lastError)
            : undefined,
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
      ...(notApproved ? { notApproved } : {}),
    };
  });

  const checked = statuses.filter(
    (s) => !(s.state === 'disconnected' && s.lastError === NOT_APPROVED),
  );
  const healthy = checked.filter((s) => s.state === 'healthy').length;
  const failed = checked.filter((s) => s.state === 'failed').length;
  const attention = checked.filter(
    (s) => s.state === 'degraded' || s.state === 'connecting',
  ).length;

  return {
    empty: statuses.length === 0,
    ...(context ? { context } : {}),
    configStatus,
    healthy,
    attention,
    failed,
    total: checked.length,
    servers,
  };
}

/** Body HTML only (no document chrome) — for unit tests and webview. */
export function renderOverviewBody(data: OverviewSnapshot): string {
  if (data.configStatus.kind === 'restricted') {
    return renderRestrictedState();
  }
  if (data.configStatus.kind === 'untrusted') {
    if (data.context?.deferred) return renderDeferredState(data);
    if (data.context?.review) return renderReview(data.context.review);
    return renderUntrustedState(data);
  }
  if (data.empty) {
    return renderEmptyState(data.configStatus, data.context);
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
    h2 {
      margin: 0 0 6px;
      font-size: 13px;
      font-weight: 600;
    }
    h3 {
      margin: 14px 0 4px;
      font-size: 12px;
      font-weight: 600;
    }
    .lead { margin: 0 0 10px; }
    .muted, .note { color: var(--vscode-descriptionForeground); }
    .note { font-size: 12px; margin: 10px 0 0; }
    .bullets { list-style: disc; padding-left: 18px; margin: 0 0 6px; }
    .bullets li { display: list-item; padding: 2px 0; border: none; font-size: 12px; }
    .target {
      font-family: var(--vscode-editor-font-family);
      font-size: 11px;
      overflow-wrap: anywhere;
    }
    .tag {
      font-size: 10px;
      padding: 0 4px;
      margin-left: 4px;
      border-radius: 3px;
      border: 1px solid var(--vscode-editorWarning-foreground);
      color: var(--vscode-editorWarning-foreground);
    }
    details summary { cursor: pointer; font-size: 12px; margin: 4px 0; }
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
        const fingerprint = el.getAttribute('data-fingerprint');
        if ((action === 'reconnect' || action === 'fixFailure') && server) {
          vscode.postMessage({ type: action, server });
        } else if (action === 'approveReview' && fingerprint) {
          vscode.postMessage({ type: action, fingerprint });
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
        <div class="server-meta">${AWAITING_APPROVAL}</div>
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

const INTRO =
  'Watchdog checks that the MCP servers in your editor config respond, using its own connection, and names the cause when one fails.';
const REVIEW_VISIBLE_ROWS = 6;

/** The one approval step: what was found, what approval allows, what stays unknown. */
function renderReview(review: ReviewModel): string {
  const count = review.servers.length;
  const heading = review.changedSinceApproval
    ? 'Your MCP config changed since you last approved it'
    : `Found ${count} MCP server${count === 1 ? '' : 's'}`;
  const sources = review.sources.length
    ? `<p class="muted">From ${review.sources.map((s) => escapeHtml(s)).join(', ')}</p>`
    : '';
  const row = (s: ReviewModel['servers'][number]) => `
    <li>
      <span class="dot muted" aria-hidden="true"></span>
      <div style="flex:1;min-width:0">
        <div class="server-name">${escapeHtml(s.name)}${s.change ? `<span class="tag">${s.change}</span>` : ''}</div>
        <div class="server-meta">${s.transport === 'stdio' ? 'Starts' : 'Connects to'} <span class="target">${escapeHtml(s.target)}</span></div>
        ${s.secretNames.length ? `<div class="server-meta">${s.transport === 'stdio' ? 'Env' : 'Headers'}: ${s.secretNames.map((n) => escapeHtml(n)).join(', ')} (values hidden)</div>` : ''}
        ${s.willStart ? '' : '<div class="server-meta">Monitoring off in settings: will not start</div>'}
      </div>
    </li>`;
  const shown = review.servers.slice(0, REVIEW_VISIBLE_ROWS).map(row).join('');
  const rest = review.servers.slice(REVIEW_VISIBLE_ROWS);
  const more = rest.length
    ? `<details><summary>Show ${rest.length} more</summary><ul>${rest.map(row).join('')}</ul></details>`
    : '';
  return `
    <h1>MCP Watchdog</h1>
    ${review.firstTime ? `<p class="lead">${escapeHtml(INTRO)}</p>` : ''}
    <h2>${escapeHtml(heading)}</h2>
    ${sources}
    <ul aria-label="Servers to approve">${shown}</ul>
    ${more}
    <h3>If you allow</h3>
    <ul class="bullets">${review.allows.map((l) => `<li>${escapeHtml(l)}</li>`).join('')}</ul>
    <h3>What Watchdog cannot see</h3>
    <ul class="bullets">${review.unknowns.map((l) => `<li>${escapeHtml(l)}</li>`).join('')}</ul>
    <div class="actions" style="margin-top:12px">
      <button data-action="approveReview" data-fingerprint="${escapeHtml(review.fingerprint)}">Allow and run first check</button>
      <button class="secondary" data-action="reviewTrust">Choose servers…</button>
      <button class="link" data-action="deferReview">Not now</button>
    </div>
    <p class="note">Nothing has started yet. Approval is saved for this folder; if the config changes, you review again.</p>`;
}

function renderDeferredState(data: OverviewSnapshot): string {
  const count =
    data.configStatus.kind === 'untrusted' ? data.configStatus.serverCount : data.servers.length;
  return `
    <h1>MCP Watchdog</h1>
    <div class="empty">
      <p>${escapeHtml(`Not checking the ${count} MCP server${count === 1 ? '' : 's'} in this folder. Nothing has been started.`)}</p>
      <div class="actions">
        <button data-action="resumeReview">Review servers</button>
      </div>
    </div>`;
}

function renderRestrictedState(): string {
  return `
    <h1>MCP Watchdog</h1>
    <div class="empty">
      <h2>Restricted Mode</h2>
      <p>This folder is not trusted, so Watchdog does not read its MCP config or start any server. Trust the folder to review its servers.</p>
      <div class="actions">
        <button data-action="manageTrust">Manage Workspace Trust</button>
      </div>
    </div>`;
}

function renderEmptyState(configStatus: McpConfigStatus, context?: OverviewContext): string {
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

  let heading = 'No folder open';
  let message = 'Open a folder to start monitoring MCP servers.';
  let primary = { action: 'openFolder', label: 'Open folder' };
  let details = '';
  if (configStatus.kind === 'no_config') {
    heading = 'No MCP config found';
    message =
      'Add MCP config for this workspace (.cursor/mcp.json or .vscode/mcp.json). Watchdog picks up the file when you save it.';
    primary = { action: 'openConfig', label: 'Create MCP config' };
    const locations = context?.searchLocations ?? [];
    if (locations.length) {
      details = `
      <h3>Where Watchdog looked</h3>
      <ul class="bullets">${locations
        .map((l) => `<li title="${escapeHtml(l.path)}">${escapeHtml(l.label)}</li>`)
        .join('')}</ul>`;
    }
  } else if (configStatus.kind === 'empty_servers') {
    heading = 'No servers in your MCP config';
    message =
      'Config file found but no valid server entries. Each entry under "servers" or "mcpServers" needs a command (stdio) or a url (http or sse).';
    primary = { action: 'openConfig', label: 'Edit MCP config' };
  } else if (configStatus.kind === 'ok') {
    heading = 'No servers checked';
    message = 'No servers are being monitored yet. Check Settings or Review Trusted Servers.';
    primary = { action: 'reviewTrust', label: 'Review & allow' };
  }
  const demo =
    context?.demoAvailable && configStatus.kind !== 'ok'
      ? '<button class="secondary" data-action="openDemo">Try the demo</button>'
      : '';

  return `
    <h1>MCP Watchdog</h1>
    <div class="empty">
      <h2>${escapeHtml(heading)}</h2>
      <p>${escapeHtml(message)}</p>
      <div class="actions">
        <button data-action="${primary.action}">${escapeHtml(primary.label)}</button>
        ${demo}
        <button class="secondary" data-action="showOutput">View logs</button>
      </div>
      ${details}
    </div>`;
}

function renderDashboard(data: OverviewSnapshot): string {
  const connecting = data.servers.filter((s) => s.state === 'connecting').length;
  const summary =
    data.total > 0 && connecting === data.total
      ? `Checking ${data.total} server${data.total === 1 ? '' : 's'}…`
      : data.failed > 0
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
    </div>
    <p class="note">These results come from Watchdog's own connection. It does not read your editor's MCP session, which can differ.</p>`;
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
