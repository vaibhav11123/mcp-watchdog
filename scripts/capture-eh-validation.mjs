#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { runTests } from '@vscode/test-electron';

const repoRoot = process.cwd();
const outDir = path.join(repoRoot, 'docs', 'validation', 'ui-screenshots');
fs.mkdirSync(outDir, { recursive: true });

const codeBin = path.join(
  repoRoot,
  '.vscode-test',
  'vscode-darwin-arm64-1.149.0',
  'Visual Studio Code.app',
  'Contents',
  'MacOS',
  'Code',
);
if (!fs.existsSync(codeBin)) {
  throw new Error(`VS Code test binary not found at ${codeBin}. Run npm run test:host once first.`);
}

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'watchdog-eh-capture-'));
const tmpHome = path.join(tmpRoot, 'home');
const tmpUd = path.join(tmpRoot, 'user-data');
const tmpEd = path.join(tmpRoot, 'ext');
const tmpWs = path.join(tmpRoot, 'workspace');
const tmpRunnerOut = path.join(tmpRoot, 'captureRunner.js');

fs.mkdirSync(tmpHome, { recursive: true });
fs.mkdirSync(path.join(tmpUd, 'User'), { recursive: true });
fs.mkdirSync(tmpEd, { recursive: true });
fs.mkdirSync(path.join(tmpWs, '.vscode'), { recursive: true });

const captureEchoTag = `watchdog-capture-echo-${Date.now()}`;
const echoScript = path.join(repoRoot, 'mcp-watchdog-test', 'fixtures', 'echo-server.js');
const guardScript = path.join(repoRoot, 'mcp-watchdog-test', 'fixtures', 'guard-spike-server.js');
fs.writeFileSync(
  path.join(tmpWs, '.vscode', 'mcp.json'),
  JSON.stringify(
    {
      servers: {
        echo: {
          command: 'node',
          args: [echoScript, `--capture-tag=${captureEchoTag}`],
          env: {
            DEMO_API_TOKEN: 'sk-live-secret-never-render',
          },
        },
        'guarded-fixture': {
          command: 'node',
          args: [guardScript],
          env: {
            WATCHDOG_SPIKE_SCENARIO_B: '1',
          },
        },
      },
    },
    null,
    2,
  ),
);

fs.writeFileSync(
  path.join(tmpUd, 'User', 'settings.json'),
  JSON.stringify(
    {
      'workbench.colorTheme': 'Default Dark Modern',
      'window.dialogStyle': 'custom',
      'workbench.startupEditor': 'none',
      'extensions.ignoreRecommendations': true,
      'telemetry.telemetryLevel': 'off',
      'window.restoreWindows': 'none',
    },
    null,
    2,
  ),
);

// Build captureRunner.ts into tmpRunnerOut
execFileSync(
  path.join(repoRoot, 'node_modules', '.bin', 'esbuild'),
  [
    path.join(repoRoot, 'test', 'eh-capture', 'captureRunner.ts'),
    '--bundle',
    `--outfile=${tmpRunnerOut}`,
    '--external:vscode',
    '--format=cjs',
    '--platform=node',
  ],
  { stdio: 'inherit' },
);

const cdpPort = 19223;

class CdpClient {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.nextId = 1;
    this.pending = new Map();
    this.ready = new Promise((resolve, reject) => {
      this.ws.addEventListener('open', resolve);
      this.ws.addEventListener('error', reject);
    });
    this.ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(typeof ev.data === 'string' ? ev.data : String(ev.data));
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(JSON.stringify(msg.error)));
        else resolve(msg.result);
      }
    });
  }
  async call(method, params = {}) {
    await this.ready;
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  close() {
    this.ws.close();
  }
}

