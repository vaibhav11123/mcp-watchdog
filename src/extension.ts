import * as vscode from 'vscode';
import * as os from 'os';
import * as path from 'path';
import { ServerMonitor, ServerStatus, ServerState } from './monitor';
import {
  configSearchLocations,
  emptyViewMessage,
  loadMcpConfig,
  McpConfigStatus,
  watchMcpConfig,
} from './config';
import type { McpServerConfig, ServerOrigin } from './config-core';
import { McpStatusBar } from './statusBar';
import { Logger } from './logger';
import { ServersTreeProvider } from './serversTree';
import { OverviewViewProvider, type OverviewMessage } from './overviewView';
import { STATE_PRESENTATION } from './ui/statePresentation';
import {
  computeServerFingerprints,
  computeServerSetFingerprint,
  formatServerSummary,
  TrustStore,
} from './trust';
import {
  AWAITING_APPROVAL,
  buildReview,
  DEMO_COMMAND_ID,
  NOT_APPROVED,
  ONBOARDING_STATE_KEY,
  onboardingStage,
  resolveOnboardingState,
  type InstallKind,
  type OnboardingStage,
  type OnboardingState,
  type ReviewModel,
} from './onboarding';
import { AlertManager, type AlertDecision } from './alerts';
import { debounce, resolveServerOptions, type MonitorOptions } from './options';
import { ConfigDiagnostics } from './configDiagnostics';
import { IncidentRingBuffer } from './incidents';
import { LatencyHistory } from './latencyHistory';
import {
  RESTART_EDITOR_MCP_ACTION,
  editorMcpCommandsAvailable,
  failureAlertActionsWithEditorMcp,
  tryRestartEditorMcp,
  type EditorMcpHost,
} from './editorMcp';
import {
  acceptedFailuresStorageKey,
  normalizeAcceptedList,
  statusesForChip,
} from './failureTriage';
import { buildBridgePayload, postBridgeIncident, workspaceIdHash } from './cloudBridge';
import { mergeCredentialOverlay, secretStorageKey } from './credentialOverlay';
import { awsProfileFromEnv, matchRecipe } from './vendorRecipes';
import { resolveServerArg, runFixFailure, runRemoveServer } from './triageHost';
import { classifyFailure, diagnoseFailure } from './failureTriage';
import { resolveHostCapabilities, type HostCapabilities } from './hostCapabilities';
import { DoctorMetrics } from './incidentStore';
import type { VerifiedOutcome } from './verifyRecovery';
import { mergeVerifiedOutcome } from './verifiedOutcome';
import { redactSecrets } from './secretRedact';
import * as telemetry from './telemetry/client';

import type {
  ProbeModeSnapshot,
  TransportKind,
  TriageSurface,
  UiCommandName,
} from './telemetry/events';
import {
  disposeGithubStar,
  initGithubStar,
  notifyValueMoment,
  registerStarCommand,
} from './githubStar';
import {
  disposeReviewAsk,
  initReviewAsk,
  maybeAskForReview,
  registerReviewAskCommands,
} from './reviewAsk';
import { CatalogGuardHost, type CatalogGuardProviderEntry } from './catalogGuardHost';
import { InvestigationHost, type StopResult } from './investigationHost';

function trackUi(command: UiCommandName): void {
  telemetry.track('ui_command', { command });
}

function trackTriage(
  props: Omit<Parameters<typeof telemetry.track<'triage_action'>>[1], 'surface'> & {
    surface: TriageSurface;
  },
): void {
  telemetry.track('triage_action', props);
}

type StatusPickItem = vscode.QuickPickItem & { serverName: string };

const vscodeEditorMcpHost: EditorMcpHost = {
  getCommands: (filterInternal) => vscode.commands.getCommands(filterInternal),
  executeCommand: (command, ...rest) => vscode.commands.executeCommand(command, ...rest),
};

let editorMcpHintShown = false;

const monitors = new Map<string, ServerMonitor>();
let statusBar: McpStatusBar;
let logger: Logger;
const statuses = new Map<string, ServerStatus>();
let serversTreeProvider: ServersTreeProvider | undefined;
let overviewProvider: OverviewViewProvider | undefined;
let serversView: vscode.TreeView<vscode.TreeItem> | undefined;
let lastConfigStatus: McpConfigStatus = { kind: 'no_workspace' };
let configWatcher: vscode.Disposable | undefined;
let trustStore: TrustStore;
let extensionContext: vscode.ExtensionContext;
let onboardingState: OnboardingState = { firstSeenVersion: 'unknown', approvedOnce: true };
let installKind: InstallKind = 'existing';
let currentReview: ReviewModel | undefined;
let currentStage: OnboardingStage = 'no_workspace';
let demoAvailable = false;
let appliedContext = '';
/** Host tests cannot open Restricted Mode (the test runner disables workspace trust). */
let workspaceTrustOverrideForTests: boolean | undefined;
const REVIEW_DEFERRED_KEY = 'mcpWatchdog.reviewDeferred';
let alertManager: AlertManager;
let lastAlertForTest: AlertDecision | undefined;
const changedForTests = new vscode.EventEmitter<void>();
const reloadsInFlight = new Set<Promise<void>>();
let configDiagnostics: ConfigDiagnostics | undefined;
const incidentBuffer = new IncidentRingBuffer();
const latencyHistory = new LatencyHistory();
let serverOrigins: Record<string, ServerOrigin> = {};
let serverConfigs: Record<string, McpServerConfig> = {};
const watchdogOnlyCred = new Set<string>();
let bridgeFailLogged = false;
let acceptedNames = new Set<string>();
let hostCaps: HostCapabilities | undefined;
const doctorMetrics = new DoctorMetrics();
/** Survives reloadServers/status clear so Overview can keep Verified: after Fix (O4). */
const stickyVerified = new Map<string, VerifiedOutcome>();
let catalogGuardHost: CatalogGuardHost | undefined;
let investigationHost: InvestigationHost | undefined;

/** Joined sorted folder paths — trust key covers the full multi-root workspace. */
function workspacePath(): string {
  const folders = vscode.workspace.workspaceFolders;
  if (!folders?.length) return '';
  return folders
    .map((f) => f.uri.fsPath)
    .sort()
    .join('\0');
}

function loadAcceptedFromState(): void {
  acceptedNames = new Set(
    normalizeAcceptedList(extensionContext.workspaceState.get(acceptedFailuresStorageKey())),
  );
}

async function persistAccepted(): Promise<void> {
  await extensionContext.workspaceState.update(
    acceptedFailuresStorageKey(),
    [...acceptedNames].sort(),
  );
}

function annotateStatuses(list: ServerStatus[]): ServerStatus[] {
  return list.map((s) => {
    const guardDesc = catalogGuardHost?.describeServerGuard(s.name, serverConfigs[s.name]);
    return {
      ...s,
      accepted: acceptedNames.has(s.name),
      watchdogOnlyCred: watchdogOnlyCred.has(s.name) || undefined,
      ...(guardDesc && guardDesc.guardMode !== 'off'
        ? { guardMode: guardDesc.guardMode, guardNote: guardDesc.guardNote }
        : {}),
    };
  });
}

function workspaceTrusted(): boolean {
  return workspaceTrustOverrideForTests ?? vscode.workspace.isTrusted;
}

