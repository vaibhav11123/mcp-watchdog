import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { activateWatchdog, delay, setupEchoOnlyHost } from './helpers';

suite('Workstream D4 Real-Host Catalog Guard Integration', () => {
  test('routes stdio MCP server via Watchdog Catalog Guard provider: stable tool call + Scenario B gamma + clean disable', async function () {
    this.timeout(45_000);
    const api = await activateWatchdog();
    await setupEchoOnlyHost(api, { requireApproval: false });

    assert.ok(api.getCatalogGuardStateForTests, 'Catalog Guard API missing');
    assert.ok(api.setGuardProviderDefinitionsForTests, 'Provider setter missing');

    const state = api.getCatalogGuardStateForTests!();
    assert.strictEqual(state.registered, true, 'Expected McpServerDefinitionProvider registered');

    const workspaceRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    assert.ok(workspaceRoot, 'Expected workspace folder');
    const repoRoot = path.resolve(workspaceRoot, '..');
    const fixtureScript = path.join(
      repoRoot,
      'mcp-watchdog-test',
      'fixtures',
      'guard-spike-server.js',
    );
    assert.ok(fs.existsSync(fixtureScript), `Missing fixture script: ${fixtureScript}`);

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-d4-host-'));
    const stableLog = path.join(tmpDir, 'stable.jsonl');
    const raceLog = path.join(tmpDir, 'scenario-b.jsonl');

    try {
      // 1. Stable operation through real dist/cli.js guard proxy
      api.setGuardProviderDefinitionsForTests!([
        {
          label: 'watchdog-d4-stable',
          command: 'node',
          args: [fixtureScript],
          env: {
            WATCHDOG_SPIKE_LOG: stableLog,
          },
        },
      ]);
      await delay(600);
      let startErr: string | undefined;
      for (let attempt = 0; attempt < 5; attempt += 1) {
        try {
          await vscode.commands.executeCommand(
            'workbench.mcp.startServer',
            'mcp-watchdog.mcp-watchdog/watchdog-d4-stable',
            { autoTrustChanges: true },
          );
          if (attempt === 0) {
            await vscode.commands
              .executeCommand('workbench.mcp.startServer', '*', { autoTrustChanges: true })
              .then(undefined, () => undefined);
          }
        } catch (err) {
          startErr = err instanceof Error ? err.message : String(err);
        }
        if (api.getCatalogGuardStateForTests!().resolveCalls > 0) break;
        await delay(400);
      }

      let spikeTool: vscode.LanguageModelToolInformation | undefined;
      for (let i = 0; i < 40; i += 1) {
        spikeTool = vscode.lm.tools.find((t) => t.name.endsWith('spike_ping'));
        if (spikeTool) break;
        await delay(250);
      }
      assert.ok(
        spikeTool,
        `Expected guarded spike_ping in vscode.lm.tools; state=${JSON.stringify(
          api.getCatalogGuardStateForTests!(),
        )}; startErr=${startErr ?? 'none'}; logExists=${fs.existsSync(stableLog)}; tools=[${vscode.lm.tools
          .map((t) => t.name)
          .join(', ')}]`,
      );

      const stableRes = await vscode.lm.invokeTool(
        spikeTool!.name,
        { input: { msg: 'hello' }, toolInvocationToken: undefined },
        new vscode.CancellationTokenSource().token,
      );
      const stableText = stableRes.content
        .map((part) => (part instanceof vscode.LanguageModelTextPart ? part.value : ''))
        .join('');
      assert.ok(stableText.includes('spike_pong'), `Expected spike_pong, got "${stableText}"`);

      // 2. Scenario B race through real dist/cli.js guard proxy: gamma becomes visible + callable
      const prevResolves = api.getCatalogGuardStateForTests!().resolveCalls;
      api.setGuardProviderDefinitionsForTests!([
        {
          label: 'watchdog-d4-scenariob',
          command: 'node',
          args: [fixtureScript],
          env: {
            WATCHDOG_SPIKE_LOG: raceLog,
            WATCHDOG_SPIKE_SCENARIO_B: '1',
          },
        },
      ]);
      await delay(600);
      for (let attempt = 0; attempt < 5; attempt += 1) {
        try {
          await vscode.commands.executeCommand(
            'workbench.mcp.startServer',
            'mcp-watchdog.mcp-watchdog/watchdog-d4-scenariob',
            { autoTrustChanges: true },
          );
          if (attempt === 0) {
            await vscode.commands
              .executeCommand('workbench.mcp.startServer', '*', { autoTrustChanges: true })
              .then(undefined, () => undefined);
          }
        } catch {
          /* ignore */
        }
        if (api.getCatalogGuardStateForTests!().resolveCalls > prevResolves) break;
        await delay(400);
      }

      let gammaTool: vscode.LanguageModelToolInformation | undefined;
      for (let i = 0; i < 40; i += 1) {
        gammaTool = vscode.lm.tools.find(
          (t) => t.name.endsWith('_gamma') || t.name.endsWith('gamma'),
        );
        if (gammaTool) break;
        await delay(250);
      }
      assert.ok(
        gammaTool,
        `Expected Scenario B gamma in vscode.lm.tools; state=${JSON.stringify(
          api.getCatalogGuardStateForTests!(),
        )}; mcpTools=[${vscode.lm.tools
          .map((t) => t.name)
          .filter((n) => n.startsWith('mcp_'))
          .join(', ')}]`,
      );

      const gammaRes = await vscode.lm.invokeTool(
        gammaTool!.name,
        { input: {}, toolInvocationToken: undefined },
        new vscode.CancellationTokenSource().token,
      );
      const gammaText = gammaRes.content
        .map((part) => (part instanceof vscode.LanguageModelTextPart ? part.value : ''))
        .join('');
      assert.ok(gammaText.includes('ok:gamma'), `Expected ok:gamma, got "${gammaText}"`);

      // 3. Disable provider route cleanly
      api.setGuardProviderDefinitionsForTests!([]);
      await delay(300);
      assert.strictEqual(api.getCatalogGuardStateForTests!().activeProviderDefinitions, 0);
    } finally {
      api.setGuardProviderDefinitionsForTests!([]);
      try {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    }
  });

  test('explicit opt-in enableCatalogGuard wraps config with backup and disableCatalogGuard restores exact original', async function () {
    this.timeout(45_000);
    const api = await activateWatchdog();
    await setupEchoOnlyHost(api, { requireApproval: false });
    const prevAuto = process.env.MCP_WATCHDOG_HOST_AUTOCONFIRM;
    process.env.MCP_WATCHDOG_HOST_AUTOCONFIRM = '1';

    const workspaceRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    assert.ok(workspaceRoot);
    const mcpJsonPath = path.join(workspaceRoot, '.vscode', 'mcp.json');
    const originalRaw = fs.readFileSync(mcpJsonPath, 'utf8');

    try {
      const enabled = await api.enableCatalogGuardForTests!('echo');
      assert.strictEqual(enabled, true, 'Expected enableCatalogGuardForTests("echo") to succeed');
      await delay(400);

      const wrappedRaw = fs.readFileSync(mcpJsonPath, 'utf8');
      assert.ok(
        wrappedRaw.includes('"guard"'),
        'Expected .vscode/mcp.json to contain guard wrapper',
      );

      const backupsDir = path.join(workspaceRoot, '.mcp-watchdog', 'backups');
      assert.ok(fs.existsSync(backupsDir), 'Expected .mcp-watchdog/backups directory');
      const backups = fs.readdirSync(backupsDir);
      assert.ok(backups.length >= 1, 'Expected at least one backup file');

      const echoStatus = api.getStatuses().find((s) => s.name === 'echo');
      assert.strictEqual(echoStatus?.guardMode, 'config_wrapped');

      const disabled = await api.disableCatalogGuardForTests!('echo');
      assert.strictEqual(disabled, true, 'Expected disableCatalogGuardForTests("echo") to succeed');
      await delay(400);

      const restoredRaw = fs.readFileSync(mcpJsonPath, 'utf8');
      assert.strictEqual(
        restoredRaw,
        originalRaw,
        'Expected exact original .vscode/mcp.json restored',
      );
    } finally {
      if (prevAuto === undefined) delete process.env.MCP_WATCHDOG_HOST_AUTOCONFIRM;
      else process.env.MCP_WATCHDOG_HOST_AUTOCONFIRM = prevAuto;
      fs.writeFileSync(mcpJsonPath, originalRaw, 'utf8');
      await vscode.commands.executeCommand('mcpWatchdog.refresh');
    }
  });
});
