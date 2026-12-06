#!/usr/bin/env node
/**
 * V3 Clean-Profile VSIX Smoke (VS Code + Cursor) & Correlated E2E Monitor/Guard Proofs.
 *
 * Outputs:
 *   - reports/validation/vsix-clean-profile-smoke.json
 *   - reports/validation/e2e-monitor-journey.json
 *   - reports/validation/e2e-guard-journey.json
 */
import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { runTests } from '@vscode/test-electron';

const repoRoot = process.cwd();
const outDir = path.join(repoRoot, 'reports', 'validation');
fs.mkdirSync(outDir, { recursive: true });

const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
const extId = `${pkg.publisher}.${pkg.name}`;
const expectedVersion = pkg.version;

const vscodeCliBin = path.join(
  repoRoot,
  '.vscode-test',
  'vscode-darwin-arm64-1.149.0',
  'Visual Studio Code.app',
  'Contents',
  'Resources',
  'app',
  'bin',
  'code',
);
const vscodeElectronBin = path.join(
  repoRoot,
  '.vscode-test',
  'vscode-darwin-arm64-1.149.0',
  'Visual Studio Code.app',
  'Contents',
  'MacOS',
  'Code',
);
const cursorCliBin = '/Applications/Cursor.app/Contents/Resources/app/bin/cursor';

if (!fs.existsSync(vscodeCliBin) || !fs.existsSync(vscodeElectronBin)) {
  throw new Error(`VS Code test install missing under ${vscodeElectronBin}. Run npm run test:host first.`);
}
if (!fs.existsSync(cursorCliBin)) {
  throw new Error(`Cursor CLI missing at ${cursorCliBin}.`);
}

function sha256(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

function readJsonl(filePath) {
  if (!fs.existsSync(filePath)) return [];
  const raw = fs.readFileSync(filePath, 'utf8').trim();
  if (!raw) return [];
  return raw.split(/\r?\n/).map((l) => JSON.parse(l));
}

async function runCliGuardScenarioB(cliJsPath, guardSpikeScript, oracleLogPath) {
  return await new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [cliJsPath, 'guard', '--', process.execPath, guardSpikeScript],
      {
        cwd: os.tmpdir(),
        env: {
          ...process.env,
          WATCHDOG_SPIKE_SCENARIO_B: '1',
          WATCHDOG_SPIKE_LOG: oracleLogPath,
        },
        stdio: ['pipe', 'pipe', 'pipe'],
      },
    );
    let stdoutBuf = '';
    let stderrBuf = '';
    const responses = new Map();
    const notifications = [];

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdoutBuf += chunk;
      let idx;
      while ((idx = stdoutBuf.indexOf('\n')) >= 0) {
        const line = stdoutBuf.slice(0, idx).trim();
        stdoutBuf = stdoutBuf.slice(idx + 1);
        if (!line) continue;
        try {
          const msg = JSON.parse(line);
          if (msg.id !== undefined) {
            responses.set(msg.id, msg);
          } else {
            notifications.push(msg);
          }
        } catch {
          /* ignore non-JSON */
        }
      }
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (d) => {
      stderrBuf += d;
    });
    child.on('error', reject);

    const send = (obj) => {
      child.stdin.write(`${JSON.stringify(obj)}\n`);
    };
    const waitResp = (id, timeoutMs = 15_000) =>
      new Promise((res, rej) => {
        const deadline = Date.now() + timeoutMs;
        const timer = setInterval(() => {
          if (responses.has(id)) {
            clearInterval(timer);
            res(responses.get(id));
          } else if (Date.now() > deadline) {
            clearInterval(timer);
            rej(new Error(`Timed out waiting for RPC id=${id}; stderr=${stderrBuf}`));
          }
        }, 25);
      });

    (async () => {
      send({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-11-25',
          capabilities: {},
          clientInfo: { name: 'watchdog-v3-smoke', version: '1.0.0' },
        },
      });
      await waitResp(1);
      send({ jsonrpc: '2.0', method: 'notifications/initialized' });
      const listResp = await (() => {
        send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
        return waitResp(2);
      })();
      const callResp = await (() => {
        send({
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: { name: 'gamma', arguments: { msg: 'v3-cursor-smoke' } },
        });
        return waitResp(3);
      })();
      child.stdin.end();
      await new Promise((r) => child.once('exit', r));
      resolve({
        toolNames: (listResp.result?.tools ?? []).map((t) => t.name),
        gammaCallText: (callResp.result?.content ?? []).map((c) => c.text).join(''),
        notificationsSeen: notifications.map((n) => n.method),
      });
    })().catch((err) => {
      try {
        child.kill('SIGTERM');
      } catch {
        /* ignore */
      }
      reject(err);
    });
  });
}

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'watchdog-v3-e2e-'));
const vsixPath = path.join(tmpRoot, `${pkg.name}-${expectedVersion}.vsix`);
const tmpHome = path.join(tmpRoot, 'home');
const vsUd = path.join(tmpRoot, 'vs-ud');
const vsEd = path.join(tmpRoot, 'vs-ed');
const emptyEd = path.join(tmpRoot, 'empty-ed');
const unpackedVsixCopy = path.join(tmpRoot, 'unpacked-vsix');
const curUd = path.join(tmpRoot, 'cur-ud');
const curEd = path.join(tmpRoot, 'cur-ed');
const wsDir = path.join(tmpRoot, 'workspace');
const runnerJs = path.join(tmpRoot, 'e2eRunner.js');
const e2eResultPath = path.join(tmpRoot, 'e2e-result.json');
const e2eTracePath = path.join(tmpRoot, 'e2e-trace.log');
const monitorOracleLog = path.join(tmpRoot, 'monitor-oracle.jsonl');
const guardOracleLog = path.join(tmpRoot, 'guard-oracle.jsonl');
const cursorGuardOracleLog = path.join(tmpRoot, 'cursor-guard-oracle.jsonl');
const monitorFixtureJs = path.join(tmpRoot, 'monitor-fixture.js');
const guardSpikeScript = path.join(repoRoot, 'mcp-watchdog-test', 'fixtures', 'guard-spike-server.js');
const secretNeedle = 'sk-e2e-never-leak-token-987654';