function reviewDeferred(): boolean {
  const deferred = extensionContext.workspaceState.get<string>(REVIEW_DEFERRED_KEY);
  return deferred !== undefined && deferred === currentReview?.fingerprint;
}

function refreshAllUi(): void {
  const list = annotateStatuses([...statuses.values()]);
  const deferred = reviewDeferred();
  currentStage = onboardingStage(lastConfigStatus, deferred);
  statusBar.update(statusesForChip(list, acceptedNames), lastConfigStatus);
  serversTreeProvider?.refresh();
  overviewProvider?.update(list, lastConfigStatus, latencyHistory.snapshot(), {
    review: currentReview,
    deferred,
    searchLocations:
      lastConfigStatus.kind === 'no_config'
        ? configSearchLocations().map(({ label, path: p }) => ({ label, path: p }))
        : undefined,
    demoAvailable,
  });
  if (serversView) {
    // Empty stages use the view's welcome content (package.json viewsWelcome) instead.
    serversView.message =
      currentStage === 'review' || currentStage === 'deferred'
        ? emptyViewMessage(lastConfigStatus)
        : undefined;
  }
  applyContextKeys();
  changedForTests.fire();
}

/** Drives viewsWelcome and walkthrough `when` clauses. */
function applyContextKeys(): void {
  const key = `${currentStage}|${demoAvailable}`;
  if (key === appliedContext) return;
  appliedContext = key;
  void vscode.commands.executeCommand('setContext', 'mcpWatchdog.stage', currentStage);
  void vscode.commands.executeCommand('setContext', 'mcpWatchdog.demoAvailable', demoAvailable);
}

async function refreshDemoAvailability(): Promise<void> {
  if (demoAvailable) return;
  try {
    demoAvailable = (await vscode.commands.getCommands(true)).includes(DEMO_COMMAND_ID);
  } catch {
    demoAvailable = false;
  }
}

function buildCurrentReview(
  servers: Record<string, McpServerConfig>,
  fingerprint: string,
  sources: string[],
): ReviewModel {
  const globals = getOptions();
  const per = getPerServerOverrides();
  const authProbeServers: string[] = [];
  const enabled = new Set<string>();
  for (const name of Object.keys(servers)) {
    const resolved = resolveServerOptions(globals, per, name);
    if (!resolved.enabled) continue;
    enabled.add(name);
    if (resolved.options.authProbe) authProbeServers.push(name);
  }
  return buildReview({
    fingerprint,
    servers,
    origins: serverOrigins,
    sources,
    approval: trustStore.get(),
    firstTime: !onboardingState.approvedOnce,
    isEnabled: (name) => enabled.has(name),
    homeDir: os.homedir(),
    plan: {
      probeMode: globals.probeMode,
      pingIntervalMs: globals.pingIntervalMs,
      listsTools: Boolean(globals.checkEmptyTools || globals.detectToolDrift),
      authProbeServers,
    },
  });
}

function transportOf(name: string): TransportKind {
  const cfg = serverConfigs[name];
  if (!cfg) return 'unknown';
  if (cfg.type === 'stdio' || cfg.type === 'http' || cfg.type === 'sse') return cfg.type;
  return 'unknown';
}

function failureClassFor(name: string, st: ServerStatus): ReturnType<typeof classifyFailure> {
  const cfg = serverConfigs[name];
  const awsProfile = cfg?.type === 'stdio' && cfg.env ? awsProfileFromEnv(cfg.env) : undefined;
  return classifyFailure({
    serverName: name,
    lastError: st.lastError,
    lastProbeError: st.lastProbeError,
    failureContext: st.failureContext,
    config: cfg,
    awsProfileId: awsProfile,
  });
}

function diagnosisFor(name: string, st: ServerStatus) {
  const cfg = serverConfigs[name];
  const awsProfile = cfg?.type === 'stdio' && cfg.env ? awsProfileFromEnv(cfg.env) : undefined;
  return diagnoseFailure({
    serverName: name,
    lastError: st.lastError,
    lastProbeError: st.lastProbeError,
    failureContext: st.failureContext,
    config: cfg,
    awsProfileId: awsProfile,
  });
}

function maybeTrackStateTransition(
  name: string,
  prev: ServerStatus | undefined,
  next: ServerStatus,
): void {
  if (!prev || prev.state === next.state) return;
  const props: {
    transport: TransportKind;
    stateFrom: ServerState;
    stateTo: ServerState;
    failureClass?: ReturnType<typeof classifyFailure>;
    causeId?: ReturnType<typeof diagnosisFor>['causeId'];
  } = {
    transport: transportOf(name),
    stateFrom: prev.state,
    stateTo: next.state,
  };
  if (next.state === 'failed' || next.state === 'degraded') {
    const d = diagnosisFor(name, next);
    props.failureClass = failureClassFor(name, next);
    props.causeId = d.causeId;
  }
  telemetry.track('state_transition', props, { serverKey: name });
  if ((prev.state === 'failed' || prev.state === 'degraded') && next.state === 'healthy') {
    notifyValueMoment();
  }
}

function maybePostBridge(name: string, prev: ServerStatus | undefined, next: ServerStatus): void {
  const cfg = vscode.workspace.getConfiguration('mcpWatchdog');
  if (!cfg.get<boolean>('cloudBridge.enabled', false)) return;
  const url = cfg.get<string>('cloudBridge.url', '').trim();
  if (!url) return;
  if (!prev || prev.state === next.state) {
    // Still post Accept updates when accepted flips with same state — handled separately.
    return;
  }
  const version =
    (extensionContext.extension.packageJSON as { version?: string }).version ?? '0.0.0';
  const payload = buildBridgePayload({
    workspaceIdHash: workspaceIdHash(workspacePath()),
    extensionVersion: version,
    serverName: name,
    config: serverConfigs[name],
    stateFrom: prev.state,
    stateTo: next.state,
    accepted: acceptedNames.has(name),
    toolCount: next.toolCount,
    toolDrift: next.toolDrift,
  });
  void postBridgeIncident(url, payload).then((r) => {
    if (!r.ok && !bridgeFailLogged) {
      bridgeFailLogged = true;
      logger.info(`[Watchdog] Cloud bridge post failed (fail-soft): ${r.error ?? r.status}`);
    }
  });
}

async function postBridgeAccepted(name: string, accepted: boolean): Promise<void> {
  const cfg = vscode.workspace.getConfiguration('mcpWatchdog');
  if (!cfg.get<boolean>('cloudBridge.enabled', false)) return;
  const url = cfg.get<string>('cloudBridge.url', '').trim();
  if (!url) return;
  const st = statuses.get(name);
  if (!st) return;
  const version =
    (extensionContext.extension.packageJSON as { version?: string }).version ?? '0.0.0';
  const payload = buildBridgePayload({
    workspaceIdHash: workspaceIdHash(workspacePath()),
    extensionVersion: version,
    serverName: name,
    config: serverConfigs[name],
    stateFrom: st.state,
    stateTo: st.state,
    accepted,
  });
  await postBridgeIncident(url, payload);
}

function resetConfigWatcher(): void {
  configWatcher?.dispose();
  configWatcher = watchMcpConfig(() => {
    logger.info('[Watchdog] MCP config changed — reloading servers');
    configDiagnostics?.refresh();
    void reloadServers();
  });
}

function requireApproval(): boolean {
  return vscode.workspace.getConfiguration('mcpWatchdog').get<boolean>('requireApproval', true);
}

