import * as assert from 'assert';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import {
  activateWatchdog,
  delay,
  ECHO,
  setupEchoOnlyHost,
  updateSettings,
  waitForEcho,
  waitForWatchdog,
  workspaceRoot,
  type McpWatchdogApi,
} from './helpers';

/** Echo fixture processes started by this extension host (Linux; elsewhere monitorCount alone). */
function echoChildren(): number | undefined {
  if (process.platform !== 'linux') return undefined;
  const script = path.join(workspaceRoot(), 'fixtures', 'echo-server.js');
  try {
    const out = execFileSync('ps', ['-o', 'args=', '--ppid', String(process.pid)], {
      encoding: 'utf8',
    });
    return out.split('\n').filter((l) => l.includes(script)).length;
  } catch {
    return 0;
  }
}

function stage(api: McpWatchdogApi): string {
  return api.getOnboardingForTests().stage;
}

function waitForStage(api: McpWatchdogApi, want: string): Promise<true> {
  return waitForWatchdog(api, `onboarding stage ${want}`, () => stage(api) === want || undefined);
}

suite('MCP Watchdog first run (host)', () => {
  let api: McpWatchdogApi;

  suiteSetup(async () => {
    api = await activateWatchdog();
  });

  suiteTeardown(async () => {
    await api.setWorkspaceTrustForTests(undefined);
    await updateSettings(api, { requireApproval: false });
    await vscode.commands.executeCommand('mcpWatchdog.refresh');
  });

  test('fresh profile: one review in Overview, nothing started, then decline and approve', async () => {
    await setupEchoOnlyHost(api, { requireApproval: true });
    await api.reloadOnboardingStateForTests({ clear: true });

    const fresh = api.getOnboardingForTests();
    assert.strictEqual(fresh.installKind, 'fresh');
    assert.strictEqual(fresh.approvedOnce, false);
    assert.strictEqual(fresh.stage, 'review');
    assert.strictEqual(fresh.monitorCount, 0);
    assert.ok(fresh.reviewFingerprint, 'review carries the fingerprint it approves');
    const body = fresh.overviewBody ?? '';
    for (const expected of [
      'checks that the MCP servers in your editor config respond',
      'MCP servers',
      'echo',
      'Starts <span class="target">node ',
      'If you allow',
      'What Watchdog cannot see',
      'Allow and run first check',
      'Nothing has started yet',
    ]) {
      assert.ok(body.includes(expected), `review should show "${expected}"; body=${body}`);
    }
    assert.ok(!/Healthy ·|class="dot ok"/.test(body), 'nothing reads as healthy before a check');
    assert.strictEqual(api.getLastAlert(), undefined, 'no alert on first open');

    // J04: decline, verify no connection is made, then approve.
    api.dispatchOverviewMessageForTests({ type: 'deferReview' });
    await waitForStage(api, 'deferred');
    await delay(3_000); // longer than the fixture's 2 s ping interval
    const declined = api.getOnboardingForTests();
    assert.strictEqual(declined.monitorCount, 0, 'declining starts no monitor');
    assert.strictEqual(echoChildren() ?? 0, 0, 'declining spawns no echo process');
    const echo = api.getStatuses().find((s) => s.name === ECHO);
    assert.strictEqual(echo?.state, 'disconnected');
    assert.strictEqual(echo?.lastError, 'Awaiting approval');
    assert.ok(declined.overviewBody?.includes('Nothing has been started'));

    api.dispatchOverviewMessageForTests({ type: 'resumeReview' });
    await waitForStage(api, 'review');

    // A review rendered for another config never approves the current one.
    api.dispatchOverviewMessageForTests({ type: 'approveReview', fingerprint: 'stale' });
    await delay(1_000);
    assert.strictEqual(stage(api), 'review');
    assert.strictEqual(api.getOnboardingForTests().monitorCount, 0);

    const approvedAt = Date.now();
    api.dispatchOverviewMessageForTests({
      type: 'approveReview',
      fingerprint: api.getOnboardingForTests().reviewFingerprint,
    });
    await waitForEcho(api, 'healthy after one approval', (s) => s.state === 'healthy');
    const firstResultMs = Date.now() - approvedAt;
    console.log(`[onboarding] approval to first healthy result: ${firstResultMs} ms`);

    const after = api.getOnboardingForTests();
    assert.strictEqual(after.stage, 'monitoring');
    assert.strictEqual(after.approvedOnce, true);
    assert.ok(after.overviewBody?.includes("does not read your editor's MCP session"));
  });

  test('existing install keeps its approval and is not onboarded again', async () => {
    await waitForEcho(api, 'healthy from the previous approval', (s) => s.state === 'healthy');
    await api.reloadOnboardingStateForTests();
    const ob = api.getOnboardingForTests();
    assert.strictEqual(ob.installKind, 'existing');
    assert.strictEqual(ob.approvedOnce, true);
    await waitForEcho(api, 'healthy without a new review', (s) => s.state === 'healthy');
    assert.strictEqual(stage(api), 'monitoring');
    assert.strictEqual(
      vscode.workspace.getConfiguration('mcpWatchdog').get('requireApproval'),
      true,
      'preferences untouched',
    );
  });

  test('untrusted workspace: restricted state, nothing read or started, resumes on trust', async () => {
    const fingerprint = api.getOnboardingForTests().reviewFingerprint;
    await api.revokeTrustForTests();
    await waitForStage(api, 'review');

    await api.setWorkspaceTrustForTests(false);
    await waitForStage(api, 'restricted');
    const restricted = api.getOnboardingForTests();
    assert.strictEqual(restricted.monitorCount, 0);
    assert.deepStrictEqual(api.getStatuses(), []);
    assert.ok(restricted.overviewBody?.includes('Restricted Mode'));
    assert.ok(!restricted.overviewBody?.includes('approveReview'));

    api.dispatchOverviewMessageForTests({
      type: 'approveReview',
      fingerprint: fingerprint ?? 'none',
    });
    await delay(1_000);
    assert.strictEqual(
      api.getOnboardingForTests().monitorCount,
      0,
      'no approval in Restricted Mode',
    );
    assert.strictEqual(echoChildren() ?? 0, 0);

    await api.setWorkspaceTrustForTests(undefined);
    await waitForStage(api, 'review');
  });

  test('no config: explains where Watchdog looked and how to add one', async () => {
    const root = workspaceRoot();
    const files = [path.join(root, '.vscode', 'mcp.json'), path.join(root, '.cursor', 'mcp.json')];
    const moved = files.filter((f) => fs.existsSync(f));
    for (const f of moved) fs.renameSync(f, `${f}.bak`);
    try {
      await vscode.commands.executeCommand('mcpWatchdog.refresh');
      await waitForStage(api, 'no_config');
      const ob = api.getOnboardingForTests();
      assert.strictEqual(ob.monitorCount, 0);
      const body = ob.overviewBody ?? '';
      const folder = path.basename(root);
      for (const expected of [
        'No MCP config found',
        'Where Watchdog looked',
        `${folder}/.cursor/mcp.json`,
        `${folder}/.vscode/mcp.json`,
        'Create MCP config',
      ]) {
        assert.ok(body.includes(expected), `no-config state should show "${expected}"`);
      }
      assert.strictEqual(ob.demoAvailable, true);
      assert.ok(body.includes('data-action="openDemo"'), 'no-config state offers the demo');
    } finally {
      for (const f of moved) fs.renameSync(`${f}.bak`, f);
      await vscode.commands.executeCommand('mcpWatchdog.refresh');
    }
    await waitForStage(api, 'review');
  });

  test('Try the demo runs the bundled CLI on synthetic servers and cleans up', async () => {
    const sandboxes = () =>
      new Set(fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith('mcp-watchdog-demo-')));
    const before = sandboxes();
    const monitorsBefore = api.getOnboardingForTests().monitorCount;
    const result = (await vscode.commands.executeCommand('mcpWatchdog.openDemo')) as
      | { exitCode: number | null; text: string; cancelled: boolean }
      | undefined;
    assert.ok(result, 'demo returned a result');
    assert.strictEqual(result.exitCode, 0, result.text);
    assert.strictEqual(result.cancelled, false);
    assert.match(result.text, /^Simulation on synthetic servers/);
    assert.ok(result.text.includes('auth.missing'), 'names the diagnosed cause');
    assert.ok(result.text.includes('Verified   resolved'), 'fix verified');
    assert.ok(result.text.includes('$ npx mcp-watchdog doctor'), 'next step for the terminal');
    assert.deepStrictEqual(
      [...sandboxes()].filter((n) => !before.has(n)),
      [],
      'demo sandbox removed',
    );
    assert.strictEqual(api.getOnboardingForTests().monitorCount, monitorsBefore);
  });
});
