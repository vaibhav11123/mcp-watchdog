import * as assert from 'assert';
import * as vscode from 'vscode';
import {
  activateWatchdog,
  ECHO,
  isDown,
  isHealthy,
  keepEchoDown,
  setupEchoOnlyHost,
  updateSettings,
  waitForEcho,
  waitForWatchdog,
  type McpWatchdogApi,
} from './helpers';

function matchingEchoAlert(api: McpWatchdogApi) {
  const alert = api.getLastAlert();
  if (
    alert &&
    alert.server === ECHO &&
    (alert.kind === 'error' || alert.kind === 'warning') &&
    alert.actions.includes('Mute 1h') &&
    alert.actions.includes('Fix…') &&
    alert.actions.includes('Show Log') &&
    alert.actions.length <= 3
  ) {
    return alert;
  }
  return undefined;
}

suite('MCP Watchdog alerts (host)', () => {
  test('kill echo server → toast ≤3 with Fix / Show Log / Mute', async function () {
    this.timeout(90_000);

    const api = await activateWatchdog();

    await setupEchoOnlyHost(api, { requireApproval: false });
    await updateSettings(api, {
      pingIntervalMs: 2000,
      degradedAlertDelayMs: 2500,
      notify: 'failures',
    });
    await vscode.commands.executeCommand('mcpWatchdog.refresh');
    await waitForEcho(api, 'healthy', isHealthy);

    // Keep killing so persistent reconnect cannot race back to healthy before
    // the degraded delay (or max-retries → failed) can emit an alert.
    const killer = keepEchoDown();
    try {
      let sawBad = false;
      const alert = await waitForWatchdog(
        api,
        'echo degraded/failed at least once and an echo alert',
        () => {
          if (api.getStatuses().some((s) => s.name === ECHO && isDown(s))) sawBad = true;
          return sawBad && matchingEchoAlert(api);
        },
        40_000,
      );
      assert.strictEqual(alert.server, ECHO);
      assert.deepStrictEqual(alert.actions, ['Fix…', 'Show Log', 'Mute 1h']);
      assert.match(alert.message, /echo/i);
    } finally {
      killer.stop();
    }
  });
});