function setUntrustedPlaceholders(
  servers: Record<string, McpServerConfig>,
  sources: string[],
  fingerprint: string,
): void {
  lastConfigStatus = {
    kind: 'untrusted',
    sources,
    serverCount: Object.keys(servers).length,
  };
  currentReview = buildCurrentReview(servers, fingerprint, sources);
  for (const name of Object.keys(servers)) {
    statuses.set(name, {
      name,
      state: 'disconnected',
      retryCount: 0,
      lastError: AWAITING_APPROVAL,
    });
  }
}

function onServerStatus(name: string, s: ServerStatus): void {
  const prev = statuses.get(name);
  incidentBuffer.recordChange(name, prev?.state, s.state, s.lastError);
  if (s.state === 'healthy' && s.lastPingMs !== undefined) {
    latencyHistory.push(name, s.lastPingMs);
  }
  if (s.state === 'healthy' && acceptedNames.has(name)) {
    acceptedNames.delete(name);
    void persistAccepted();
  }
  const withSticky = {
    ...s,
    verifiedOutcome: s.verifiedOutcome ?? stickyVerified.get(name),
  };
  const verifiedOutcome = mergeVerifiedOutcome(prev, withSticky);
  if (verifiedOutcome) stickyVerified.set(name, verifiedOutcome);
  else stickyVerified.delete(name);
  const withFlap = {
    ...withSticky,
    flapping: alertManager.getFlapping(name),
    accepted: acceptedNames.has(name),
    verifiedOutcome,
  };
  statuses.set(name, withFlap);
  alertManager.onStatusChange(withFlap);
  statuses.set(name, {
    ...withFlap,
    flapping: alertManager.getFlapping(name),
    accepted: acceptedNames.has(name),
  });

  maybePostBridge(name, prev, withFlap);
  maybeTrackStateTransition(name, prev, withFlap);
  if (s.toolDrift) {
    const note =
      s.toolDriftNote ??
      `tools changed${s.toolCount !== undefined ? ` (${s.toolCount} tools)` : ''}`;
    void vscode.window.showInformationMessage(`MCP Watchdog: ${name} — ${note}`);
  }
  if (
    withFlap.state === 'healthy' &&
    prev &&
    (prev.state === 'failed' || prev.state === 'degraded')
  ) {
    void maybeAskForReview(extensionContext);
  }
  refreshAllUi();
}

function startMonitor(name: string, serverConfig: McpServerConfig, opts: MonitorOptions): void {
  const monitor = new ServerMonitor(
    name,
    serverConfig,
    opts,
    (s) => onServerStatus(name, s),
    logger.getLogFn(),
  );
  monitors.set(name, monitor);
  void monitor.start();
}

async function notifyEditorMcpResult(
  result: Awaited<ReturnType<typeof tryRestartEditorMcp>>,
): Promise<void> {
  if (result.ok) {
    logger.info(
      `[Watchdog] Editor MCP restart via ${result.method}${result.detail ? ` (${result.detail})` : ''}`,
    );
    if (!editorMcpHintShown) {
      editorMcpHintShown = true;
      void vscode.window.showInformationMessage(
        'MCP Watchdog: attempted editor MCP restart (host workbench.mcp commands).',
      );
    }
    return;
  }
  logger.info(
    `[Watchdog] Editor MCP restart not completed (${result.method})${result.detail ? `: ${result.detail}` : ''}`,
  );
  if (result.method === 'unavailable' && !editorMcpHintShown) {
    editorMcpHintShown = true;
    void vscode.window.showInformationMessage(
      'Editor MCP commands not available on this host — use Reload Window if the editor client is stuck.',
    );
  } else if (result.method === 'listServer') {
    void vscode.window.showInformationMessage(
      result.detail ?? 'Opened MCP: List Servers — choose Restart on the stuck server.',
    );
  }
}

/** Retry Watchdog’s own probe. Does not restart the editor MCP client. */
async function retryProbe(serverName?: string): Promise<void> {
  if (serverName) {
    await monitors.get(serverName)?.forceReconnect();
    return;
  }
  for (const monitor of monitors.values()) {
    await monitor.forceReconnect();
  }
}

async function emitAlert(decision: AlertDecision): Promise<void> {
  lastAlertForTest = decision;
  changedForTests.fire();
  const show =
    decision.kind === 'error'
      ? vscode.window.showErrorMessage
      : decision.kind === 'warning' || decision.kind === 'flap'
        ? vscode.window.showWarningMessage
        : vscode.window.showInformationMessage;

  let actions = decision.actions;
  if (decision.actions.includes('Retry probe') || decision.actions.includes('Reload Window')) {
    try {
      const cmds = await vscode.commands.getCommands(true);
      actions = failureAlertActionsWithEditorMcp(editorMcpCommandsAvailable(cmds));
    } catch {
      actions = decision.actions;
    }
  }

  const picked = await show(decision.message, ...actions);
  if (!picked) return;

  if (picked === 'Retry probe') {
    trackTriage({ action: 'retry', surface: 'toast' });
    await retryProbe(decision.server);
  } else if (picked === RESTART_EDITOR_MCP_ACTION) {
    trackTriage({ action: 'restart_editor_mcp', surface: 'toast' });
    const result = await tryRestartEditorMcp(vscodeEditorMcpHost, decision.server);
    await notifyEditorMcpResult(result);
  } else if (picked === 'Show Log') {
    logger.show();
    const recent = monitors.get(decision.server)?.getRecentLog() ?? [];
    if (recent.length > 0) {
      logger.info(`--- recent ${decision.server} history ---`);
      for (const line of recent) logger.info(line);
    }
  } else if (picked === 'Reload Window') {
    await vscode.commands.executeCommand('workbench.action.reloadWindow');
  } else if (picked === 'Quit Cursor') {
    try {
      await vscode.commands.executeCommand('workbench.action.quit');
    } catch (err) {
      telemetry.trackError('quit_cursor', err);
      void vscode.window.showInformationMessage(
        'Quit Cursor fully (File → Quit / Exit), then reopen — Reload Window alone is sometimes not enough for stuck MCP.',
      );
    }
  } else if (picked === 'Mute 1h') {
    trackTriage({ action: 'mute', surface: 'toast' });
    alertManager.mute(decision.server, 60 * 60 * 1000);
  } else if (picked === 'Accept') {
    await acceptFailure(decision.server, 'toast');
  } else if (picked === 'Fix…') {
    await fixFailure(decision.server, 'toast');
  } else if (picked === 'Remove') {
    await removeServer(decision.server, 'toast');
  }
}

async function acceptFailure(
  serverName: string,
  surface: TriageSurface = 'command',
): Promise<void> {
  if (!serverName) return;
  const st = statuses.get(serverName);
  if (st?.lastError === AWAITING_APPROVAL) {
    void vscode.window.showInformationMessage(
      'This server has not been checked yet. Review it in Overview first; Accept is for failed checks only.',
    );
    return;
  }
  acceptedNames.add(serverName);
  await persistAccepted();
  const cur = statuses.get(serverName);
  if (cur) statuses.set(serverName, { ...cur, accepted: true });
  const fc = cur ? failureClassFor(serverName, cur) : undefined;
  trackTriage({
    action: 'accept',
    surface,
    ...(fc ? { failureClass: fc } : {}),
  });
  notifyValueMoment();
  await postBridgeAccepted(serverName, true);
  refreshAllUi();
  void vscode.window.showInformationMessage(
    `Accepted failure for ${serverName} — removed from status-bar chip (still Failed in Overview).`,
  );
}

