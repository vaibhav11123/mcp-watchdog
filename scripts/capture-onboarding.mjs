#!/usr/bin/env node
/**
 * Captures the editor first-run flow in a real VS Code window with a fresh
 * profile, one launch per scenario (see test/eh-capture/onboardingCaptureRunner.ts).
 *
 *   node scripts/capture-onboarding.mjs --out <dir> [--scenario with-config|no-config|restricted]
 *
 * Needs a display (run under `xvfb-run -a` on a headless machine) and a built
 * dist/extension.js (`npm run build`). VS Code is launched directly, not through
 * @vscode/test-electron's runTests, so the restricted scenario keeps workspace
 * trust enabled. Screenshots and a metrics.json land in --out.
 */
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { downloadAndUnzipVSCode } from '@vscode/test-electron';

const repoRoot = process.cwd();
const argv = process.argv.slice(2);
const arg = (name, fallback) => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : fallback;
};
const outDir = path.resolve(arg('--out', path.join(os.tmpdir(), 'watchdog-onboarding-capture')));
const scenarios = arg('--scenario', '')
  ? [arg('--scenario')]
  : ['with-config', 'no-config', 'restricted'];
const version = process.env.VSCODE_VERSION || 'stable';
const width = 1280;
const height = 800;
fs.mkdirSync(outDir, { recursive: true });

const codeBin = await downloadAndUnzipVSCode({
  version,
  cachePath: path.join(repoRoot, '.vscode-test'),
});

const runnerOut = path.join(os.tmpdir(), `watchdog-onboarding-runner-${process.pid}.js`);
execFileSync(
  path.join(repoRoot, 'node_modules', '.bin', 'esbuild'),
  [
    path.join(repoRoot, 'test', 'eh-capture', 'onboardingCaptureRunner.ts'),
    '--bundle',
    `--outfile=${runnerOut}`,
    '--external:vscode',
    '--format=cjs',
    '--platform=node',
  ],
  { stdio: 'inherit' },
);

function writeWorkspace(dir, scenario) {
  fs.mkdirSync(dir, { recursive: true });
  if (scenario === 'no-config') return;
  fs.mkdirSync(path.join(dir, '.cursor'), { recursive: true });
  const echo = path.join(repoRoot, 'mcp-watchdog-test', 'fixtures', 'echo-server.js');
  fs.writeFileSync(
    path.join(dir, '.cursor', 'mcp.json'),
    `${JSON.stringify(
      {
        mcpServers: {
          notes: { command: 'node', args: [echo], env: { NOTES_TOKEN: 'sk-never-render-me' } },
          'docs-search': { command: 'docs-search-mcp', args: ['--stdio'] },
        },
      },
      null,
      2,
    )}\n`,
  );
}

class Cdp {
  constructor(url) {
    this.ws = new WebSocket(url);
    this.id = 1;
    this.pending = new Map();
    this.ready = new Promise((resolve, reject) => {
      this.ws.addEventListener('open', resolve);
      this.ws.addEventListener('error', reject);
    });
    this.ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(String(ev.data));
      const p = msg.id && this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      if (msg.error) p.reject(new Error(JSON.stringify(msg.error)));
      else p.resolve(msg.result);
    });
  }
  async call(method, params = {}) {
    await this.ready;
    const id = this.id++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  close() {
    this.ws.close();
  }
}

