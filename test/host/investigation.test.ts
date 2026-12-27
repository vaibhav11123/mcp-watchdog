import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import {
  ECHO,
  activateWatchdog,
  setupEchoOnlyHost,
  updateSettings,
  waitForWatchdog,
  workspaceRoot,
} from './helpers';

/** Launches the wrapped mcp.json entry the way an MCP host would: initialize, then one ping. */
async function launchLikeAHost(entry: { command: string; args: string[] }, root: string) {
  const expand = (s: string) => s.split('${workspaceFolder}').join(root);
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (typeof v === 'string') env[k] = v;
  const transport = new StdioClientTransport({
    command: expand(entry.command),
    args: entry.args.map(expand),
    cwd: root,
    env,
    stderr: 'pipe',
  });
  const client = new Client({ name: 'host-under-test', version: '1.0.0' });
  await client.connect(transport);
  await client.ping();
  const server = client.getServerVersion()?.name;
  await client.close();
  return server;
}

suite('Investigate Server (opt-in recorder) in a real host', () => {
  test('records a launch, restores mcp.json exactly and writes a checked report', async function () {
    this.timeout(60_000);
    const api = await activateWatchdog();
    await setupEchoOnlyHost(api, { requireApproval: false });
    const prevAuto = process.env.MCP_WATCHDOG_HOST_AUTOCONFIRM;
    process.env.MCP_WATCHDOG_HOST_AUTOCONFIRM = '1';
    const root = workspaceRoot();
    const mcpJsonPath = path.join(root, '.vscode', 'mcp.json');
    const originalRaw = fs.readFileSync(mcpJsonPath, 'utf8');
    const recordings = path.join(root, '.mcp-watchdog', 'recordings');

    try {
      assert.strictEqual(
        await api.startInvestigationForTests!(ECHO),
        false,
        'Investigations must stay off until mcpWatchdog.investigation.enabled is set',
      );
      assert.strictEqual(fs.readFileSync(mcpJsonPath, 'utf8'), originalRaw);

      await updateSettings(api, { 'investigation.enabled': true });
      assert.strictEqual(await api.startInvestigationForTests!(ECHO), true);
      const wrapped = JSON.parse(fs.readFileSync(mcpJsonPath, 'utf8')).servers[ECHO];
      assert.deepStrictEqual(wrapped.args.slice(1, 3), ['record', '--log-dir']);
      assert.ok(fs.existsSync(path.join(root, '.mcp-watchdog', 'backups')));

      await waitForWatchdog(api, 'echo healthy while recorded', () =>
        api.getStatuses().some((s) => s.name === ECHO && s.state === 'healthy'),
      );

      assert.strictEqual(await launchLikeAHost(wrapped, root), 'echo-fixture');

      const stopped = await api.stopInvestigationForTests!(ECHO);
      assert.strictEqual(fs.readFileSync(mcpJsonPath, 'utf8'), originalRaw);
      assert.strictEqual(stopped.stopped, true);
      assert.ok((stopped.launches ?? 0) >= 1, `launches=${stopped.launches}`);
      assert.ok(stopped.reportIndex, `no report: ${JSON.stringify(stopped)}`);
      const reportDir = path.dirname(stopped.reportIndex!);
      assert.ok(reportDir.startsWith(recordings + path.sep), reportDir);
      for (const f of ['index.html', 'manifest.json', 'trace.json', 'summary.json']) {
        assert.ok(fs.existsSync(path.join(reportDir, f)), `missing ${f}`);
      }
      const trace = fs.readFileSync(path.join(reportDir, 'trace.json'), 'utf8');
      assert.ok(trace.includes('"initialize"'), 'trace should include the recorded initialize');
    } finally {
      if (prevAuto === undefined) delete process.env.MCP_WATCHDOG_HOST_AUTOCONFIRM;
      else process.env.MCP_WATCHDOG_HOST_AUTOCONFIRM = prevAuto;
      await api.stopInvestigationForTests!(ECHO).catch(() => undefined);
      fs.writeFileSync(mcpJsonPath, originalRaw, 'utf8');
      fs.rmSync(recordings, { recursive: true, force: true });
      await updateSettings(api, { 'investigation.enabled': undefined });
      await vscode.commands.executeCommand('mcpWatchdog.refresh');
    }
  });
});