async function clearAcceptance(serverName: string): Promise<void> {
  if (!serverName) return;
  acceptedNames.delete(serverName);
  await persistAccepted();
  const cur = statuses.get(serverName);
  if (cur) statuses.set(serverName, { ...cur, accepted: false });
  await postBridgeAccepted(serverName, false);
  refreshAllUi();
}

function setVerifiedOutcome(serverName: string, outcome: VerifiedOutcome): void {
  stickyVerified.set(serverName, outcome);
  const cur = statuses.get(serverName);
  if (!cur) return;
  statuses.set(serverName, { ...cur, verifiedOutcome: outcome });
  refreshAllUi();
}

async function fixFailure(serverName: string, surface: TriageSurface = 'command'): Promise<void> {
  const st = statuses.get(serverName);
  if (!st) {
    void vscode.window.showInformationMessage(`No status for ${serverName}.`);
    return;
  }
  await runFixFailure({
    serverName,
    status: st,
    config: serverConfigs[serverName],
    origin: serverOrigins[serverName],
    logger,
    secrets: extensionContext.secrets,
    surface,
    editorHost: vscodeEditorMcpHost,
    retryProbe,
    openConfigPath: async (filePath) => {
      const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(filePath));
      await vscode.window.showTextDocument(doc);
    },
    onWatchdogOnlyCred: (name) => {
      watchdogOnlyCred.add(name);
      refreshAllUi();
    },
    getStatus: (name) => statuses.get(name),
    onVerified: setVerifiedOutcome,
    hostCaps,
    workspaceRoot: vscode.workspace.workspaceFolders?.[0]?.uri.fsPath,
    doctorMetrics,
  });
}

async function removeServer(serverName: string, surface: TriageSurface = 'command'): Promise<void> {
  await runRemoveServer({
    serverName,
    origin: serverOrigins[serverName],
    origins: serverOrigins,
    logger,
    secrets: extensionContext.secrets,
    surface,
    clearAcceptance,
    disableServer: async (name) => {
      trackTriage({ action: 'remove', surface });
      notifyValueMoment();
      const cfg = vscode.workspace.getConfiguration('mcpWatchdog');
      const per = {
        ...(cfg.get<Record<string, Record<string, unknown>>>('perServer') ?? {}),
      };
      per[name] = { ...(per[name] ?? {}), enabled: false };
      await cfg.update('perServer', per, vscode.ConfigurationTarget.Workspace);
      void vscode.window.showInformationMessage(`Disabled Watchdog monitoring for ${name}.`);
    },
  });
}

async function loadCredentialOverlay(
  name: string,
  config: McpServerConfig,
): Promise<McpServerConfig> {
  const recipe = matchRecipe({ name, config });
  const slot = recipe?.credSlot;
  if (!slot || slot.kind === 'awsProfile') return config;
  try {
    const value = await extensionContext.secrets.get(secretStorageKey(name, slot.name));
    if (!value) return config;
    if (slot.kind === 'env') {
      return mergeCredentialOverlay(config, { env: { [slot.name]: value } });
    }
    return mergeCredentialOverlay(config, { headers: { [slot.name]: value } });
  } catch {
    return config;
  }
}

/**
 * One entry point for "start using Watchdog here", from the walkthrough, status bar,
 * Servers rows and commands. Never approves by itself: approval happens in the
 * Overview review (or the Choose servers list).
 */
async function reviewAndStart(): Promise<void> {
  switch (currentStage) {
    case 'restricted':
      await vscode.commands.executeCommand('workbench.trust.manage');
      return;
    case 'no_workspace':
      await vscode.commands.executeCommand('vscode.openFolder');
      return;
    case 'no_config':
    case 'empty_servers':
      await openMcpConfig();
      return;
    case 'deferred':
      await resumeReview();
      return;
    default:
      await focusServersView();
  }
}

async function onOverviewReviewMessage(msg: OverviewMessage): Promise<void> {
  if (msg.type === 'approveReview' && typeof msg.fingerprint === 'string') {
    await approveReviewed(msg.fingerprint);
  } else if (msg.type === 'deferReview') {
    await deferReview();
  } else if (msg.type === 'resumeReview') {
    await resumeReview();
  }
}

/**
 * Approves every server in the review the user saw. A config that changed after the
 * review was rendered is not approved; the Overview re-renders with the new review.
 */
async function approveReviewed(fingerprint: string): Promise<boolean> {
  if (!workspaceTrusted()) return false;
  const { status, config } = loadMcpConfig();
  if (!config || status.kind !== 'ok') {
    await reloadServers();
    return false;
  }
  if (computeServerSetFingerprint(config.servers) !== fingerprint) {
    logger.info('[Watchdog] MCP config changed after review was shown; showing the new review');
    await reloadServers();
    return false;
  }
  await recordApproval(fingerprint, config.servers, Object.keys(config.servers), 'overview');
  return true;
}

async function recordApproval(
  fingerprint: string,
  servers: Record<string, McpServerConfig>,
  allowed: string[],
  surface: 'overview' | 'quickpick',
): Promise<void> {
  await trustStore.approve(fingerprint, allowed, computeServerFingerprints(servers));
  await extensionContext.workspaceState.update(REVIEW_DEFERRED_KEY, undefined);
  if (!onboardingState.approvedOnce) {
    onboardingState = { ...onboardingState, approvedOnce: true };
    await extensionContext.globalState.update(ONBOARDING_STATE_KEY, onboardingState);
  }
  logger.info(`[Watchdog] Approved monitoring ${allowed.length} server(s); running first check`);
  telemetry.track('trust_decision', { outcome: 'allowed', allowedCount: allowed.length, surface });
  notifyValueMoment();
  await reloadServers();
}

async function deferReview(): Promise<void> {
  if (!currentReview) return;
  await extensionContext.workspaceState.update(REVIEW_DEFERRED_KEY, currentReview.fingerprint);
  telemetry.track('trust_decision', { outcome: 'deferred', allowedCount: 0, surface: 'overview' });
  refreshAllUi();
}

async function resumeReview(): Promise<void> {
  await extensionContext.workspaceState.update(REVIEW_DEFERRED_KEY, undefined);
  refreshAllUi();
  await focusServersView();
}