async function pageTarget(port) {
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/list`);
      const page = res.ok
        ? (await res.json()).find((t) => t.type === 'page' && t.webSocketDebuggerUrl)
        : undefined;
      if (page) return page;
    } catch {
      // window still starting
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error('no VS Code page target');
}

const KEYS = { Enter: 13, Escape: 27, Tab: 9 };

async function runScenario(scenario, index) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), `watchdog-onboarding-${scenario}-`));
  const ws = path.join(tmp, 'my-project');
  const userData = path.join(tmp, 'user-data');
  writeWorkspace(ws, scenario);
  fs.mkdirSync(path.join(tmp, 'home'), { recursive: true });
  fs.mkdirSync(path.join(userData, 'User'), { recursive: true });
  fs.writeFileSync(
    path.join(userData, 'User', 'settings.json'),
    JSON.stringify(
      {
        'workbench.colorTheme': 'Default Dark Modern',
        'workbench.startupEditor': 'none',
        'window.dialogStyle': 'custom',
        'window.restoreWindows': 'none',
        'telemetry.telemetryLevel': 'off',
        'extensions.ignoreRecommendations': true,
        'security.workspace.trust.startupPrompt': 'never',
        'security.workspace.trust.banner': 'always',
        'chat.commandCenter.enabled': false,
      },
      null,
      2,
    ),
  );

  const metrics = { scenario };
  let cdp;
  const cdpPort = 19400 + index;
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
    try {
      if (!cdp) {
        cdp = new Cdp((await pageTarget(cdpPort)).webSocketDebuggerUrl);
        await cdp.call('Emulation.setDeviceMetricsOverride', {
          width,
          height,
          deviceScaleFactor: 1,
          mobile: false,
        });
      }
      if (req.url === '/capture') {
        const shot = await cdp.call('Page.captureScreenshot', { format: 'png' });
        const file = path.join(outDir, `${scenario}-${body.name}`);
        fs.writeFileSync(file, Buffer.from(shot.data, 'base64'));
        console.log(`captured ${file}`);
      } else if (req.url === '/key') {
        const code = KEYS[body.key];
        for (const type of ['keyDown', 'keyUp']) {
          await cdp.call('Input.dispatchKeyEvent', {
            type,
            key: body.key,
            code: body.key,
            windowsVirtualKeyCode: code,
          });
        }
      } else if (req.url === '/metric') {
        Object.assign(metrics, body);
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
    } catch (err) {
      res.writeHead(500);
      res.end(String(err?.message ?? err));
    }
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const ipcUrl = `http://127.0.0.1:${server.address().port}`;

  const args = [
    '--no-sandbox',
    '--disable-gpu-sandbox',
    '--disable-updates',
    '--skip-welcome',
    '--skip-release-notes',
    '--no-cached-data',
    ...(scenario === 'restricted' ? [] : ['--disable-workspace-trust']),
    `--remote-debugging-port=${cdpPort}`,
    `--user-data-dir=${userData}`,
    `--extensions-dir=${path.join(tmp, 'extensions')}`,
    '--disable-extensions',
    `--extensionDevelopmentPath=${repoRoot}`,
    `--extensionTestsPath=${runnerOut}`,
    ws,
  ];
  const started = Date.now();
  const code = await new Promise((resolve) => {
    const child = spawn(codeBin, args, {
      env: {
        ...process.env,
        HOME: path.join(tmp, 'home'),
        MCP_WATCHDOG_WORKSPACE_ONLY: '1',
        WATCHDOG_CAPTURE_IPC_URL: ipcUrl,
        WATCHDOG_CAPTURE_SCENARIO: scenario,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout.on('data', () => {});
    child.stderr.on('data', (d) => {
      for (const line of String(d).split('\n')) {
        if (line.includes('[onboardingCapture]')) console.log(line.trim());
      }
    });
    child.on('close', (c) => resolve(c ?? 1));
  });
  metrics.exitCode = code;
  metrics.wallMs = Date.now() - started;
  cdp?.close();
  server.close();
  fs.rmSync(tmp, { recursive: true, force: true });
  return metrics;
}

const results = [];
for (const [i, scenario] of scenarios.entries()) {
  results.push(await runScenario(scenario, i));
}
fs.rmSync(runnerOut, { force: true });
fs.writeFileSync(path.join(outDir, 'metrics.json'), `${JSON.stringify(results, null, 2)}\n`);
console.log(JSON.stringify(results, null, 2));
process.exit(results.some((r) => r.exitCode !== 0) ? 1 : 0);
