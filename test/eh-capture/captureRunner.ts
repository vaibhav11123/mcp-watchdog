/**
 * Real Extension Host UI Capture Runner (V2 Validation).
 * Driven exclusively by `scripts/capture-eh-validation.mjs` (never imported by `npm run test:host`).
 */
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import type { McpWatchdogApi } from '../host/helpers';

const EXT_ID = 'mcp-watchdog.mcp-watchdog';

function delay(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function ipcPost(
  ipcUrl: string,
  route: string,
  payload: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const res = await fetch(`${ipcUrl}${route}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });
  if (!res.ok) {
    throw new Error(`IPC ${route} failed: ${res.status} ${await res.text()}`);
  }
  return (await res.json()) as Record<string, unknown>;
}

async function waitUntil(
  fn: () => boolean,
  timeoutMs: number,
  label: string,
  onTimeoutDetail?: () => string,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fn()) return;
    await delay(250);
  }
  const detail = onTimeoutDetail ? ` (${onTimeoutDetail()})` : '';
  throw new Error(`Timed out waiting for ${label}${detail}`);
}

export async function run(): Promise<void> {
  const ipcUrl = process.env.WATCHDOG_CAPTURE_IPC_URL;
  const wsDir = process.env.WATCHDOG_CAPTURE_WORKSPACE;
  const traceLog = process.env.WATCHDOG_CAPTURE_TRACE;
  const log = (msg: string): void => {
    console.error(`[captureRunner] ${msg}`);
    if (traceLog) fs.appendFileSync(traceLog, `${new Date().toISOString()} ${msg}\n`);
  };
  if (!ipcUrl || !wsDir) {
    throw new Error('WATCHDOG_CAPTURE_IPC_URL and WATCHDOG_CAPTURE_WORKSPACE must be set');
  }

  try {
    log('starting run()');
    const ext = vscode.extensions.getExtension(EXT_ID);
    if (!ext) throw new Error(`Extension ${EXT_ID} not found`);
    log('activating extension');
    const api = (await ext.activate()) as McpWatchdogApi;
    log('extension activated');

    const cfg = vscode.workspace.getConfiguration('mcpWatchdog');
    const wbCfg = vscode.workspace.getConfiguration('workbench');

    // Disable any user-global servers if present, leaving only our 2 core fixture servers for shots 1-5
    const knownGlobalNames = api
      .getStatuses()
      .map((s) => s.name)
      .filter((n) => n !== 'echo' && n !== 'guarded-fixture');
    const basePerServer: Record<
      string,
      { enabled?: boolean; probeMode?: 'interval' | 'persistent' }
    > = {
      echo: { enabled: true, probeMode: 'persistent' },
      'guarded-fixture': { enabled: true, probeMode: 'persistent' },
    };
    for (const extra of knownGlobalNames) {
      basePerServer[extra] = { enabled: false };
    }

    // Ensure Watchdog Activity Bar view container + both Overview and Servers views are visible
    // Close auxiliary right chat bar so the Watchdog sidebar has clean room without noise
    log('focusing Watchdog view');
    try {
      await vscode.commands.executeCommand('workbench.action.closeAuxiliaryBar');
    } catch {
      /* optional command */
    }
    await vscode.commands.executeCommand('workbench.view.extension.mcp-watchdog');
    await vscode.commands.executeCommand('mcpWatchdog.overview.focus');
    await delay(800);

    // 1) Untrusted / Approval QuickPick (Dark Modern, standard narrow sidebar)
    log('step 1: untrusted + reviewTrust');
    await cfg.update('requireApproval', true, vscode.ConfigurationTarget.Workspace);
    await cfg.update('perServer', basePerServer, vscode.ConfigurationTarget.Workspace);
    await api.revokeTrustForTests();
    await delay(900);

    const reviewPromise = vscode.commands.executeCommand('mcpWatchdog.reviewTrust');
    await delay(600);
    await ipcPost(ipcUrl, '/capture', {
      name: '01-untrusted-approval-dark.png',
      meta: { theme: 'Default Dark Modern', viewport: '1160x780', state: 'untrusted_quickpick' },
    });
    await vscode.commands.executeCommand('workbench.action.closeQuickOpen');
    await reviewPromise;
    log('step 1 done');

    // 2) Healthy + Catalog Guard active + visible keyboard focus outline (Dark Modern)
    log('step 2: healthy + Catalog Guard');
    await cfg.update('pingIntervalMs', 1500, vscode.ConfigurationTarget.Workspace);
    await cfg.update('requireApproval', false, vscode.ConfigurationTarget.Workspace);
    await delay(400);
    const mcpJsonPath = path.join(wsDir, '.vscode', 'mcp.json');
    const origMcpRaw = fs.readFileSync(mcpJsonPath, 'utf8');
    process.env.MCP_WATCHDOG_HOST_AUTOCONFIRM = '1';
    const guardEnabled = await api.enableCatalogGuardForTests?.('guarded-fixture');
    log(`step 2: guardEnabled=${String(guardEnabled)}`);
    if (!guardEnabled) {
      throw new Error('enableCatalogGuardForTests(guarded-fixture) returned false');
    }
    await vscode.commands.executeCommand('mcpWatchdog.refresh');
    await waitUntil(
      () => {
        const s = api.getStatuses();
        const echo = s.find((x) => x.name === 'echo');
        const guarded = s.find((x) => x.name === 'guarded-fixture');
        return echo?.state === 'healthy' && guarded?.state === 'healthy';
      },
      25_000,
      'echo & guarded-fixture healthy',
      () => JSON.stringify(api.getStatuses()),
    );
    await delay(600);
    await ipcPost(ipcUrl, '/focus-overview-button', {});
    await delay(250);
    await ipcPost(ipcUrl, '/capture', {
      name: '02-healthy-and-guard-dark.png',
      meta: { theme: 'Default Dark Modern', viewport: '1160x780', state: 'healthy_and_guarded' },
    });
    log('step 2 done');

    // 3) Failure toast (<= 3 actions) + Overview cause sentence + secret scrubbing + Editor session: Unknown
    log('step 3: failure toast + overview');
    await cfg.update('notify', 'failures', vscode.ConfigurationTarget.Workspace);
    await cfg.update('pingIntervalMs', 1200, vscode.ConfigurationTarget.Workspace);
    await cfg.update('degradedAlertDelayMs', 1000, vscode.ConfigurationTarget.Workspace);
    await ipcPost(ipcUrl, '/kill-echo-loop', { active: true });
    try {
      await waitUntil(
        () => {
          const echo = api.getStatuses().find((x) => x.name === 'echo');
          const alert = api.getLastAlert();
          return Boolean(
            echo &&
            (echo.state === 'failed' || echo.state === 'degraded') &&
            alert &&
            alert.server === 'echo' &&
            alert.actions.length <= 3,
          );
        },
        35_000,
        'echo failure + alert toast',
      );
      await delay(500);
      await ipcPost(ipcUrl, '/capture', {
        name: '03-failure-toast-and-overview-dark.png',
        meta: {
          theme: 'Default Dark Modern',
          viewport: '1160x780',
          state: 'failure_toast_and_overview',
          alert: api.getLastAlert(),
        },
      });
      log('step 3 done');

      // 4) Fix Quick Pick open over Overview/Servers
      log('step 4: fix quickpick');
      const fixPromise = vscode.commands.executeCommand('mcpWatchdog.fixFailure', 'echo');
      await delay(600);
      await ipcPost(ipcUrl, '/capture', {
        name: '04-fix-quickpick-dark.png',
        meta: { theme: 'Default Dark Modern', viewport: '1160x780', state: 'fix_quickpick' },
      });
      await vscode.commands.executeCommand('workbench.action.closeQuickOpen');
      await fixPromise;
      log('step 4 done');
    } finally {
      await ipcPost(ipcUrl, '/kill-echo-loop', { active: false });
    }

    // 5) Restored & Verified: resolved
    log('step 5: verified resolved');
    await vscode.commands.executeCommand('mcpWatchdog.refresh');
    await waitUntil(
      () => api.getStatuses().find((x) => x.name === 'echo')?.state === 'healthy',
      30_000,
      'echo recovered healthy',
    );
    api.setVerifiedOutcomeForTests('echo', 'resolved');
    await delay(500);
    await ipcPost(ipcUrl, '/capture', {
      name: '05-verified-resolved-dark.png',
      meta: { theme: 'Default Dark Modern', viewport: '1160x780', state: 'verified_resolved' },
    });
    log('step 5 done');

    // 6) Light Modern theme + wider window + Catalog Guard Server Selector QuickPick (includes HTTP unsupported hint)
    log('step 6: light guard selector quickpick');
    const withRemote = JSON.parse(fs.readFileSync(mcpJsonPath, 'utf8')) as {
      servers: Record<string, unknown>;
    };
    withRemote.servers['remote-preview'] = { type: 'http', url: 'http://127.0.0.1:41999/mcp' };
    fs.writeFileSync(mcpJsonPath, JSON.stringify(withRemote, null, 2));
    await cfg.update(
      'perServer',
      {
        ...basePerServer,
        'remote-preview': { enabled: true, probeMode: 'interval' },
      },
      vscode.ConfigurationTarget.Workspace,
    );
    await cfg.update(
      'catalogGuard.enabledServers',
      ['guarded-fixture', 'remote-preview'],
      vscode.ConfigurationTarget.Workspace,
    );
    await wbCfg.update('colorTheme', 'Default Light Modern', vscode.ConfigurationTarget.Global);
    await ipcPost(ipcUrl, '/resize-window', { width: 1320, height: 840 });
    await vscode.commands.executeCommand('mcpWatchdog.refresh');
    await delay(1000);
    const pickerPromise = vscode.commands.executeCommand('mcpWatchdog.enableCatalogGuard');
    await delay(650);
    await ipcPost(ipcUrl, '/capture', {
      name: '06-guard-selector-light.png',
      meta: {
        theme: 'Default Light Modern',
        viewport: '1320x840',
        state: 'guard_server_selector_light',
      },
    });
    await vscode.commands.executeCommand('workbench.action.closeQuickOpen');
    await Promise.race([pickerPromise, delay(2000)]);
    log('step 6 done');

    // 7) Light Modern theme + narrow sidebar (~880x760 window) + unsupported transport status
    log('step 7: light narrow sidebar');
    await ipcPost(ipcUrl, '/resize-window', { width: 880, height: 760 });
    await delay(700);
    await ipcPost(ipcUrl, '/capture', {
      name: '07-narrow-sidebar-light.png',
      meta: {
        theme: 'Default Light Modern',
        viewport: '880x760',
        state: 'narrow_sidebar_light_and_unsupported_guard',
      },
    });
    log('step 7 done');

    // Restore clean config in tmp workspace before exit
    await api.disableCatalogGuardForTests?.('guarded-fixture');
    fs.writeFileSync(mcpJsonPath, origMcpRaw);
    log('all steps done cleanly');
  } catch (err) {
    log(`ERROR: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
    throw err;
  }
}