async function reviewTrustQuickPick(): Promise<void> {
  if (!workspaceTrusted()) {
    void vscode.window.showInformationMessage(
      'MCP Watchdog does not start servers in Restricted Mode. Trust this folder first.',
    );
    return;
  }
  const { status, config, origins = {} } = loadMcpConfig();
  if (!config || status.kind !== 'ok') {
    void vscode.window.showInformationMessage('No MCP servers to review.');
    return;
  }

  const servers = config.servers;
  const fingerprint = computeServerSetFingerprint(servers);
  const approval = trustStore.get();
  const preselected =
    approval?.fingerprint === fingerprint
      ? new Set(approval.allowedServers)
      : new Set(Object.keys(servers));

  const quickPick = vscode.window.createQuickPick<vscode.QuickPickItem & { serverName: string }>();
  quickPick.canSelectMany = true;
  quickPick.title = 'MCP Watchdog: Choose servers to check';
  quickPick.placeholder =
    'Selected servers are started and checked right away. Confirm with none selected to revoke approval.';
  quickPick.items = Object.entries(servers).map(([name, cfg]) => ({
    label: name,
    description: origins[name]?.label,
    detail: `${cfg.type === 'stdio' ? 'Starts' : 'Connects to'} ${redactSecrets(formatServerSummary(cfg))}`,
    serverName: name,
  }));
  quickPick.selectedItems = quickPick.items.filter((item) => preselected.has(item.serverName));

  const selected = await new Promise<typeof quickPick.selectedItems | undefined>((resolve) => {
    quickPick.onDidAccept(() => {
      resolve(quickPick.selectedItems);
      quickPick.hide();
    });
    quickPick.onDidHide(() => {
      resolve(undefined);
      quickPick.dispose();
    });
    quickPick.show();
  });

  if (selected === undefined) {
    return;
  }

  if (selected.length === 0) {
    await trustStore.revoke();
    logger.info('[Watchdog] Trust revoked for this workspace');
    telemetry.track('trust_decision', {
      outcome: 'revoked',
      allowedCount: 0,
      surface: 'quickpick',
    });
    void vscode.window.showInformationMessage('MCP Watchdog: trust revoked for this workspace.');
    await reloadServers();
    return;
  }

  await recordApproval(
    fingerprint,
    servers,
    selected.map((item) => item.serverName),
    'quickpick',
  );
  await focusServersView();
}

export interface McpWatchdogApi {
  getStatuses(): ServerStatus[];
  /** Host-test hook: last alert decision emitted (before user picks an action). */
  getLastAlert(): AlertDecision | undefined;
  revokeTrustForTests(): Promise<void>;
  /** Host-test hook: Accept without UI (same as acceptFailure command). */
  acceptFailureForTests(serverName: string): Promise<void>;
  /**
   * Host-test hook: Remove via runRemoveServer.
   * Set MCP_WATCHDOG_HOST_AUTOCONFIRM=1 to skip the modal.
   */
  removeServerForTests(serverName: string): Promise<void>;
  /** Host-test hook: set Overview Verified: line (Live EH L7). */
  setVerifiedOutcomeForTests(serverName: string, outcome: VerifiedOutcome): void;
  /**
   * Host-test hook: Overview card click path (webview `data-action`).
   * Use `{ type: 'showOutput' }` to assert Show Log → Output, not reconnect.
   */
  dispatchOverviewMessageForTests(msg: OverviewMessage): void;
  /** Host-test hook: first-run state as the Overview and context keys see it. */
  getOnboardingForTests(): {
    stage: OnboardingStage;
    installKind: InstallKind;
    approvedOnce: boolean;
    reviewFingerprint?: string;
    monitorCount: number;
    demoAvailable: boolean;
    overviewBody?: string;
  };
  /** Host-test hook: re-read the onboarding record as on a new activation. */
  reloadOnboardingStateForTests(opts?: { clear?: boolean }): Promise<void>;
  /** Host-test hook: act as if `workspace.isTrusted` were this value (undefined = real value). */
  setWorkspaceTrustForTests(trusted: boolean | undefined): Promise<void>;
  getCatalogGuardStateForTests(): {
    provideCalls: number;
    resolveCalls: number;
    registered: boolean;
    activeProviderDefinitions: number;
    enabledServers: string[];
  };
  setGuardProviderDefinitionsForTests(defs: CatalogGuardProviderEntry[]): void;
  enableCatalogGuardForTests(serverName: string): Promise<boolean>;
  disableCatalogGuardForTests(serverName: string): Promise<boolean>;
  startInvestigationForTests(serverName: string): Promise<boolean>;
  stopInvestigationForTests(serverName: string): Promise<StopResult>;
  /** Host-test hook: fires after any status, acceptance, verified-outcome or alert change. */
  onDidChangeForTests: vscode.Event<void>;
  /**
   * Host-test hook: runs a settings reload that is still waiting out its debounce now,
   * then resolves once no server reload is running.
   */
  settleForTests(): Promise<void>;
}

async function loadOnboardingState(context: vscode.ExtensionContext): Promise<void> {
  const version = (context.extension.packageJSON as { version?: string }).version ?? '0.0.0';
  const resolved = resolveOnboardingState(
    context.globalState.get(ONBOARDING_STATE_KEY),
    context.globalState.keys(),
    version,
  );
  onboardingState = resolved.state;
  installKind = resolved.installKind;
  if (resolved.changed) {
    await context.globalState.update(ONBOARDING_STATE_KEY, onboardingState);
  }
}

