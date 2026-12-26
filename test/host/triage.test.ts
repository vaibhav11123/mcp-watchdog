import * as assert from 'assert';
import { spawn, type ChildProcess } from 'child_process';
import * as fs from 'fs';
import * as http from 'http';
import * as path from 'path';
import * as vscode from 'vscode';
import {
  activateWatchdog,
  ECHO,
  extensionRoot,
  isDown,
  isHealthy,
  keepEchoDown,
  setupEchoOnlyHost,
  stopProcessTree,
  updateSettings,
  waitForEcho,
  waitForWatchdog,
  waitUntil,
  workspaceRoot,
} from './helpers';

function healthy(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const req = http.get(`http://127.0.0.1:${port}/health`, (res) => {
      res.resume();
      resolve(res.statusCode !== undefined && res.statusCode < 500);
    });
    req.on('error', () => resolve(false));
    req.setTimeout(500, () => {
      req.destroy();
      resolve(false);
    });
  });
}

async function getBridgeIncidents(port: number): Promise<Array<Record<string, unknown>>> {
  const body = await new Promise<string>((resolve, reject) => {
    http
      .get(`http://127.0.0.1:${port}/v1/bridge/incidents`, (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
      })
      .on('error', reject);
  });
  return JSON.parse(body) as Array<Record<string, unknown>>;
}

/**
 * One process (tsx as a loader, not the tsx CLI, which forks a second node), led
 * in its own process group so teardown can stop everything it starts.
 */
function startLocalCloud(port: number): ChildProcess {
  const repoRoot = extensionRoot();
  const serverTs = path.join(repoRoot, 'packages', 'cloud', 'src', 'server.ts');
  return spawn('node', ['--import', 'tsx', serverTs], {
    cwd: path.join(repoRoot, 'packages', 'cloud'),
    env: { ...process.env, PORT: String(port) },
    stdio: 'ignore',
    detached: process.platform !== 'win32',
  });
}

suite('MCP Watchdog triage (host)', () => {
  const clouds = new Set<ChildProcess>();

  suiteTeardown(async () => {
    await Promise.all([...clouds].map((cloud) => stopProcessTree(cloud)));
  });

  test('acceptFailure excludes failed echo from chip-facing statuses after kill', async function () {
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
      assert.ok(after?.accepted === true, `expected accepted; got ${JSON.stringify(after)}`);

      await vscode.commands.executeCommand('mcpWatchdog.clearAcceptance', ECHO);
      const cleared = api.getStatuses().find((s) => s.name === ECHO);
      assert.ok(!cleared?.accepted, `expected unaccepted; got ${JSON.stringify(cleared)}`);
    } finally {
      killer.stop();
    }
  });

  test('removeServerForTests deletes key from workspace .cursor/mcp.json', async function () {
    this.timeout(60_000);
    const mcpPath = path.join(workspaceRoot(), '.cursor', 'mcp.json');
    fs.mkdirSync(path.dirname(mcpPath), { recursive: true });
    const name = `triage-rm-${Date.now()}`;
    const payload = {
      mcpServers: {
        [name]: {
          command: 'node',
          args: ['-e', 'process.exit(1)'],
        },
      },
    };
    fs.writeFileSync(mcpPath, JSON.stringify(payload, null, 2) + '\n', 'utf8');

    const prev = process.env.MCP_WATCHDOG_HOST_AUTOCONFIRM;
    process.env.MCP_WATCHDOG_HOST_AUTOCONFIRM = '1';
    try {
      const api = await activateWatchdog();
      await updateSettings(api, { requireApproval: false });
      await vscode.commands.executeCommand('mcpWatchdog.refresh');
      await waitForWatchdog(api, `${name} in statuses`, () =>
        api.getStatuses().some((s) => s.name === name),
      );

      await api.removeServerForTests(name);

      const afterRaw = fs.readFileSync(mcpPath, 'utf8');
      const after = JSON.parse(afterRaw) as { mcpServers?: Record<string, unknown> };
      assert.ok(
        !after.mcpServers || !(name in after.mcpServers),
        `expected ${name} removed; got ${afterRaw}`,
      );
    } finally {
      if (prev === undefined) delete process.env.MCP_WATCHDOG_HOST_AUTOCONFIRM;
      else process.env.MCP_WATCHDOG_HOST_AUTOCONFIRM = prev;
      // Leave a clean empty cursor layer for later suites.
      fs.writeFileSync(mcpPath, '{\n  "mcpServers": {}\n}\n', 'utf8');
    }
  });

  test('cloudBridge posts fail then accepted to local Cloud', async function () {
    this.timeout(120_000);
    const port = 18787 + Math.floor(Math.random() * 1000);
    const cloud = startLocalCloud(port);
    clouds.add(cloud);
    const api = await activateWatchdog();
    try {
      const exited = new Promise<never>((_, reject) =>
        cloud.once('exit', (code, signal) =>
          reject(new Error(`local Cloud exited early (code ${code}, signal ${signal})`)),
        ),
      );
      await Promise.race([
        waitUntil(() => healthy(port), { timeoutMs: 30_000, what: `Cloud healthy on :${port}` }),
        exited,
      ]);

      await setupEchoOnlyHost(api, { requireApproval: false });
      await updateSettings(api, {
        'cloudBridge.enabled': true,
        'cloudBridge.url': `http://127.0.0.1:${port}`,
        notify: 'failures',
      });
      await vscode.commands.executeCommand('mcpWatchdog.refresh');
      await waitForEcho(api, 'healthy', isHealthy);

      const killer = keepEchoDown();
      try {
        await waitForEcho(api, 'failed or degraded', isDown, 40_000);

        await waitUntil(
          async () => (await getBridgeIncidents(port)).some((i) => i.serverName === ECHO),
          { timeoutMs: 15_000, what: 'bridge incident for echo failure' },
        );

        await api.acceptFailureForTests(ECHO);
        await waitUntil(
          async () =>
            (await getBridgeIncidents(port)).some(
              (i) => i.serverName === ECHO && i.accepted === true,
            ),
          { timeoutMs: 10_000, what: 'bridge incident with accepted: true' },
        );
      } finally {
        killer.stop();
      }
    } finally {
      await stopProcessTree(cloud);
      clouds.delete(cloud);
      await updateSettings(api, { 'cloudBridge.enabled': false, 'cloudBridge.url': '' });
    }
  });
});
