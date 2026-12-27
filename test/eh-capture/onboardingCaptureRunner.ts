/**
 * First-run capture runner, driven only by `scripts/capture-onboarding.mjs`
 * (never part of `npm run test:host`). One scenario per VS Code launch:
 *
 *   with-config  walkthrough, first open, review, first result
 *   no-config    empty folder
 *   restricted   folder opened in Restricted Mode (workspace trust on)
 *
 * Works against builds with and without the onboarding test hooks, so the same
 * runner captures the flow before and after a change.
 */
import * as vscode from 'vscode';
import type { McpWatchdogApi } from '../host/helpers';

const EXT_ID = 'mcp-watchdog.mcp-watchdog';

interface OnboardingHooks {
  getOnboardingForTests?: () => { stage: string; reviewFingerprint?: string };
}

function delay(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function ipc(route: string, payload: Record<string, unknown> = {}): Promise<void> {
  const res = await fetch(`${process.env.WATCHDOG_CAPTURE_IPC_URL}${route}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });
  if (!res.ok) throw new Error(`IPC ${route} failed: ${res.status} ${await res.text()}`);
}

function log(msg: string): void {
  console.error(`[onboardingCapture] ${msg}`);
}

async function tryCommand(id: string, ...args: unknown[]): Promise<void> {
  try {
    await vscode.commands.executeCommand(id, ...args);
  } catch (err) {
    log(`command ${id} failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

async function openWatchdog(): Promise<void> {
  await tryCommand('workbench.action.closeAuxiliaryBar');
  await tryCommand('workbench.view.extension.mcp-watchdog');
  await tryCommand('mcpWatchdog.overview.focus');
}

async function waitFor(fn: () => boolean, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fn()) return true;
    await delay(200);
  }
  return false;
}

async function withConfig(api: McpWatchdogApi & OnboardingHooks): Promise<void> {
  const settled = () => {
    const s = api.getStatuses();
    return s.length > 0 && s.every((x) => x.state === 'healthy' || x.state === 'failed');
  };

  await tryCommand('workbench.action.openWalkthrough', `${EXT_ID}#mcpWatchdog.getStarted`, false);
  await delay(2500);
  await ipc('/capture', { name: '00-walkthrough.png' });
  await tryCommand('workbench.action.closeAllEditors');

  await openWatchdog();
  await delay(3000);
  await ipc('/capture', { name: '01-first-open.png' });

  let approvedAt = 0;
  if (api.getOnboardingForTests) {
    const ob = api.getOnboardingForTests();
    log(`stage=${ob.stage}`);
    await ipc('/capture', { name: '02-review.png' });
    approvedAt = Date.now();
    api.dispatchOverviewMessageForTests({
      type: 'approveReview',
      fingerprint: ob.reviewFingerprint,
    });
  } else {
    const review = vscode.commands.executeCommand('mcpWatchdog.reviewTrust');
    await delay(1200);
    await ipc('/capture', { name: '02-review.png' });
    approvedAt = Date.now();
    await ipc('/key', { key: 'Enter' });
    await review;
  }

  const verdict = () => {
    const s = api.getStatuses();
    return s.length > 0 && s.every((x) => x.state !== 'connecting' && x.state !== 'disconnected');
  };
  await waitFor(verdict, 30_000);
  const firstVerdictMs = Date.now() - approvedAt;
  const ok = await waitFor(settled, 30_000);
  const firstResultMs = Date.now() - approvedAt;
  log(
    `every server has a verdict after ${firstVerdictMs} ms; settled=${ok} after ${firstResultMs} ms`,
  );
  await ipc('/metric', {
    firstVerdictMs,
    firstResultMs,
    settled: ok,
    statuses: api.getStatuses(),
  });
  await delay(800);
  await ipc('/capture', { name: '03-first-result.png' });
}

export async function run(): Promise<void> {
  const scenario = process.env.WATCHDOG_CAPTURE_SCENARIO ?? 'with-config';
  log(`scenario ${scenario}, workspace trusted=${vscode.workspace.isTrusted}`);
  const ext = vscode.extensions.getExtension(EXT_ID);
  let api: (McpWatchdogApi & OnboardingHooks) | undefined;
  try {
    api = (await ext?.activate()) as McpWatchdogApi & OnboardingHooks;
  } catch (err) {
    log(`activate failed: ${err instanceof Error ? err.message : String(err)}`);
  }
  await ipc('/metric', { scenario, activated: Boolean(api), trusted: vscode.workspace.isTrusted });

  if (scenario === 'with-config') {
    if (!api) throw new Error('extension did not activate');
    await withConfig(api);
  } else {
    await openWatchdog();
    await delay(3000);
    await ipc('/capture', { name: `04-${scenario}.png` });
  }
}