export async function activate(context: vscode.ExtensionContext): Promise<McpWatchdogApi> {
  extensionContext = context;
  trustStore = new TrustStore(context.globalState, workspacePath());
  await loadOnboardingState(context);

  logger = new Logger();
  telemetry.init(context);
  initGithubStar(context);
  initReviewAsk(context);
  context.subscriptions.push(
    { dispose: () => telemetry.dispose() },
    { dispose: () => disposeGithubStar() },
    { dispose: () => disposeReviewAsk() },
    registerStarCommand(context),
    ...registerReviewAskCommands(context),
  );
  configDiagnostics = new ConfigDiagnostics();
  context.subscriptions.push(configDiagnostics);
  loadAcceptedFromState();
  alertManager = new AlertManager(
    () =>
      vscode.workspace
        .getConfiguration('mcpWatchdog')
        .get<'all' | 'failures' | 'none'>('notify', 'failures'),
    (decision) => void emitAlert(decision),
    () => Date.now(),
    () =>
      vscode.workspace.getConfiguration('mcpWatchdog').get<number>('degradedAlertDelayMs', 60_000),
    (server) => acceptedNames.has(server),
  );
  statusBar = new McpStatusBar('mcpWatchdog.showStatus');

  overviewProvider = new OverviewViewProvider(
    context.extensionUri,
    (msg) => void onOverviewReviewMessage(msg),
  );
  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider('mcpWatchdog.overview', overviewProvider),
  );

  const serversTree = new ServersTreeProvider(() => annotateStatuses([...statuses.values()]));
  serversTreeProvider = serversTree;
  serversView = vscode.window.createTreeView('mcpWatchdog.servers', {
    treeDataProvider: serversTree,
  });
  serversView.message = emptyViewMessage({ kind: 'no_workspace' });

  context.subscriptions.push(logger, statusBar, serversView);
  configDiagnostics.refresh();

  context.subscriptions.push(
    vscode.commands.registerCommand('mcpWatchdog.showStatus', () => {
      trackUi('showStatus');
      return showStatusPanel();
    }),
    vscode.commands.registerCommand('mcpWatchdog.reconnectAll', () => {
      trackUi('reconnectAll');
      return reconnectAll();
    }),
    vscode.commands.registerCommand('mcpWatchdog.reconnectServer', () => {
      trackUi('reconnectServer');
      return reconnectServer();
    }),
    vscode.commands.registerCommand('mcpWatchdog.reconnectOne', async (arg: unknown) => {
      trackUi('reconnectServer');
      const name =
        typeof arg === 'string'
          ? arg
          : arg && typeof arg === 'object' && 'serverName' in arg
            ? String((arg as { serverName: string }).serverName)
            : undefined;
      if (name) await retryProbe(name);
    }),
    vscode.commands.registerCommand('mcpWatchdog.focusServersView', () => {
      trackUi('focusServersView');
      return focusServersView();
    }),
    vscode.commands.registerCommand('mcpWatchdog.openMcpConfig', () => {
      trackUi('openMcpConfig');
      return openMcpConfig();
    }),
    vscode.commands.registerCommand('mcpWatchdog.showOutput', () => {
      trackUi('showOutput');
      logger.show();
    }),
    vscode.commands.registerCommand('mcpWatchdog.refresh', () => {
      trackUi('refresh');
      return reloadServers();
    }),
    vscode.commands.registerCommand('mcpWatchdog.reviewTrust', () => {
      trackUi('reviewTrust');
      return reviewTrustQuickPick();
    }),
    vscode.commands.registerCommand('mcpWatchdog.reviewAndStart', () => {
      trackUi('reviewAndStart');
      return reviewAndStart();
    }),
    vscode.commands.registerCommand('mcpWatchdog.exportIncidentMarkdown', () => {
      trackUi('exportIncident');
      return exportIncidentMarkdown();
    }),
    vscode.commands.registerCommand('mcpWatchdog.acceptFailure', async (arg: unknown) => {
      trackUi('acceptFailure');
      const name = resolveServerArg(arg);
      const surface: TriageSurface = arg ? 'tree' : 'command';
      if (name) await acceptFailure(name, surface);
      else {
        const failed = [...statuses.values()].filter(
          (s) => s.state === 'failed' || s.state === 'degraded',
        );
        const pick = await vscode.window.showQuickPick(
          failed.map((s) => ({ label: s.name, serverName: s.name })),
          { placeHolder: 'Accept failure for…' },
        );
        if (pick) await acceptFailure(pick.serverName, 'command');
      }
    }),
    vscode.commands.registerCommand('mcpWatchdog.clearAcceptance', async (arg: unknown) => {
      trackUi('clearAcceptance');
      const name = resolveServerArg(arg);
      if (name) await clearAcceptance(name);
    }),
    vscode.commands.registerCommand('mcpWatchdog.fixFailure', async (arg: unknown) => {
      trackUi('fixFailure');
      const name = resolveServerArg(arg);
      const surface: TriageSurface = arg ? 'tree' : 'command';
      if (name) await fixFailure(name, surface);
      else {
        const failed = [...statuses.values()].filter(
          (s) => s.state === 'failed' || s.state === 'degraded',
        );
        const pick = await vscode.window.showQuickPick(
          failed.map((s) => ({ label: s.name, serverName: s.name })),
          { placeHolder: 'Fix failure for…' },
        );
        if (pick) await fixFailure(pick.serverName, 'command');
      }
    }),
    vscode.commands.registerCommand('mcpWatchdog.removeServer', async (arg: unknown) => {
      trackUi('removeServer');
      const name = resolveServerArg(arg);
      const surface: TriageSurface = arg ? 'tree' : 'command';
      if (name) await removeServer(name, surface);
      else {
        const pick = await vscode.window.showQuickPick(
          [...statuses.keys()].map((n) => ({ label: n, serverName: n })),
          { placeHolder: 'Remove server…' },
        );
        if (pick) await removeServer(pick.serverName, 'command');
      }
    }),
    vscode.commands.registerCommand('mcpWatchdog.enableCatalogGuard', async (arg: unknown) => {
      trackUi('enableCatalogGuard');
      const name = resolveServerArg(arg);
      await catalogGuardHost?.enableCatalogGuardInteractive(name);
    }),
    vscode.commands.registerCommand('mcpWatchdog.disableCatalogGuard', async (arg: unknown) => {
      trackUi('disableCatalogGuard');
      const name = resolveServerArg(arg);
      await catalogGuardHost?.disableCatalogGuardInteractive(name);
    }),
    vscode.commands.registerCommand('mcpWatchdog.investigateServer', async (arg: unknown) => {
      trackUi('investigateServer');
      await investigationHost?.startInteractive(resolveServerArg(arg));
    }),
    vscode.commands.registerCommand('mcpWatchdog.stopInvestigation', async (arg: unknown) => {
      trackUi('stopInvestigation');
      await investigationHost?.stopInteractive(resolveServerArg(arg));
    }),
  );

  context.subscriptions.push(
    vscode.window.onDidChangeWindowState((state) => {
      if (state.focused) {
        logger.info('[Watchdog] Window focus restored — running health checks');
        for (const monitor of monitors.values()) {
          monitor.wakeUp();
        }
      }
    }),
  );

  context.subscriptions.push(
    vscode.workspace.onDidChangeWorkspaceFolders(() => {
      trustStore = new TrustStore(extensionContext.globalState, workspacePath());
      resetConfigWatcher();
      void reloadServers();
    }),
    vscode.workspace.onDidGrantWorkspaceTrust(() => {
      logger.info('[Watchdog] Folder trusted — loading MCP config');
      void reloadServers();
    }),
  );

  resetConfigWatcher();
  context.subscriptions.push({ dispose: () => configWatcher?.dispose() });

  hostCaps = await resolveHostCapabilities(
    {
      appName: vscode.env.appName,
      appRoot: vscode.env.appRoot,
      appHost: vscode.env.appHost,
      uiKind: String(vscode.env.uiKind),
    },
    vscodeEditorMcpHost,
    vscode.version,
  );
  logger.info(
    `[Watchdog] HostCapabilities hostId=${hostCaps.hostId} canRestartServer=${hostCaps.canRestartServer} canObserveConnectionState=${hostCaps.canObserveConnectionState}`,
  );

  catalogGuardHost = new CatalogGuardHost(
    context,
    logger,
    () => ({
      configs: serverConfigs,
      origins: serverOrigins,
      hostCaps,
    }),
    () => reloadServers(),
  );
  context.subscriptions.push(catalogGuardHost);
  investigationHost = new InvestigationHost(
    context,
    logger,
    () => ({ configs: serverConfigs, origins: serverOrigins }),
    () => reloadServers(),
  );

  const debouncedSettingsReload = debounce(() => {
    logger.info('[Watchdog] Settings changed — reloading servers');
    void reloadServers();
  }, 500);
  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('mcpWatchdog')) {
        if (e.affectsConfiguration('mcpWatchdog.diagnostics')) {
          configDiagnostics?.refresh();
        }
        debouncedSettingsReload();
      }
    }),
  );

  await refreshDemoAvailability();
  try {
    await reloadServers();
  } catch (err) {
    telemetry.trackError('reload_servers', err);
    throw err;
  }

  const version = (context.extension.packageJSON as { version?: string }).version ?? '0.0.0';
  const editor = (vscode.env.appName || 'unknown').slice(0, 64);
  const snap = buildActivationSnapshot();
  telemetry.track('activation', {
    extVersion: version,
    editor,
    vscodeVersion: vscode.version,
    serverCount: snap.serverCount,
    monitoringCount: snap.monitoringCount,
    probeMode: snap.probeMode,
    cloudBridgeEnabled: snap.cloudBridgeEnabled,
    authProbeEnabledCount: snap.authProbeEnabledCount,
    $set: { extVersion: version, editor },
    $set_once: { firstEditor: editor },
  });

  return {
    getStatuses: () => annotateStatuses([...statuses.values()]),
    getLastAlert: () => lastAlertForTest,
    revokeTrustForTests: async () => {
      await trustStore.revoke();
      await context.workspaceState.update(REVIEW_DEFERRED_KEY, undefined);
      await reloadServers();
    },
    getOnboardingForTests: () => ({
      stage: currentStage,
      installKind,
      approvedOnce: onboardingState.approvedOnce,
      reviewFingerprint: currentReview?.fingerprint,
      monitorCount: monitors.size,
      demoAvailable,
      overviewBody: overviewProvider?.getLastBodyForTests(),
    }),
    reloadOnboardingStateForTests: async (opts) => {
      if (opts?.clear) {
        for (const key of context.globalState.keys()) {
          if (
            key === ONBOARDING_STATE_KEY ||
            key.startsWith('mcpWatchdog.trust.') ||
            key === 'mcpWatchdog.didFirstOpenNudge' ||
            key === 'mcpWatchdog.didRevealServersView'
          ) {
            await context.globalState.update(key, undefined);
          }
        }
      }
      await loadOnboardingState(context);
      await reloadServers();
    },
    setWorkspaceTrustForTests: async (trusted) => {
      workspaceTrustOverrideForTests = trusted;
      await reloadServers();
    },
    acceptFailureForTests: async (serverName: string) => {
      await acceptFailure(serverName);
    },
    removeServerForTests: async (serverName: string) => {
      await removeServer(serverName);
    },
    setVerifiedOutcomeForTests: (serverName: string, outcome: VerifiedOutcome) => {
      setVerifiedOutcome(serverName, outcome);
    },
    dispatchOverviewMessageForTests: (msg: OverviewMessage) => {
      overviewProvider?.dispatchMessage(msg);
    },
    getCatalogGuardStateForTests: () =>
      catalogGuardHost?.getStats() ?? {
        provideCalls: 0,
        resolveCalls: 0,
        registered: false,
        activeProviderDefinitions: 0,
        enabledServers: [],
      },
    setGuardProviderDefinitionsForTests: (defs: CatalogGuardProviderEntry[]) => {
      catalogGuardHost?.setProviderDefinitions(defs);
    },
    enableCatalogGuardForTests: async (serverName: string) =>
      (await catalogGuardHost?.enableCatalogGuardInteractive(serverName)) ?? false,
    disableCatalogGuardForTests: async (serverName: string) =>
      (await catalogGuardHost?.disableCatalogGuardInteractive(serverName)) ?? false,
    startInvestigationForTests: async (serverName: string) =>
      (await investigationHost?.startInteractive(serverName)) ?? false,
    stopInvestigationForTests: async (serverName: string) =>
      (await investigationHost?.stopInteractive(serverName)) ?? { stopped: false },
    onDidChangeForTests: changedForTests.event,
    settleForTests: async () => {
      debouncedSettingsReload.flush();
      while (reloadsInFlight.size > 0) {
        await Promise.allSettled([...reloadsInFlight]);
      }
    },
  };
}

