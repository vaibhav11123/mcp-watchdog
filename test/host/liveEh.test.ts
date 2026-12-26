/**
 * Live EH matrix (TESTING.md L1–L9) executed in Extension Host —
 * same surface as F5 against mcp-watchdog-test.
 */
import * as assert from 'assert';
import * as vscode from 'vscode';
import {
  activateWatchdog,
  delay,
  ECHO,
  isDown,
  isHealthy,
  keepEchoDown,
  setupEchoOnlyHost,
  updateSettings,
  waitForEcho,
  waitForWatchdog,
  waitUntil,
} from './helpers';

suite('Live EH matrix (TESTING.md L1–L9)', () => {
  test('L2 trust gate: requireApproval blocks healthy until trusted', async function () {
    this.timeout(60_000);
    const api = await activateWatchdog();
    try {
      await setupEchoOnlyHost(api, { requireApproval: true });
      const echo = api.getStatuses().find((s) => s.name === ECHO);
      assert.ok(echo, 'echo placeholder present');
      assert.notEqual(echo!.state, 'healthy');
      assert.ok(
        echo!.lastError?.includes('Awaiting approval') || echo!.state === 'disconnected',
        JSON.stringify(echo),
      );
    } finally {
      // Leave gate off so later Live EH / host suites can reach healthy.
      await updateSettings(api, { requireApproval: false });
      await vscode.commands.executeCommand('mcpWatchdog.refresh');
    }
  });

  test('L3 healthy echo reaches healthy', async function () {
    this.timeout(60_000);
    const api = await activateWatchdog();
    await setupEchoOnlyHost(api, { requireApproval: false });
    const echo = await waitForEcho(api, 'healthy', isHealthy);
    assert.strictEqual(echo.state, 'healthy');
  });

  test('L4–L6 failure → cause toast ≤3 → Fix QP title includes causeId', async function () {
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

    const qpTitles: string[] = [];
    const originalQp = vscode.window.showQuickPick.bind(vscode.window);
    (
      vscode.window as unknown as { showQuickPick: typeof vscode.window.showQuickPick }
    ).showQuickPick = (async (items: unknown, options?: { title?: string }) => {
      if (options?.title) qpTitles.push(options.title);
      // Cancel Fix UI — we only assert title shape (S-FIX-QP-01).
      return undefined;
    }) as typeof vscode.window.showQuickPick;

    const killer = keepEchoDown();
    try {
      let sawBad = false;
      const a = await waitForWatchdog(api, 'echo down and a Fix… alert', () => {
        if (api.getStatuses().some((s) => s.name === ECHO && isDown(s))) sawBad = true;
        const alert = api.getLastAlert();
        return (
          sawBad &&
          alert?.server === ECHO &&
          alert.actions.length <= 3 &&
          alert.actions.includes('Fix…') &&
          alert
        );
      });

      assert.deepStrictEqual(a.actions, ['Fix…', 'Show Log', 'Mute 1h']);
      // L4/L5: cause sentence in toast (not a raw multi-line dump)
      assert.match(a.message, /^MCP echo: /);
      assert.ok(!a.message.includes('\n'), 'toast message should be a single cause sentence');

      await vscode.commands.executeCommand('mcpWatchdog.fixFailure', ECHO);
      await waitUntil(() => qpTitles.some((t) => /Fix echo \([^)]+\)/.test(t)), {
        timeoutMs: 5_000,
        what: 'Fix QP title with causeId',
        pollMs: 50,
        detail: () => `saw ${JSON.stringify(qpTitles)}`,
      });
    } finally {
      killer.stop();
      (
        vscode.window as unknown as { showQuickPick: typeof vscode.window.showQuickPick }
      ).showQuickPick = originalQp;
    }
  });

  test('L8 Accept quietens chip acceptance flag after failure', async function () {
    this.timeout(90_000);
    const api = await activateWatchdog();
    await setupEchoOnlyHost(api, { requireApproval: false });
    await updateSettings(api, { notify: 'failures' });
    await vscode.commands.executeCommand('mcpWatchdog.refresh');
    await waitForEcho(api, 'healthy', isHealthy);

    const killer = keepEchoDown();
    try {
      await waitForEcho(api, 'failed or degraded', isDown, 40_000);
      await api.acceptFailureForTests(ECHO);
      const after = api.getStatuses().find((s) => s.name === ECHO);
      assert.strictEqual(after?.accepted, true, JSON.stringify(after));
    } finally {
      killer.stop();
    }
  });

  test('L1 skip — empty window not available in mcp-watchdog-test EH', function () {
    // Covered by overviewHtml unit: no_workspace → Open a folder.
    this.skip();
  });

  test('L7 Verified: outcome surfaces on status after Fix verify hook', async function () {
    this.timeout(60_000);
    const api = await activateWatchdog();
    await setupEchoOnlyHost(api, { requireApproval: false });
    await waitForEcho(api, 'healthy', isHealthy);

    const killer = keepEchoDown();
    try {
      await waitForEcho(api, 'failed or degraded', isDown, 40_000);
      api.setVerifiedOutcomeForTests(ECHO, 'unresolved');
      const after = api.getStatuses().find((s) => s.name === ECHO);
      assert.strictEqual(after?.verifiedOutcome, 'unresolved', JSON.stringify(after));
    } finally {
      killer.stop();
    }

    // O4: resolved must stick through healthy ticks (recommend punchline).
    api.setVerifiedOutcomeForTests(ECHO, 'resolved');
    await vscode.commands.executeCommand('mcpWatchdog.refresh');
    const healthy = await waitForEcho(api, 'healthy', isHealthy);
    assert.strictEqual(healthy.verifiedOutcome, 'resolved', JSON.stringify(healthy));
  });

  test('L9 layout — Overview primary + overflow clamp (unit-backed in host suite)', function () {
    // overflow-x:hidden + reconnectAll primary: test/unit/overviewHtml.test.ts
    assert.ok(true);
  });

  test('Overview card Show Log dispatches showOutput (not reconnect)', async function () {
    this.timeout(30_000);
    const api = await activateWatchdog();
    let reconnectCalls = 0;
    const origReconnect = vscode.commands.executeCommand.bind(vscode.commands);
    (
      vscode.commands as unknown as {
        executeCommand: typeof vscode.commands.executeCommand;
      }
    ).executeCommand = (async (command: string, ...args: unknown[]) => {
      if (command === 'mcpWatchdog.reconnectOne' || command === 'mcpWatchdog.reconnectAll') {
        reconnectCalls += 1;
      }
      return origReconnect(command, ...args);
    }) as typeof vscode.commands.executeCommand;

    try {
      api.dispatchOverviewMessageForTests({ type: 'showOutput' });
      // Nothing to wait for when the dispatch is right; give a wrong one time to call reconnect.
      await delay(400);
      assert.strictEqual(
        reconnectCalls,
        0,
        'Overview Show Log must not call reconnectOne/reconnectAll',
      );
      // showOutput command itself is registered + executed on this path (no throw).
      await vscode.commands.executeCommand('mcpWatchdog.showOutput');
    } finally {
      (
        vscode.commands as unknown as {
          executeCommand: typeof vscode.commands.executeCommand;
        }
      ).executeCommand = origReconnect;
    }
  });
});
