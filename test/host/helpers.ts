import { execFileSync, spawnSync, type ChildProcess } from 'child_process';
import * as path from 'path';
import { isDeepStrictEqual } from 'util';
import * as vscode from 'vscode';

export const EXT_ID = 'mcp-watchdog.mcp-watchdog';
export const ECHO = 'echo';

export interface WatchdogStatus {
  name: string;
  state: string;
  lastError?: string;
  accepted?: boolean;
  verifiedOutcome?: string;
  guardMode?: 'off' | 'config_wrapped' | 'provider' | 'unsupported_transport';
  guardNote?: string;
}

export interface McpWatchdogApi {
  getStatuses(): WatchdogStatus[];
  getLastAlert(): { kind: string; message: string; actions: string[]; server: string } | undefined;
  revokeTrustForTests(): Promise<void>;
  acceptFailureForTests(serverName: string): Promise<void>;
  removeServerForTests(serverName: string): Promise<void>;
  setVerifiedOutcomeForTests(
    serverName: string,
    outcome: 'resolved' | 'unresolved' | 'unknown' | 'worsened',
  ): void;
  dispatchOverviewMessageForTests(msg: {
    type?: string;
    server?: string;
    fingerprint?: string;
  }): void;
  getOnboardingForTests(): {
    stage: string;
    installKind: 'fresh' | 'existing';
    approvedOnce: boolean;
    reviewFingerprint?: string;
    monitorCount: number;
    demoAvailable: boolean;
    overviewBody?: string;
  };
  reloadOnboardingStateForTests(opts?: { clear?: boolean }): Promise<void>;
  setWorkspaceTrustForTests(trusted: boolean | undefined): Promise<void>;
  getCatalogGuardStateForTests?: () => {
    provideCalls: number;
    resolveCalls: number;
    registered: boolean;
    activeProviderDefinitions: number;
    enabledServers: string[];
  };
  setGuardProviderDefinitionsForTests?: (
    defs: Array<{
      label: string;
      command: string;
      args: string[];
      env?: Record<string, string | null>;
      cwd?: string;
    }>,
  ) => void;
  enableCatalogGuardForTests?: (serverName: string) => Promise<boolean>;
  disableCatalogGuardForTests?: (serverName: string) => Promise<boolean>;
  startInvestigationForTests?: (serverName: string) => Promise<boolean>;
  stopInvestigationForTests?: (serverName: string) => Promise<{
    stopped: boolean;
    launches?: number;
    verdict?: string;
    reportIndex?: string;
  }>;
  onDidChangeForTests: vscode.Event<void>;
  settleForTests(): Promise<void>;
}