async function focusServersView(): Promise<void> {
  await vscode.commands.executeCommand('workbench.view.extension.mcp-watchdog');
  await vscode.commands.executeCommand('mcpWatchdog.overview.focus');
}

function reloadServers(): Promise<void> {
  const run = reloadServersNow();
  reloadsInFlight.add(run);
  const done = () => reloadsInFlight.delete(run);
  run.then(done, done);
  return run;
}

async function reloadServersNow(): Promise<void> {
  for (const monitor of monitors.values()) {
    await monitor.stop();
  }
  for (const name of monitors.keys()) {
    alertManager.clearServer(name);
  }
  lastAlertForTest = undefined;
  monitors.clear();
  statuses.clear();

  trustStore = new TrustStore(extensionContext.globalState, workspacePath());
  currentReview = undefined;

  if (!workspaceTrusted()) {
    logger.info('[Watchdog] Restricted Mode — not reading MCP config or starting servers');
    lastConfigStatus = { kind: 'restricted' };
    serverOrigins = {};
    serverConfigs = {};
    refreshAllUi();
    return;
  }

  const loaded = loadMcpConfig();
  const { status, config } = loaded;
  lastConfigStatus = status;
  serverOrigins = loaded.origins ?? {};
  serverConfigs = config?.servers ?? {};

  // Drop Accept / sticky verify for servers that disappeared from merged config.
  if (config) {
    const names = new Set(Object.keys(config.servers));
    let changed = false;
    for (const n of [...acceptedNames]) {
      if (!names.has(n)) {
        acceptedNames.delete(n);
        changed = true;
      }
    }
    for (const n of [...stickyVerified.keys()]) {
      if (!names.has(n)) stickyVerified.delete(n);
    }
    if (changed) void persistAccepted();
  }

  if (!config || status.kind !== 'ok') {
    const detail =
      status.kind === 'no_config'
        ? 'No MCP config file found'
        : status.kind === 'empty_servers'
          ? 'No valid server entries in mcp.json'
          : status.kind === 'no_workspace'
            ? 'No workspace folder open'
            : 'MCP config not loaded';
    logger.info(`[Watchdog] ${detail}`);
    if (status.kind === 'no_config') await refreshDemoAvailability();
    statusBar.update([]);
    refreshAllUi();
    return;
  }

  const fingerprint = computeServerSetFingerprint(config.servers);
  const opts = getOptions();

  if (requireApproval()) {
    const approval = trustStore.get();
    const trusted = approval?.fingerprint === fingerprint ? new Set(approval.allowedServers) : null;

    if (!trusted) {
      setUntrustedPlaceholders(config.servers, status.sources, fingerprint);
      logger.info(
        `[Watchdog] ${Object.keys(config.servers).length} server(s) awaiting review in Overview`,
      );
      refreshAllUi();
      return;
    }

    for (const [name, serverConfig] of Object.entries(config.servers)) {
      if (!trusted.has(name)) {
        statuses.set(name, {
          name,
          state: 'disconnected',
          retryCount: 0,
          lastError: NOT_APPROVED,
        });
        continue;
      }
      startServer(name, serverConfig, opts);
    }
    lastConfigStatus = status;
  } else {
    for (const [name, serverConfig] of Object.entries(config.servers)) {
      startServer(name, serverConfig, opts);
    }
    lastConfigStatus = status;
  }

  logger.info(`[Watchdog] Monitoring ${monitors.size} server(s) from ${status.sources.join(', ')}`);
  refreshAllUi();
}

function getOptions(): MonitorOptions {
  const cfg = vscode.workspace.getConfiguration('mcpWatchdog');
  return {
    probeMode: cfg.get<'interval' | 'persistent'>('probeMode', 'interval'),
    pingIntervalMs: cfg.get<number>('pingIntervalMs', 30000),
    pingTimeoutMs: cfg.get<number>('pingTimeoutMs', 5000),
    maxRetries: cfg.get<number>('maxRetries', 5),
    initialBackoffMs: cfg.get<number>('initialBackoffMs', 1000),
    backoffMultiplier: cfg.get<number>('backoffMultiplier', 1.5),
    maxBackoffMs: cfg.get<number>('maxBackoffMs', 30000),
    checkEmptyTools: cfg.get<boolean>('checkEmptyTools', false),
    detectToolDrift: cfg.get<boolean>('detectToolDrift', false),
    passiveHttpProbe: cfg.get<boolean>('passiveHttpProbe', false),
  };
}

