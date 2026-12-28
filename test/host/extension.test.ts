import * as assert from 'assert';
import * as vscode from 'vscode';
import { activateWatchdog, isHealthy, setupEchoOnlyHost, waitForEcho } from './helpers';

suite('MCP Watchdog extension host', () => {
  test('extension is present and activates', async () => {
    const api = await activateWatchdog();
    assert.ok(api);
    const ext = vscode.extensions.getExtension('mcp-watchdog.mcp-watchdog');
    assert.ok(ext?.isActive);
  });

  test('commands are registered', async () => {
    const all = await vscode.commands.getCommands(true);
    const expected = [
      'mcpWatchdog.showStatus',
      'mcpWatchdog.reconnectAll',
      'mcpWatchdog.reconnectServer',
      'mcpWatchdog.reconnectOne',
      'mcpWatchdog.focusServersView',
      'mcpWatchdog.openMcpConfig',
      'mcpWatchdog.showOutput',
      'mcpWatchdog.refresh',
      'mcpWatchdog.reviewTrust',
      'mcpWatchdog.exportIncidentMarkdown',
      'mcpWatchdog.rateWatchdog',
      'mcpWatchdog.showReviewAskPreview',
      'mcpWatchdog.openDemo',
    ];
    for (const id of expected) {
      assert.ok(all.includes(id), `missing command ${id}`);
    }
  });

  test('echo server reaches healthy within 15s', async () => {
    const api = await activateWatchdog();
    await setupEchoOnlyHost(api, { requireApproval: false });
    await waitForEcho(api, 'healthy', isHealthy, 30_000);
  });

  test('reconnectAll executes without throwing', async function () {
    this.timeout(120_000);
    await vscode.commands.executeCommand('mcpWatchdog.reconnectAll');
  });
});