async function getPageTarget() {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${cdpPort}/json/list`);
      if (res.ok) {
        const list = await res.json();
        const page = list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
        if (page) return page;
      }
    } catch {
      /* waiting */
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error('Timed out waiting for VS Code CDP page target');
}

let cdp = null;
let killLoop = null;
const capturedShots = [];

function startKillEchoLoop() {
  stopKillEchoLoop();
  const killOnce = () => {
    try {
      execFileSync('pkill', ['-9', '-f', captureEchoTag], { stdio: 'ignore' });
    } catch {
      /* not running */
    }
  };
  killOnce();
  killLoop = setInterval(killOnce, 350);
}

function stopKillEchoLoop() {
  if (killLoop) {
    clearInterval(killLoop);
    killLoop = null;
  }
}

const server = http.createServer(async (req, res) => {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const body = chunks.length > 0 ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
  console.error(`[ipc] ${req.method} ${req.url} ${body.name ?? ''}`);
  try {
    if (!cdp) {
      const page = await getPageTarget();
      cdp = new CdpClient(page.webSocketDebuggerUrl);
      await cdp.call('Emulation.setDeviceMetricsOverride', {
        width: 1160,
        height: 780,
        deviceScaleFactor: 2,
        mobile: false,
      });
    }

    if (req.url === '/capture') {
      const shot = await cdp.call('Page.captureScreenshot', { format: 'png' });
      const outFile = path.join(outDir, body.name);
      fs.writeFileSync(outFile, Buffer.from(shot.data, 'base64'));
      capturedShots.push({
        file: path.relative(repoRoot, outFile),
        ...body.meta,
        bytes: fs.statSync(outFile).size,
      });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    if (req.url === '/resize-window') {
      await cdp.call('Emulation.setDeviceMetricsOverride', {
        width: Number(body.width) || 1160,
        height: Number(body.height) || 780,
        deviceScaleFactor: 2,
        mobile: false,
      });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    if (req.url === '/focus-overview-button') {
      await cdp.call('Input.dispatchKeyEvent', {
        type: 'keyDown',
        key: 'Tab',
        code: 'Tab',
        windowsVirtualKeyCode: 9,
      });
      await cdp.call('Input.dispatchKeyEvent', {
        type: 'keyUp',
        key: 'Tab',
        code: 'Tab',
        windowsVirtualKeyCode: 9,
      });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    if (req.url === '/press-escape') {
      await cdp.call('Input.dispatchKeyEvent', {
        type: 'keyDown',
        key: 'Escape',
        code: 'Escape',
        windowsVirtualKeyCode: 27,
      });
      await cdp.call('Input.dispatchKeyEvent', {
        type: 'keyUp',
        key: 'Escape',
        code: 'Escape',
        windowsVirtualKeyCode: 27,
      });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    if (req.url === '/kill-echo-loop') {
      if (body.active) startKillEchoLoop();
      else stopKillEchoLoop();
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    res.writeHead(404);
    res.end('unknown route');
  } catch (err) {
    res.writeHead(500, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }));
  }
});

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;
const ipcUrl = `http://127.0.0.1:${port}`;

const tmpTrace = path.join(tmpRoot, 'capture-trace.log');
let exitCode = 1;
try {
  exitCode = await runTests({
    vscodeExecutablePath: codeBin,
    extensionDevelopmentPath: repoRoot,
    extensionTestsPath: tmpRunnerOut,
    launchArgs: [
      `--remote-debugging-port=${cdpPort}`,
      `--user-data-dir=${tmpUd}`,
      `--extensions-dir=${tmpEd}`,
      '--disable-extensions',
      tmpWs,
    ],
    extensionTestsEnv: {
      PATH: `${path.dirname(process.execPath)}:${process.env.PATH ?? ''}`,
      MCP_WATCHDOG_NODE_BIN: process.execPath,
      MCP_WATCHDOG_WORKSPACE_ONLY: '1',
      WATCHDOG_CAPTURE_IPC_URL: ipcUrl,
      WATCHDOG_CAPTURE_WORKSPACE: tmpWs,
      WATCHDOG_CAPTURE_TRACE: tmpTrace,
    },
  });
} finally {
  if (fs.existsSync(tmpTrace)) {
    console.error('--- CAPTURE TRACE ---\n' + fs.readFileSync(tmpTrace, 'utf8'));
  }
  stopKillEchoLoop();
  if (cdp) cdp.close();
  server.close();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}

if (exitCode !== 0) {
  process.exit(exitCode);
}

const manifestPath = path.join(outDir, 'capture-manifest.json');
fs.writeFileSync(
  manifestPath,
  JSON.stringify(
    {
      generatedAtIso: new Date().toISOString(),
      host: 'vscode-1.149.0-extension-host',
      screenshots: capturedShots,
    },
    null,
    2,
  ),
);
console.log(JSON.stringify({ ok: true, count: capturedShots.length, shots: capturedShots }, null, 2));