function buildActivationSnapshot(): {
  serverCount: number;
  monitoringCount: number;
  probeMode: ProbeModeSnapshot;
  cloudBridgeEnabled: boolean;
  authProbeEnabledCount: number;
} {
  const cfg = vscode.workspace.getConfiguration('mcpWatchdog');
  const globals = getOptions();
  const per = getPerServerOverrides();
  const names = Object.keys(serverConfigs);
  const modes = new Set<string>();
  let authProbeEnabledCount = 0;
  for (const name of names) {
    const resolved = resolveServerOptions(globals, per, name);
    if (!resolved.enabled) continue;
    modes.add(resolved.options.probeMode);
    if (resolved.options.authProbe) authProbeEnabledCount += 1;
  }
  let probeMode: ProbeModeSnapshot = 'none';
  if (modes.size === 1) probeMode = [...modes][0] as 'interval' | 'persistent';
  else if (modes.size > 1) probeMode = 'mixed';
  return {
    serverCount: names.length,
    monitoringCount: monitors.size,
    probeMode,
    cloudBridgeEnabled: cfg.get<boolean>('cloudBridge.enabled', false),
    authProbeEnabledCount,
  };
}

function getPerServerOverrides(): Record<string, import('./options').PerServerOverride> {
  return vscode.workspace.getConfiguration('mcpWatchdog').get('perServer', {});
}

function startServer(name: string, serverConfig: McpServerConfig, globals: MonitorOptions): void {
  const { enabled, options } = resolveServerOptions(globals, getPerServerOverrides(), name);
  if (!enabled) {
    statuses.set(name, {
      name,
      state: 'disconnected',
      retryCount: 0,
      disabled: true,
      probeMode: options.probeMode,
      accepted: acceptedNames.has(name),
    });
    return;
  }
  void loadCredentialOverlay(name, serverConfig).then((cfg) => {
    serverConfigs[name] = cfg;
    startMonitor(name, cfg, options);
  });
}

async function exportIncidentMarkdown(): Promise<void> {
  const md = incidentBuffer.exportToMarkdown();
  const defaultUri = vscode.Uri.file(
    path.join(os.homedir(), `mcp-watchdog-incidents-${new Date().toISOString().slice(0, 10)}.md`),
  );
  const uri = await vscode.window.showSaveDialog({
    defaultUri,
    filters: { Markdown: ['md'] },
    saveLabel: 'Export incidents',
  });
  if (!uri) return;
  await vscode.workspace.fs.writeFile(uri, Buffer.from(md, 'utf8'));
  const doc = await vscode.workspace.openTextDocument(uri);
  await vscode.window.showTextDocument(doc);
  void vscode.window.showInformationMessage(
    `MCP Watchdog: exported ${incidentBuffer.size} incident transition(s).`,
  );
}

async function openMcpConfig(): Promise<void> {
  const folders = vscode.workspace.workspaceFolders;
  if (!folders?.length) {
    void vscode.window.showInformationMessage(
      'Open a folder first, then add .vscode/mcp.json or .cursor/mcp.json.',
    );
    return;
  }

  let folder = folders[0];
  if (folders.length > 1) {
    const picked = await vscode.window.showQuickPick(
      folders.map((f) => ({
        label: f.name,
        description: f.uri.fsPath,
        folder: f,
      })),
      { placeHolder: 'Select workspace folder for MCP config' },
    );
    if (!picked) return;
    folder = picked.folder;
  }

  const root = folder.uri;
  const candidates = [
    vscode.Uri.joinPath(root, '.cursor', 'mcp.json'),
    vscode.Uri.joinPath(root, '.vscode', 'mcp.json'),
  ];

  for (const uri of candidates) {
    try {
      await vscode.workspace.fs.stat(uri);
      const doc = await vscode.workspace.openTextDocument(uri);
      await vscode.window.showTextDocument(doc);
      return;
    } catch {
      // try next
    }
  }

  const pick = await vscode.window.showQuickPick(
    [
      {
        label: 'Cursor project config',
        path: '.cursor/mcp.json',
        description: 'Recommended for Cursor',
      },
      {
        label: 'VS Code workspace config',
        path: '.vscode/mcp.json',
        description: 'Recommended for VS Code',
      },
    ],
    { placeHolder: 'Create MCP config file' },
  );
  if (!pick) return;

  const uri = vscode.Uri.joinPath(root, ...pick.path.split('/'));
  const template = pick.path.includes('.cursor')
    ? '{\n  "mcpServers": {\n    "example": {\n      "command": "npx",\n      "args": ["-y", "@modelcontextprotocol/server-memory"]\n    }\n  }\n}\n'
    : '{\n  "servers": {\n    "example": {\n      "type": "stdio",\n      "command": "npx",\n      "args": ["-y", "@modelcontextprotocol/server-memory"]\n    }\n  }\n}\n';

  await vscode.workspace.fs.writeFile(uri, Buffer.from(template, 'utf8'));
  const doc = await vscode.workspace.openTextDocument(uri);
  await vscode.window.showTextDocument(doc);
  void vscode.window.showInformationMessage(
    'MCP config created. Save the file to start monitoring.',
  );
}

async function reconnectAll(): Promise<void> {
  if (lastConfigStatus.kind === 'untrusted' || lastConfigStatus.kind === 'restricted') {
    await reviewAndStart();
    return;
  }
  void vscode.window.showInformationMessage('MCP Watchdog: retrying probes…');
  await retryProbe();
}

async function reconnectServer(): Promise<void> {
  if (lastConfigStatus.kind === 'untrusted' || lastConfigStatus.kind === 'restricted') {
    await reviewAndStart();
    return;
  }
  const names = [...monitors.keys()];
  if (names.length === 0) {
    void vscode.window.showInformationMessage(
      'No MCP servers configured. Add .vscode/mcp.json or .cursor/mcp.json, or run "MCP Watchdog: Open MCP Config".',
    );
    return;
  }
  const picked = await vscode.window.showQuickPick(names, {
    placeHolder: 'Select a server to retry',
  });
  if (picked) {
    await retryProbe(picked);
  }
}

const QUICK_PICK_ICON: Record<ServerState, string> = {
  healthy: '$(check)',
  connecting: '$(sync~spin)',
  degraded: '$(warning)',
  failed: '$(error)',
  disconnected: '$(circle-slash)',
};

async function showStatusPanel(): Promise<void> {
  // Before the first check, the Overview explains the next step better than a list.
  if (currentStage !== 'monitoring' || statuses.size === 0) {
    await focusServersView();
    return;
  }

  const items: StatusPickItem[] = [...statuses.values()].map((s) => {
    const ping = s.lastPingMs !== undefined ? ` · ${s.lastPingMs} ms` : '';
    return {
      label: `${QUICK_PICK_ICON[s.state]} ${s.name}`,
      description: `${STATE_PRESENTATION[s.state].label}${ping}`,
      detail: s.lastError ? redactSecrets(s.lastError).slice(0, 240) : undefined,
      serverName: s.name,
    };
  });

  const item = await vscode.window.showQuickPick<StatusPickItem>(items, {
    placeHolder: 'MCP servers — select to retry the probe',
    canPickMany: false,
  });
  if (!item) return;
  void vscode.window.showInformationMessage(`Retrying probe for ${item.serverName}…`);
  await retryProbe(item.serverName);
}

export async function deactivate(): Promise<void> {
  for (const monitor of monitors.values()) {
    await monitor.stop();
  }
}
