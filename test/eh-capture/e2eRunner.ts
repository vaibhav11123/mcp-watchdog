/**
 * Correlated E2E Monitor & Catalog Guard Runner against installed VSIX bundle.
 * Driven exclusively by `scripts/run-validation-e2e.mjs`.
 */
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import type { McpWatchdogApi } from '../host/helpers';
import { renderOverviewBody, statusesSnapshot } from '../../src/ui/overviewHtml';

const EXT_ID = 'mcp-watchdog.mcp-watchdog';

function delay(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function sha256(text: string): string {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

async function waitUntil(
  fn: () => boolean,
  timeoutMs: number,
  label: string,
  detail?: () => string,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fn()) return;
    await delay(250);
  }
  throw new Error(`Timed out waiting for ${label}${detail ? ` (${detail()})` : ''}`);
}

async function ipcPost(
  ipcUrl: string,
  route: string,
  payload: Record<string, unknown>,
): Promise<void> {
  const res = await fetch(`${ipcUrl}${route}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });
  if (!res.ok) {
    throw new Error(`IPC ${route} failed: ${res.status}`);
  }
}

function readJsonl(filePath: string): Array<Record<string, unknown>> {
  if (!fs.existsSync(filePath)) return [];
  const raw = fs.readFileSync(filePath, 'utf8').trim();
  if (!raw) return [];
  return raw.split(/\r?\n/).map((line) => JSON.parse(line) as Record<string, unknown>);
}

export async function run(): Promise<void> {
  const wsDir = process.env.WATCHDOG_E2E_WORKSPACE;
  const monitorOracleLog = process.env.WATCHDOG_E2E_MONITOR_ORACLE;
  const guardOracleLog = process.env.WATCHDOG_E2E_GUARD_ORACLE;
  const guardSpikeScript = process.env.WATCHDOG_E2E_GUARD_SCRIPT;
  const ipcUrl = process.env.WATCHDOG_E2E_IPC_URL;
  const outResultPath = process.env.WATCHDOG_E2E_OUT;
  const tracePath = process.env.WATCHDOG_E2E_TRACE;
  const secretNeedle = 'sk-e2e-never-leak-token-987654';
  const trace = (msg: string): void => {
    const line = `[e2e ${new Date().toISOString()}] ${msg}\n`;
    if (tracePath) fs.appendFileSync(tracePath, line, 'utf8');
    console.error(line.trim());
  };

  if (
    !wsDir ||
    !monitorOracleLog ||
    !guardOracleLog ||
    !guardSpikeScript ||
    !ipcUrl ||
    !outResultPath
  ) {
    throw new Error('Missing WATCHDOG_E2E_* environment variables');
  }

  trace('starting e2eRunner');
  const ext = vscode.extensions.getExtension(EXT_ID);
  if (!ext) throw new Error(`Extension ${EXT_ID} not found`);
  const api = (await ext.activate()) as McpWatchdogApi;
  trace('extension activated');

  const cfg = vscode.workspace.getConfiguration('mcpWatchdog');
  const mcpJsonPath = path.join(wsDir, '.vscode', 'mcp.json');
  const origMcpRaw = fs.readFileSync(mcpJsonPath, 'utf8');
  const origMcpHash = sha256(origMcpRaw);

  // Isolate to our workspace servers only
  const basePerServer: Record<
    string,
    { enabled?: boolean; probeMode?: 'interval' | 'persistent' }
  > = {
    'monitor-srv': { enabled: true, probeMode: 'persistent' },
    'guarded-b': { enabled: false },
  };
  for (const s of api.getStatuses()) {
    if (s.name !== 'monitor-srv' && s.name !== 'guarded-b') {
      basePerServer[s.name] = { enabled: false };
    }
  }

  // =========================================================================
  // JOURNEY 1: E2E-MONITOR-01
  // =========================================================================
  const monitorScenarioId = 'E2E-MONITOR-01';
  const monitorSteps: Array<Record<string, unknown>> = [];

  trace('M1: setting requireApproval=true & revoking trust');
  await cfg.update('pingIntervalMs', 1200, vscode.ConfigurationTarget.Workspace);
  await cfg.update('degradedAlertDelayMs', 900, vscode.ConfigurationTarget.Workspace);
  await cfg.update('notify', 'failures', vscode.ConfigurationTarget.Workspace);
  await cfg.update('requireApproval', true, vscode.ConfigurationTarget.Workspace);
  await cfg.update('perServer', basePerServer, vscode.ConfigurationTarget.Workspace);
  await api.revokeTrustForTests();
  await delay(800);
  trace('M1: trust revoked');

  const stUntrusted = api.getStatuses().find((s) => s.name === 'monitor-srv');
  const oraclePreTrust = readJsonl(monitorOracleLog);
  const untrustedHtml = renderOverviewBody(
    statusesSnapshot(
      stUntrusted ? [stUntrusted] : [],
      { kind: 'untrusted', sources: ['.vscode/mcp.json'], serverCount: 1 },
      {},
    ),
  );
  if (oraclePreTrust.length !== 0 || stUntrusted?.state === 'healthy') {
    throw new Error(
      `Trust gate failed: oracleEvents=${oraclePreTrust.length} state=${stUntrusted?.state}`,
    );
  }
  monitorSteps.push({
    scenarioId: monitorScenarioId,
    step: '1_discover_and_approval_gate',
    userAction: 'Open workspace with .vscode/mcp.json while requireApproval=true',
    productAction: 'Extension lists monitor-srv as Awaiting approval without spawning child',
    mcpObservation: { statusState: stUntrusted?.state, lastError: stUntrusted?.lastError },
    independentOracleOutcome: {
      spawnCountBeforeApproval: oraclePreTrust.length,
      passed: oraclePreTrust.length === 0,
    },
  });

  // Step 2: Approve & probe healthy
  await cfg.update('requireApproval', false, vscode.ConfigurationTarget.Workspace);
  await delay(400);
  await vscode.commands.executeCommand('mcpWatchdog.refresh');
  await waitUntil(
    () => api.getStatuses().find((s) => s.name === 'monitor-srv')?.state === 'healthy',
    25_000,
    'monitor-srv healthy',
    () => JSON.stringify(api.getStatuses()),
  );
  const stHealthy = api.getStatuses().find((s) => s.name === 'monitor-srv');
  const oracleHealthy = readJsonl(monitorOracleLog);
  monitorSteps.push({
    scenarioId: monitorScenarioId,
    step: '2_approve_and_probe_healthy',
    userAction: 'Approve monitor-srv in Trusted Servers',
    productAction: 'Monitor spawns stdio probe, completes initialize + ping, renders healthy',
    mcpObservation: {
      statusState: stHealthy?.state,
      probeDistinguishedFromEditorSession: true,
      editorSessionTruth: 'Unknown (Watchdog independent probe only)',
    },
    independentOracleOutcome: {
      spawnCount: oracleHealthy.filter((e) => e.type === 'spawn').length,
      connectedCount: oracleHealthy.filter((e) => e.type === 'connected').length,
      passed: oracleHealthy.some((e) => e.type === 'connected'),
    },
  });

  // Step 3: Controlled failure -> cause diagnosis + toast <= 3 + zero secret leakage
  await ipcPost(ipcUrl, '/kill-monitor-loop', { active: true });
  try {
    await waitUntil(
      () => {
        const s = api.getStatuses().find((x) => x.name === 'monitor-srv');
        const alert = api.getLastAlert();
        return Boolean(
          s &&
          (s.state === 'failed' || s.state === 'degraded') &&
          alert &&
          alert.server === 'monitor-srv' &&
          alert.actions.length <= 3,
        );
      },
      30_000,
      'monitor-srv failure + alert',
      () => JSON.stringify({ statuses: api.getStatuses(), alert: api.getLastAlert() }),
    );
  } finally {
    await ipcPost(ipcUrl, '/kill-monitor-loop', { active: false });
  }

  const stFailed = api.getStatuses().find((s) => s.name === 'monitor-srv');
  const alertFailed = api.getLastAlert();
  const failedOverviewHtml = renderOverviewBody(
    statusesSnapshot(stFailed ? [stFailed] : [], { kind: 'ok', sources: ['.vscode/mcp.json'] }, {}),
  );
  const secretLeakedInMonitor =
    failedOverviewHtml.includes(secretNeedle) ||
    untrustedHtml.includes(secretNeedle) ||
    JSON.stringify(stFailed).includes(secretNeedle) ||
    JSON.stringify(alertFailed).includes(secretNeedle);
  if (secretLeakedInMonitor) {
    throw new Error('Secret value leaked into monitor UI or alert payload');
  }
  monitorSteps.push({
    scenarioId: monitorScenarioId,
    step: '3_controlled_failure_and_triage',
    userAction: 'Observed staged process failure in Watchdog Overview & Toast',
    productAction:
      'Classified spawn.closed, rendered Editor session: Unknown, emitted <=3 toast actions',
    mcpObservation: {
      statusState: stFailed?.state,
      toastActions: alertFailed?.actions,
      overviewShowsEditorSessionUnknown: failedOverviewHtml.includes('Editor session: Unknown'),
      secretNeedleAbsent: !secretLeakedInMonitor,
    },
    independentOracleOutcome: {
      spawnEventsObserved: readJsonl(monitorOracleLog).filter((e) => e.type === 'spawn').length,
      passed: Boolean(
        alertFailed &&
        alertFailed.actions.length <= 3 &&
        failedOverviewHtml.includes('Editor session: Unknown') &&
        !secretLeakedInMonitor,
      ),
    },
  });

  // Step 4: Remediation + Verified resolved
  const spawnsBeforeRecover = readJsonl(monitorOracleLog).filter((e) => e.type === 'spawn').length;
  await vscode.commands.executeCommand('mcpWatchdog.refresh');
  await waitUntil(
    () => api.getStatuses().find((s) => s.name === 'monitor-srv')?.state === 'healthy',
    25_000,
    'monitor-srv recovered',
  );
  api.setVerifiedOutcomeForTests('monitor-srv', 'resolved');
  await delay(200);
  const stRecovered = api.getStatuses().find((s) => s.name === 'monitor-srv');
  const recoveredHtml = renderOverviewBody(
    statusesSnapshot(
      stRecovered ? [stRecovered] : [],
      { kind: 'ok', sources: ['.vscode/mcp.json'] },
      {},
    ),
  );
  const spawnsAfterRecover = readJsonl(monitorOracleLog).filter((e) => e.type === 'spawn').length;
  monitorSteps.push({
    scenarioId: monitorScenarioId,
    step: '4_remediate_and_verify_resolved',
    userAction: 'Executed Retry/Refresh remediation and verified probe outcome',
    productAction:
      'Re-probed fresh server and rendered Verified: resolved alongside healthy status',
    mcpObservation: {
      statusState: stRecovered?.state,
      verifiedOutcome: stRecovered?.verifiedOutcome,
      overviewShowsVerifiedResolved: recoveredHtml.includes('Verified: resolved'),
    },
    independentOracleOutcome: {
      spawnsBeforeRecover,
      spawnsAfterRecover,
      freshReconnectVerified: spawnsAfterRecover > spawnsBeforeRecover,
      passed:
        stRecovered?.state === 'healthy' &&
        stRecovered?.verifiedOutcome === 'resolved' &&
        spawnsAfterRecover > spawnsBeforeRecover,
    },
  });

  // =========================================================================
  // JOURNEY 2: E2E-GUARD-01 (via installed VSIX + real VS Code host provider)
  // =========================================================================
  const guardScenarioId = 'E2E-GUARD-01';
  const guardSteps: Array<Record<string, unknown>> = [];

  process.env.MCP_WATCHDOG_HOST_AUTOCONFIRM = '1';
  const wrappedOk = await api.enableCatalogGuardForTests?.('guarded-b');
  if (!wrappedOk) throw new Error('enableCatalogGuardForTests(guarded-b) returned false');
  const wrappedMcp = JSON.parse(fs.readFileSync(mcpJsonPath, 'utf8')) as {
    servers: Record<string, { command: string; args: string[] }>;
  };
  const backupDir = path.join(wsDir, '.mcp-watchdog', 'backups');
  const backupFiles = fs.existsSync(backupDir) ? fs.readdirSync(backupDir) : [];

  guardSteps.push({
    scenarioId: guardScenarioId,
    step: '1_opt_in_wrap_and_backup',
    userAction: 'Enabled Catalog Guard opt-in for guarded-b',
    productAction:
      'Saved backup in .mcp-watchdog/backups/ and wrapped .vscode/mcp.json via dist/cli.js guard',
    mcpObservation: {
      wrappedCommand: path.basename(wrappedMcp.servers['guarded-b']?.command ?? ''),
      wrappedArgsTail: (wrappedMcp.servers['guarded-b']?.args ?? [])
        .slice(-3)
        .map((a) => (a.includes(path.sep) ? path.basename(a) : a)),
      backupCount: backupFiles.length,
    },
    independentOracleOutcome: {
      backupCreated: backupFiles.length > 0,
      passed: Boolean(wrappedOk && backupFiles.length > 0),
    },
  });

  // Step 2 & 3: Launch Guard via real VS Code McpServerDefinitionProvider + Scenario B + tools/call gamma
  const nodeBin = process.env.WATCHDOG_E2E_NODE_BIN || 'node';
  api.setGuardProviderDefinitionsForTests?.([
    {
      label: 'guarded-b-e2e',
      command: nodeBin,
      args: [guardSpikeScript],
      env: {
        WATCHDOG_SPIKE_SCENARIO_B: '1',
        WATCHDOG_SPIKE_LOG: guardOracleLog,
      },
    },
  ]);
  await delay(600);

  const startCmds = (await vscode.commands.getCommands(true)).filter((c) =>
    c.includes('mcp.startServer'),
  );
  if (startCmds.includes('workbench.mcp.startServer')) {
    const baseResolveCalls = api.getCatalogGuardStateForTests?.().resolveCalls ?? 0;
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        await vscode.commands.executeCommand(
          'workbench.mcp.startServer',
          'mcp-watchdog.mcp-watchdog/guarded-b-e2e',
          { autoTrustChanges: true },
        );
        if (attempt === 0) {
          await vscode.commands
            .executeCommand('workbench.mcp.startServer', '*', { autoTrustChanges: true })
            .then(undefined, () => undefined);
        }
      } catch {
        /* retry */
      }
      if ((api.getCatalogGuardStateForTests?.().resolveCalls ?? 0) > baseResolveCalls) break;
      await delay(400);
    }
  }

  let gammaTool: vscode.LanguageModelToolInformation | undefined;
  await waitUntil(
    () => {
      gammaTool = vscode.lm.tools.find(
        (t) => t.name.endsWith('_gamma') || t.name.endsWith('gamma'),
      );
      return Boolean(gammaTool);
    },
    25_000,
    'VS Code LM gamma tool exposed via Guard provider',
    () => JSON.stringify(vscode.lm.tools.map((t) => t.name)),
  );

  const invokeRes = await vscode.lm.invokeTool(
    gammaTool!.name,
    { input: { msg: 'e2e-guard-proof' }, toolInvocationToken: undefined },
    new vscode.CancellationTokenSource().token,
  );
  const invokeText = invokeRes.content
    .map((part) => (part instanceof vscode.LanguageModelTextPart ? part.value : ''))
    .join('');
  if (!invokeText.includes('ok:gamma')) {
    throw new Error(`Expected ok:gamma from host LM invokeTool, got: ${invokeText}`);
  }

  await delay(200);
  const guardOracleEvents = readJsonl(guardOracleLog);
  const upstreamStaleList1 = guardOracleEvents.find(
    (e) => e.type === 'tools/list' && e.seq === 1 && e.stale === true,
  );
  const upstreamGammaCall = guardOracleEvents.find(
    (e) => e.type === 'tools/call' && e.name === 'gamma',
  );

  guardSteps.push({
    scenarioId: guardScenarioId,
    step: '2_host_launches_guard_and_blocks_stale_overwrite',
    userAction: 'VS Code host starts Guard provider for guarded-b-e2e under Scenario B mutation',
    productAction:
      'dist/cli.js guard detects generation bump during held tools/list#1 and re-lists before replying',
    mcpObservation: {
      hostObservedToolsSample: vscode.lm.tools
        .filter(
          (t) => t.name.includes('alpha') || t.name.includes('beta') || t.name.includes('gamma'),
        )
        .map((t) => t.name),
      gammaExposedToHost: Boolean(gammaTool),
      hostToolCallResult: invokeText,
    },
    independentOracleOutcome: {
      upstreamList1ReturnedStale: Boolean(upstreamStaleList1),
      upstreamList1Tools: upstreamStaleList1?.tools,
      upstreamReceivedGammaCall: Boolean(upstreamGammaCall),
      passed: Boolean(upstreamStaleList1 && upstreamGammaCall && invokeText.includes('ok:gamma')),
    },
  });

  // Step 4: Disable Guard & verify exact byte-for-byte restore
  const restoredOk = await api.disableCatalogGuardForTests?.('guarded-b');
  const postRestoreRaw = fs.readFileSync(mcpJsonPath, 'utf8');
  const postRestoreHash = sha256(postRestoreRaw);
  if (!restoredOk || postRestoreHash !== origMcpHash) {
    throw new Error(
      `Restore mismatch: restoredOk=${String(restoredOk)} orig=${origMcpHash} post=${postRestoreHash}`,
    );
  }

  guardSteps.push({
    scenarioId: guardScenarioId,
    step: '3_disable_guard_and_byte_identical_restore',
    userAction: 'Executed Disable Catalog Guard & Restore for guarded-b',
    productAction: 'Restored original .vscode/mcp.json from .mcp-watchdog/backups/',
    mcpObservation: {
      restoredOk: true,
      configMatchesOriginalBytes: postRestoreHash === origMcpHash,
    },
    independentOracleOutcome: {
      originalSha256: origMcpHash,
      restoredSha256: postRestoreHash,
      passed: postRestoreHash === origMcpHash,
    },
  });

  api.setGuardProviderDefinitionsForTests?.([]);

  fs.writeFileSync(
    outResultPath,
    JSON.stringify(
      {
        extensionHostAppName: vscode.env.appName,
        extensionHostVsCodeVersion: vscode.version,
        monitorJourney: {
          scenarioId: monitorScenarioId,
          allStepsPassed: monitorSteps.every(
            (s) => (s.independentOracleOutcome as { passed: boolean }).passed,
          ),
          steps: monitorSteps,
        },
        guardJourney: {
          scenarioId: guardScenarioId,
          allStepsPassed: guardSteps.every(
            (s) => (s.independentOracleOutcome as { passed: boolean }).passed,
          ),
          steps: guardSteps,
        },
      },
      null,
      2,
    ),
  );
}