export function delay(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/** Repo checkout under test; the workspace folder is a temp copy outside it. */
export function extensionRoot(): string {
  const ext = vscode.extensions.getExtension(EXT_ID);
  if (!ext) {
    throw new Error(`Extension ${EXT_ID} not found`);
  }
  return ext.extensionPath;
}

export function workspaceRoot(): string {
  const folder = vscode.workspace.workspaceFolders?.[0];
  if (!folder) throw new Error('workspace folder required');
  return folder.uri.fsPath;
}

export async function activateWatchdog(): Promise<McpWatchdogApi> {
  const ext = vscode.extensions.getExtension(EXT_ID);
  if (!ext) {
    throw new Error(`Extension ${EXT_ID} not found`);
  }
  return (await ext.activate()) as McpWatchdogApi;
}

export interface WaitOptions {
  timeoutMs: number;
  /** Named in the timeout error. */
  what: string;
  /** Re-check whenever one of these fires. */
  events?: vscode.Event<unknown>[];
  /** Re-check at this interval as well: a backstop when events are given, the only trigger otherwise. */
  pollMs?: number;
  /** Extra state for the timeout error. */
  detail?: () => string;
}

/**
 * Resolves with the first result of `probe` that is neither undefined nor false.
 * Checks never overlap, so an async probe may take longer than `pollMs`.
 */
export function waitUntil<T>(
  probe: () => T | undefined | false | Promise<T | undefined | false>,
  opts: WaitOptions,
): Promise<T> {
  const events = opts.events ?? [];
  const pollMs = opts.pollMs ?? (events.length > 0 ? 1000 : 100);
  return new Promise<T>((resolve, reject) => {
    let finished = false;
    let checking = false;
    let recheck = false;
    const subscriptions: vscode.Disposable[] = [];
    const finish = (settle: () => void) => {
      if (finished) return;
      finished = true;
      clearInterval(poll);
      clearTimeout(timer);
      for (const subscription of subscriptions) subscription.dispose();
      settle();
    };
    const check = async (): Promise<void> => {
      if (finished) return;
      if (checking) {
        recheck = true;
        return;
      }
      checking = true;
      try {
        do {
          recheck = false;
          const value = await probe();
          if (value !== undefined && value !== false) {
            finish(() => resolve(value));
            return;
          }
        } while (recheck && !finished);
      } catch (err) {
        finish(() => reject(err));
      } finally {
        checking = false;
      }
    };
    const poll = setInterval(() => void check(), pollMs);
    const timer = setTimeout(() => {
      const extra = opts.detail ? `; ${opts.detail()}` : '';
      finish(() =>
        reject(new Error(`timed out after ${opts.timeoutMs}ms waiting for ${opts.what}${extra}`)),
      );
    }, opts.timeoutMs);
    for (const event of events) subscriptions.push(event(() => void check()));
    void check();
  });
}

export const isHealthy = (s: WatchdogStatus): boolean => s.state === 'healthy';
export const isDown = (s: WatchdogStatus): boolean =>
  s.state === 'failed' || s.state === 'degraded';

/** Waits for a status or alert change after which `probe` holds. */
export function waitForWatchdog<T>(
  api: McpWatchdogApi,
  what: string,
  probe: () => T | undefined | false,
  timeoutMs = 45_000,
): Promise<T> {
  return waitUntil(probe, {
    timeoutMs,
    what,
    events: [api.onDidChangeForTests],
    detail: () =>
      `statuses=${JSON.stringify(api.getStatuses())}; lastAlert=${JSON.stringify(api.getLastAlert())}`,
  });
}

export function waitForEcho(
  api: McpWatchdogApi,
  what: string,
  predicate: (s: WatchdogStatus) => boolean,
  timeoutMs = 45_000,
): Promise<WatchdogStatus> {
  return waitForWatchdog(
    api,
    `echo ${what}`,
    () => api.getStatuses().find((s) => s.name === ECHO && predicate(s)),
    timeoutMs,
  );
}

/**
 * Writes `mcpWatchdog.*` workspace settings, waits until the extension host sees them,
 * then lets the settings reload they trigger finish, so later waits see fresh statuses.
 */
export async function updateSettings(
  api: McpWatchdogApi,
  values: Record<string, unknown>,
): Promise<void> {
  const cfg = vscode.workspace.getConfiguration('mcpWatchdog');
  for (const [key, value] of Object.entries(values)) {
    await cfg.update(key, value, vscode.ConfigurationTarget.Workspace);
  }
  const applied = () => {
    const current = vscode.workspace.getConfiguration('mcpWatchdog');
    return Object.entries(values).every(([key, value]) =>
      isDeepStrictEqual(current.inspect(key)?.workspaceValue, value),
    );
  };
  await waitUntil(applied, {
    timeoutMs: 10_000,
    what: `settings ${Object.keys(values).join(', ')} to apply`,
    events: [vscode.workspace.onDidChangeConfiguration],
    pollMs: 50,
  });
  await api.settleForTests();
}

/**
 * Host-test isolation: set requireApproval, disable every discovered server
 * except echo (including globals merged from ~/.cursor/mcp.json), optionally
 * revoke trust, then reload so the test starts from fresh statuses.
 */
export async function setupEchoOnlyHost(
  api: McpWatchdogApi,
  opts: { requireApproval: boolean },
): Promise<void> {
  await updateSettings(api, { requireApproval: opts.requireApproval });
  // Revoking first lists every configured server as a placeholder without starting probes.
  if (opts.requireApproval) await api.revokeTrustForTests();

  const discovered = new Set(api.getStatuses().map((s) => s.name));
  for (const known of [
    'memory',
    'filesystem',
    'filesystem-vendored',
    'filesystem-vendored-fail',
    ECHO,
  ]) {
    discovered.add(known);
  }
  const perServer: Record<string, { enabled?: boolean; probeMode?: 'interval' | 'persistent' }> =
    {};
  for (const name of discovered) {
    perServer[name] =
      name === ECHO ? { enabled: true, probeMode: 'persistent' } : { enabled: false };
  }
  await updateSettings(api, { perServer });

  if (opts.requireApproval) await api.revokeTrustForTests();
  else await vscode.commands.executeCommand('mcpWatchdog.refresh');
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Kills this workspace copy's echo fixture. The fixture runs by absolute path
 * (`${workspaceFolder}/fixtures/echo-server.js`), so a parallel host shard's echo survives.
 */
export function killEchoServer(): void {
  const script = path.join(workspaceRoot(), 'fixtures', 'echo-server.js');
  try {
    execFileSync('pkill', ['-9', '-f', '--', escapeRegExp(script)], { stdio: 'ignore' });
  } catch {
    // no match: already dead
  }
}

/** Keeps killing echo so a persistent reconnect cannot bring it back while a failure is observed. */
export function keepEchoDown(): { stop(): void } {
  killEchoServer();
  const timer = setInterval(killEchoServer, 400);
  return { stop: () => clearInterval(timer) };
}

/**
 * Stops a child spawned with `detached: true` together with everything it started.
 * Sends SIGTERM to its process group, then SIGKILL if the leader has not exited in time.
 */
export async function stopProcessTree(child: ChildProcess, graceMs = 5_000): Promise<void> {
  const pid = child.pid;
  if (pid === undefined) return;
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore' });
    return;
  }
  const signalGroup = (signal: NodeJS.Signals) => {
    try {
      process.kill(-pid, signal);
    } catch {
      // group already gone
    }
  };
  const exited =
    child.exitCode !== null || child.signalCode !== null
      ? Promise.resolve()
      : new Promise<void>((resolve) => child.once('exit', () => resolve()));
  signalGroup('SIGTERM');
  let timer: NodeJS.Timeout | undefined;
  const grace = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, graceMs);
  });
  await Promise.race([exited, grace]);
  clearTimeout(timer);
  // Grandchildren can outlive the leader; SIGKILL on an empty group is a no-op.
  signalGroup('SIGKILL');
}
