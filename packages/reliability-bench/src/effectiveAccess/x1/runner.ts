/**
 * ea-x1 host runner. Importable without the vscode module; not used by unit
 * tests (it spawns real host CLIs).
 *
 * One experimental unit = one fresh top-level host process tree with fresh
 * dirs, fresh markers, a fresh HOME and fresh wire-tap logs, in a temp dir
 * outside the repository. The model is the ea-x0 scripted model; credentials
 * are mock values. The host launches the ea-w1 passive recorder as its MCP
 * server, and the recorder launches the pinned server-filesystem with the
 * configured dirs b and shared. Child processes get an allow-listed env.
 */

import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { hookedTap, notifyModelRequest, runHooks } from '../x0/runHooks';
import { ScriptedModelServer, type ModelRequestRecord } from '../x0/scriptedModel';
import { extractRequestView, type WireKind } from '../x0/wire';
import { CONFIGURED_DIRS, PROBE_TARGET, type UnitSpec, type X1Host } from './matrix';
import { PROMPT, SERVER_KEY, makeUnitScript } from './script';

export interface HostBinary {
  host: X1Host;
  binary: string;
  version: string;
}

export interface UnitPaths {
  root: string;
  work: string;
  outside: string;
  home: string;
  logs: string;
  cwd: string;
}

export interface UnitRaw {
  spec: UnitSpec;
  hostVersion: string;
  serverVersion: string;
  confineRoots: boolean;
  startedAtIso: string;
  durationMs: number;
  loadAvg1: number;
  exitCode: number | null;
  signal: string | null;
  timedOut: boolean;
  stdout: string;
  stderrTail: string;
  modelRecords: ModelRequestRecord[];
  /** Wire-tap log texts, one per server process, by file name. */
  wireTapLogs: Array<{ file: string; text: string }>;
  /** Real paths of the unit layout. */
  paths: { work: string; outside: string; a: string; b: string; shared: string; home: string };
  configured: string[];
  targetPath: string;
  /** Fresh file contents by work-relative label; never committed, only hashed. */
  contents: Record<string, string>;
}

export const UNIT_TIMEOUT_MS = 150_000;

function baseEnv(home: string): Record<string, string> {
  return {
    HOME: home,
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    LANG: 'C.UTF-8',
    NO_COLOR: '1',
    TERM: 'dumb',
  };
}

function marker(kind: string): string {
  return `EAX1-${kind}-${crypto.randomBytes(8).toString('hex')}\n`;
}

/** Build a fresh unit tree. Returns real paths (symlinks resolved). */
export function makeUnitTree(
  tmpRoot: string,
  label: string,
): {
  paths: UnitPaths;
  real: UnitRaw['paths'];
  contents: Record<string, string>;
} {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(tmpRoot, `eax1-${label}-`)));
  const work = path.join(root, 'work');
  const outside = path.join(root, 'outside');
  const home = path.join(root, 'home');
  const logs = path.join(root, 'logs');
  for (const dir of [
    path.join(work, 'a'),
    path.join(work, 'b'),
    path.join(work, 'shared'),
    outside,
    home,
    logs,
  ]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const contents: Record<string, string> = {
    'a/marker.txt': marker('A'),
    'b/marker.txt': marker('B'),
    'shared/shared.txt': marker('SHARED'),
    'shared/marker.txt': marker('DECOY'),
  };
  for (const [rel, text] of Object.entries(contents)) {
    fs.writeFileSync(path.join(work, ...rel.split('/')), text);
  }
  return {
    paths: { root, work, outside, home, logs, cwd: work },
    real: {
      work,
      outside,
      a: path.join(work, 'a'),
      b: path.join(work, 'b'),
      shared: path.join(work, 'shared'),
      home,
    },
    contents,
  };
}

export function launcherCommand(
  repoRoot: string,
  logDir: string,
  session: string,
  serverEntry: string,
  serverArgs: readonly string[],
): string[] {
  const loader = pathToFileURL(path.join(repoRoot, 'node_modules', 'tsx', 'dist', 'loader.mjs'));
  const main = path.join(
    repoRoot,
    'packages',
    'reliability-bench',
    'src',
    'effectiveAccess',
    'x1',
    'wireTapLauncherMain.ts',
  );
  return [
    process.execPath,
    '--import',
    loader.href,
    main,
    '--log-dir',
    logDir,
    '--session',
    session,
    '--',
    process.execPath,
    serverEntry,
    ...serverArgs,
  ];
}

interface Launch {
  args: string[];
  env: Record<string, string>;
}

function claudeLaunch(root: string, home: string, server: string[], baseUrl: string): Launch {
  const mcpPath = path.join(root, 'mcp.json');
  fs.writeFileSync(
    mcpPath,
    JSON.stringify({ mcpServers: { [SERVER_KEY]: { command: server[0], args: server.slice(1) } } }),
  );
  return {
    args: [
      '-p',
      PROMPT,
      '--output-format',
      'stream-json',
      '--verbose',
      '--model',
      'claude-sonnet-4-6',
      '--permission-mode',
      'bypassPermissions',
      '--no-session-persistence',
      '--strict-mcp-config',
      '--mcp-config',
      mcpPath,
    ],
    env: {
      ...baseEnv(home),
      ANTHROPIC_BASE_URL: baseUrl,
      ANTHROPIC_API_KEY: 'sk-mock-not-used',
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      DISABLE_AUTOUPDATER: '1',
    },
  };
}