fs.mkdirSync(tmpHome, { recursive: true });
fs.mkdirSync(path.join(vsUd, 'User'), { recursive: true });
fs.mkdirSync(vsEd, { recursive: true });
fs.mkdirSync(emptyEd, { recursive: true });
fs.mkdirSync(curUd, { recursive: true });
fs.mkdirSync(curEd, { recursive: true });
fs.mkdirSync(path.join(wsDir, '.vscode'), { recursive: true });
fs.mkdirSync(path.join(wsDir, '.cursor'), { recursive: true });

let killMonitorLoop = false;
const ipcServer = http.createServer((req, res) => {
  if (req.url === '/kill-status') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ kill: killMonitorLoop }));
    return;
  }
  if (req.url === '/kill-monitor-loop' && req.method === 'POST') {
    let body = '';
    req.on('data', (d) => {
      body += d;
    });
    req.on('end', () => {
      const parsed = JSON.parse(body || '{}');
      killMonitorLoop = Boolean(parsed.active);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, kill: killMonitorLoop }));
    });
    return;
  }
  res.writeHead(404);
  res.end('not found');
});
await new Promise((resolve) => ipcServer.listen(0, '127.0.0.1', resolve));
const ipcPort = ipcServer.address().port;
const ipcUrl = `http://127.0.0.1:${ipcPort}`;