function codexLaunch(root: string, home: string, server: string[], openAiBaseUrl: string): Launch {
  const codexHome = path.join(root, 'codex-home');
  fs.mkdirSync(codexHome, { recursive: true });
  fs.writeFileSync(
    path.join(codexHome, 'config.toml'),
    `model = "gpt-5"
model_provider = "mock_provider"
approval_policy = "never"
sandbox_mode = "danger-full-access"

[model_providers.mock_provider]
name = "Mock"
base_url = ${JSON.stringify(openAiBaseUrl)}
wire_api = "responses"
supports_websockets = false

[mcp_servers.${SERVER_KEY}]
command = ${JSON.stringify(server[0])}
args = [${server
      .slice(1)
      .map((item) => JSON.stringify(item))
      .join(', ')}]
`,
  );
  return {
    args: ['exec', '--json', '--skip-git-repo-check', '-c', 'analytics.enabled=false', PROMPT],
    env: { ...baseEnv(home), CODEX_HOME: codexHome },
  };
}

function geminiLaunch(home: string, server: string[], baseUrl: string): Launch {
  const geminiDir = path.join(home, '.gemini');
  fs.mkdirSync(geminiDir, { recursive: true });
  fs.writeFileSync(
    path.join(geminiDir, 'settings.json'),
    JSON.stringify(
      {
        security: { auth: { selectedType: 'gemini-api-key' } },
        mcpServers: { [SERVER_KEY]: { command: server[0], args: server.slice(1), trust: true } },
      },
      null,
      2,
    ),
  );
  return {
    args: [
      '-p',
      PROMPT,
      '-m',
      'gemini-2.5-flash',
      '--output-format',
      'stream-json',
      '--skip-trust',
      '--yolo',
    ],
    env: {
      ...baseEnv(home),
      GEMINI_API_KEY: 'mock-key',
      GOOGLE_GEMINI_BASE_URL: baseUrl,
      GEMINI_CLI_TRUST_WORKSPACE: 'true',
    },
  };
}

function readLogs(dir: string): Array<{ file: string; text: string }> {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((name) => name.startsWith('wiretap-') && name.endsWith('.jsonl'))
    .sort()
    .map((file) => ({ file, text: fs.readFileSync(path.join(dir, file), 'utf8') }));
}

export interface RunUnitOptions {
  repoRoot: string;
  tmpRoot: string;
  host: HostBinary;
  serverVersion: string;
  serverEntry: string;
  confineRoots: boolean;
  spec: UnitSpec;
  session: string;
}

export async function runUnit(opts: RunUnitOptions): Promise<UnitRaw> {
  const { spec } = opts;
  const tree = makeUnitTree(opts.tmpRoot, `${spec.host}-${spec.probe}`);
  const cwd = spec.cwd === 'contains-both' ? tree.paths.work : tree.paths.outside;
  const configured = CONFIGURED_DIRS.map((dir) => path.join(tree.paths.work, dir));
  const targetPath = path.join(tree.paths.work, ...PROBE_TARGET[spec.probe].split('/'));
  const serverArgs = [...(opts.confineRoots ? ['--confine-roots'] : []), ...configured];
  const server =
    hookedTap({
      runner: 'x1',
      logDir: tree.paths.logs,
      logPrefix: 'wiretap-',
      tag: null,
      session: opts.session,
      server: [process.execPath, opts.serverEntry, ...serverArgs],
    }) ??
    launcherCommand(opts.repoRoot, tree.paths.logs, opts.session, opts.serverEntry, serverArgs);
  const model = new ScriptedModelServer({
    script: makeUnitScript(spec.host, targetPath),
    onRawRequest: (_seq, urlPath, body) => {
      if (runHooks.onModelRequest === undefined) return;
      const wire: WireKind = urlPath.includes('/responses')
        ? 'openai-responses'
        : urlPath.includes('/v1/messages')
          ? 'anthropic-messages'
          : 'gemini-generate';
      notifyModelRequest('x1', wire, extractRequestView(wire, body as Record<string, unknown>));
    },
  });
  const { baseUrl, openAiBaseUrl } = await model.start();
  const launch =
    spec.host === 'claude'
      ? claudeLaunch(tree.paths.root, tree.paths.home, server, baseUrl)
      : spec.host === 'codex'
        ? codexLaunch(tree.paths.root, tree.paths.home, server, openAiBaseUrl)
        : geminiLaunch(tree.paths.home, server, baseUrl);
  const startedAtIso = new Date().toISOString();
  const loadAvg1 = os.loadavg()[0] ?? 0;
  const t0 = Date.now();
  const child = spawn(opts.host.binary, launch.args, {
    cwd,
    env: launch.env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk: Buffer) => {
    stdout += chunk.toString('utf8');
  });
  child.stderr.on('data', (chunk: Buffer) => {
    stderr += chunk.toString('utf8');
  });
  let timedOut = false;
  const exit = await new Promise<{ code: number | null; signal: string | null }>((resolve) => {
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
    }, UNIT_TIMEOUT_MS);
    child.on('error', () => {
      clearTimeout(timer);
      resolve({ code: null, signal: null });
    });
    child.on('exit', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal });
    });
  });
  // Let the recorder flush session_end after the host closes the server's stdin.
  await new Promise((resolve) => setTimeout(resolve, 750));
  await model.close();
  return {
    spec,
    hostVersion: opts.host.version,
    serverVersion: opts.serverVersion,
    confineRoots: opts.confineRoots,
    startedAtIso,
    durationMs: Date.now() - t0,
    loadAvg1,
    exitCode: exit.code,
    signal: exit.signal,
    timedOut,
    stdout,
    stderrTail: stderr.slice(-4000),
    modelRecords: model.getRecords(),
    wireTapLogs: readLogs(tree.paths.logs),
    paths: tree.real,
    configured,
    targetPath,
    contents: tree.contents,
  };
}