try {
  // 1. Verify vsce manifest contains runtime artifacts only & package VSIX to tmpdir
  const vsceFilesRaw = execFileSync('npx', ['@vscode/vsce', 'ls'], {
    cwd: repoRoot,
    encoding: 'utf8',
    timeout: 30_000,
  });
  const vsceFiles = vsceFilesRaw
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const forbiddenPrefixes = [
    'packages/',
    'reports/',
    'reproductions/',
    'docs/',
    'test/',
    'node_modules/',
    'scripts/',
    'mcp-watchdog-test/',
  ];
  const forbiddenMatches = vsceFiles.filter(
    (f) =>
      forbiddenPrefixes.some((p) => f.startsWith(p)) ||
      f.endsWith('.local.md') ||
      f.endsWith('.vsix'),
  );
  if (forbiddenMatches.length > 0) {
    throw new Error(`Forbidden files in vsce ls: ${forbiddenMatches.join(', ')}`);
  }
  for (const required of ['dist/extension.js', 'dist/cli.js', 'bin/mcp-watchdog.mjs', 'package.json']) {
    if (!vsceFiles.includes(required)) {
      throw new Error(`Missing required file in vsce ls: ${required}`);
    }
  }

  execFileSync('npx', ['@vscode/vsce', 'package', '--no-dependencies', '-o', vsixPath], {
    cwd: repoRoot,
    encoding: 'utf8',
    timeout: 30_000,
  });
  const vsixSizeBytes = fs.statSync(vsixPath).size;

  // 2. Cursor clean-profile VSIX install / unpacked CLI Guard B check / uninstall
  execFileSync(
    cursorCliBin,
    [`--user-data-dir=${curUd}`, `--extensions-dir=${curEd}`, '--install-extension', vsixPath],
    { encoding: 'utf8', timeout: 45_000 },
  );
  const cursorVersionOutput = execFileSync(cursorCliBin, ['--version'], {
    encoding: 'utf8',
    timeout: 15_000,
  }).trim();
  const cursorInstalledList = execFileSync(
    cursorCliBin,
    [`--user-data-dir=${curUd}`, `--extensions-dir=${curEd}`, '--list-extensions', '--show-versions'],
    { encoding: 'utf8', timeout: 20_000 },
  )
    .trim()
    .split(/\r?\n/)
    .filter(Boolean);
  if (!cursorInstalledList.includes(`${extId}@${expectedVersion}`)) {
    throw new Error(`Cursor clean profile missing ${extId}@${expectedVersion}: ${cursorInstalledList}`);
  }
  const cursorUnpackedFolder = fs
    .readdirSync(curEd)
    .find((d) => d.startsWith(extId));
  if (!cursorUnpackedFolder) {
    throw new Error(`Unpacked extension directory not found in ${curEd}`);
  }
  const cursorUnpackedPath = path.join(curEd, cursorUnpackedFolder);
  const cursorCliResult = await runCliGuardScenarioB(
    path.join(cursorUnpackedPath, 'dist', 'cli.js'),
    guardSpikeScript,
    cursorGuardOracleLog,
  );
  if (!cursorCliResult.toolNames.includes('gamma') || !cursorCliResult.gammaCallText.includes('ok:gamma')) {
    throw new Error(`Cursor unpacked dist/cli.js guard failed: ${JSON.stringify(cursorCliResult)}`);
  }

  // Test .cursor/mcp.json wrap & exact byte-for-byte restore via dist/guardConfigEdit helper
  const cursorMcpPath = path.join(wsDir, '.cursor', 'mcp.json');
  const cursorOrigMcp = JSON.stringify(
    {
      mcpServers: {
        'cursor-spike': {
          command: 'node',
          args: [guardSpikeScript],
        },
      },
    },
    null,
    2,
  );
  fs.writeFileSync(cursorMcpPath, cursorOrigMcp, 'utf8');
  const cursorOrigHash = sha256(cursorOrigMcp);

  const esbuild = (await import('esbuild')).default;
  const guardEditTmpJs = path.join(tmpRoot, 'guardConfigEdit.mjs');
  await esbuild.build({
    entryPoints: [path.join(repoRoot, 'src', 'guardConfigEdit.ts')],
    outfile: guardEditTmpJs,
    bundle: true,
    platform: 'node',
    format: 'esm',
    logLevel: 'silent',
  });
  const guardEdit = await import(pathToFileURL(guardEditTmpJs).href);
  const wrapRes = guardEdit.applyGuardWrapToConfigFile({
    configPath: cursorMcpPath,
    serverName: 'cursor-spike',
    workspaceRoot: wsDir,
    nodeExecutable: process.execPath,
    cliEntryPath: path.join(cursorUnpackedPath, 'dist', 'cli.js'),
  });
  if (!wrapRes.ok) {
    throw new Error(`Cursor wrap failed: ${wrapRes.detail}`);
  }
  const cursorWrappedJson = JSON.parse(fs.readFileSync(cursorMcpPath, 'utf8'));
  const cursorUnwrapRes = guardEdit.unwrapGuardInConfigFile({
    workspaceRoot: wsDir,
    configPath: cursorMcpPath,
    serverName: 'cursor-spike',
    backupPath: wrapRes.backupPath,
  });
  const cursorPostRestoreHash = sha256(fs.readFileSync(cursorMcpPath, 'utf8'));
  if (!cursorUnwrapRes.ok || cursorPostRestoreHash !== cursorOrigHash) {
    throw new Error(`Cursor .cursor/mcp.json guard wrap/restore failed: ${JSON.stringify(cursorUnwrapRes)}`);
  }

  execFileSync(
    cursorCliBin,
    [`--user-data-dir=${curUd}`, `--extensions-dir=${curEd}`, '--uninstall-extension', extId],
    { encoding: 'utf8', timeout: 30_000 },
  );
  const cursorPostUninstall = execFileSync(
    cursorCliBin,
    [`--user-data-dir=${curUd}`, `--extensions-dir=${curEd}`, '--list-extensions'],
    { encoding: 'utf8', timeout: 20_000 },
  ).trim();
  if (cursorPostUninstall.length > 0) {
    throw new Error(`Cursor clean profile uninstall left extensions: ${cursorPostUninstall}`);
  }

  // 3. Build deterministic monitor fixture + workspace configs for VS Code VSIX E2E
  fs.writeFileSync(
    monitorFixtureJs,
    `#!/usr/bin/env node
const fs = require('fs');
const { createRequire } = require('module');
const req = createRequire(${JSON.stringify(path.join(repoRoot, 'package.json'))});
const { Server } = req('@modelcontextprotocol/sdk/server/index.js');
const { StdioServerTransport } = req('@modelcontextprotocol/sdk/server/stdio.js');
const { ListToolsRequestSchema, CallToolRequestSchema } = req('@modelcontextprotocol/sdk/types.js');

const logFile = process.env.WATCHDOG_E2E_MONITOR_ORACLE;
const ipcUrl = process.env.WATCHDOG_E2E_IPC_URL;
function log(type, extra) {
  fs.appendFileSync(logFile, JSON.stringify({ at: Date.now(), pid: process.pid, type, ...(extra || {}) }) + '\\n', 'utf8');
}
async function checkKill() {
  try {
    const r = await fetch(ipcUrl + '/kill-status');
    const j = await r.json();
    if (j.kill) {
      log('forced_exit');
      process.exit(1);
    }
  } catch {}
}
async function main() {
  log('spawn');
  await checkKill();
  const server = new Server({ name: 'e2e-monitor-fixture', version: '0.1.0' }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [{ name: 'echo', description: 'Echo', inputSchema: { type: 'object', properties: { msg: { type: 'string' } } } }],
  }));
  server.setRequestHandler(CallToolRequestSchema, async (req) => ({
    content: [{ type: 'text', text: String(req.params.arguments?.msg || 'ok') }],
  }));
  await server.connect(new StdioServerTransport());
  log('connected');
  setInterval(() => { void checkKill(); }, 250);
}
main().catch((err) => { log('error', { message: String(err) }); process.exit(1); });
`,
  );

  fs.writeFileSync(
    path.join(wsDir, '.vscode', 'mcp.json'),
    JSON.stringify(
      {
        servers: {
          'monitor-srv': {
            command: process.execPath,
            args: [monitorFixtureJs],
            env: {
              WATCHDOG_E2E_MONITOR_ORACLE: monitorOracleLog,
              WATCHDOG_E2E_IPC_URL: ipcUrl,
              DUMMY_SECRET_TOKEN: secretNeedle,
            },
          },
          'guarded-b': {
            command: process.execPath,
            args: [guardSpikeScript],
            env: {
              WATCHDOG_SPIKE_SCENARIO_B: '1',
              WATCHDOG_SPIKE_LOG: guardOracleLog,
            },
          },
        },
      },
      null,
      2,
    ),
  );

  // Compile test/eh-capture/e2eRunner.ts
  await esbuild.build({
    entryPoints: [path.join(repoRoot, 'test', 'eh-capture', 'e2eRunner.ts')],
    outfile: runnerJs,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    external: ['vscode'],
    logLevel: 'silent',
  });

  // 4. VS Code 1.149.0 clean-profile VSIX install -> run unpacked VSIX EH -> uninstall
  execFileSync(
    vscodeCliBin,
    [`--user-data-dir=${vsUd}`, `--extensions-dir=${vsEd}`, '--install-extension', vsixPath],
    { encoding: 'utf8', timeout: 45_000 },
  );
  const vsInstalledList = execFileSync(
    vscodeCliBin,
    [`--user-data-dir=${vsUd}`, `--extensions-dir=${vsEd}`, '--list-extensions', '--show-versions'],
    { encoding: 'utf8', timeout: 20_000 },
  )
    .trim()
    .split(/\r?\n/)
    .filter(Boolean);
  if (!vsInstalledList.includes(`${extId}@${expectedVersion}`)) {
    throw new Error(`VS Code clean profile missing ${extId}@${expectedVersion}: ${vsInstalledList}`);
  }
  const vsUnpackedFolder = fs.readdirSync(vsEd).find((d) => d.startsWith(extId));
  if (!vsUnpackedFolder) {
    throw new Error(`Unpacked extension directory not found in ${vsEd}`);
  }
  const vsUnpackedPath = path.join(vsEd, vsUnpackedFolder);
  fs.cpSync(vsUnpackedPath, unpackedVsixCopy, { recursive: true });

  fs.writeFileSync(
    path.join(vsUd, 'User', 'settings.json'),
    JSON.stringify(
      {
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

  try {
    await runTests({
      vscodeExecutablePath: vscodeElectronBin,
      extensionDevelopmentPath: unpackedVsixCopy,
      extensionTestsPath: runnerJs,
      launchArgs: [
        `--user-data-dir=${vsUd}`,
        `--extensions-dir=${emptyEd}`,
        '--disable-extensions',
        wsDir,
      ],
      extensionTestsEnv: {
        PATH: `${path.dirname(process.execPath)}:${process.env.PATH ?? ''}`,
        MCP_WATCHDOG_NODE_BIN: process.execPath,
        MCP_WATCHDOG_WORKSPACE_ONLY: '1',
        WATCHDOG_E2E_NODE_BIN: process.execPath,
        WATCHDOG_E2E_WORKSPACE: wsDir,
        WATCHDOG_E2E_MONITOR_ORACLE: monitorOracleLog,
        WATCHDOG_E2E_GUARD_ORACLE: guardOracleLog,
        WATCHDOG_E2E_GUARD_SCRIPT: guardSpikeScript,
        WATCHDOG_E2E_IPC_URL: ipcUrl,
        WATCHDOG_E2E_OUT: e2eResultPath,
        WATCHDOG_E2E_TRACE: e2eTracePath,
      },
    });
  } finally {
    if (fs.existsSync(e2eTracePath)) {
      console.error('--- E2E TRACE ---\n' + fs.readFileSync(e2eTracePath, 'utf8'));
    }
  }

  execFileSync(
    vscodeCliBin,
    [`--user-data-dir=${vsUd}`, `--extensions-dir=${vsEd}`, '--uninstall-extension', extId],
    { encoding: 'utf8', timeout: 30_000 },
  );
  const vsPostUninstall = execFileSync(
    vscodeCliBin,
    [`--user-data-dir=${vsUd}`, `--extensions-dir=${vsEd}`, '--list-extensions'],
    { encoding: 'utf8', timeout: 20_000 },
  ).trim();
  if (vsPostUninstall.length > 0) {
    throw new Error(`VS Code clean profile uninstall left extensions: ${vsPostUninstall}`);
  }

  const e2eResult = JSON.parse(fs.readFileSync(e2eResultPath, 'utf8'));
  const cursorOracleEvents = readJsonl(cursorGuardOracleLog);
  const generatedAt = new Date().toISOString();

  const vsixReport = {
    generatedAt,
    extensionId: extId,
    version: expectedVersion,
    vsixSizeBytes,
    vsceFileCount: vsceFiles.length,
    forbiddenMatches,
    requiredRuntimeFilesPresent: true,
    hosts: {
      vscode: {
        version: e2eResult.extensionHostVsCodeVersion,
        appName: e2eResult.extensionHostAppName,
        cleanProfileInstallVerified: true,
        installedExtensionListing: vsInstalledList,
        executedFromUnpackedVsixDir: true,
        monitorJourneyPassed: e2eResult.monitorJourney.allStepsPassed,
        guardJourneyPassed: e2eResult.guardJourney.allStepsPassed,
        cleanUninstallVerified: true,
      },
      cursor: {
        versionLines: cursorVersionOutput.split(/\r?\n/),
        cleanProfileInstallVerified: true,
        installedExtensionListing: cursorInstalledList,
        unpackedCliGuardScenarioB: {
          toolNames: cursorCliResult.toolNames,
          gammaCallText: cursorCliResult.gammaCallText,
          upstreamList1WasStale: cursorOracleEvents.some(
            (e) => e.type === 'tools/list' && e.seq === 1 && e.stale === true,
          ),
          upstreamReceivedGammaCall: cursorOracleEvents.some(
            (e) => e.type === 'tools/call' && e.name === 'gamma',
          ),
        },
        cursorMcpConfigWrapAndByteRestorePassed:
          cursorWrappedJson.mcpServers['cursor-spike'].args.includes('guard') &&
          cursorPostRestoreHash === cursorOrigHash,
        cleanUninstallVerified: true,
        liveGuiManualCheckNote:
          'Clean-profile CLI install/list/uninstall, unpacked dist/cli.js Scenario B Guard round-trip, and .cursor/mcp.json wrap/restore executed automatically; live Cursor chat GUI turn remains a manual V3 pre-release check.',
      },
    },
  };

  const monitorReport = {
    generatedAt,
    host: {
      appName: e2eResult.extensionHostAppName,
      vscodeVersion: e2eResult.extensionHostVsCodeVersion,
      packagedBundleVerified: true,
    },
    boundaryNotice:
      'Watchdog status reflects Watchdog independent stdio/HTTP probes only; Editor session remains explicitly Unknown unless a host exposes session telemetry.',
    ...e2eResult.monitorJourney,
  };

  const guardReport = {
    generatedAt,
    host: {
      appName: e2eResult.extensionHostAppName,
      vscodeVersion: e2eResult.extensionHostVsCodeVersion,
      packagedBundleVerified: true,
    },
    boundaryNotice:
      'Catalog Guard prevents stale snapshot overwrites during guarded discovery and notifies the host; host model-facing tool exposure here is verified via VS Code vscode.lm.tools + vscode.lm.invokeTool.',
    ...e2eResult.guardJourney,
  };

  const outputs = [
    ['vsix-clean-profile-smoke.json', vsixReport],
    ['e2e-monitor-journey.json', monitorReport],
    ['e2e-guard-journey.json', guardReport],
  ];
  for (const [name, obj] of outputs) {
    const serialized = JSON.stringify(obj, null, 2);
    if (serialized.includes(secretNeedle) || serialized.includes('sk-live-secret')) {
      throw new Error(`Secret value found in ${name}`);
    }
    fs.writeFileSync(path.join(outDir, name), `${serialized}\n`, 'utf8');
    console.log(`Wrote ${path.join('reports', 'validation', name)}`);
  }
} finally {
  ipcServer.close();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}
