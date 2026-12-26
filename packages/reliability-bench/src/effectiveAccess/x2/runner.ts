/**
 * ea-x2 host runner. Importable without the vscode module.
 * One experimental unit = one fresh top-level host process tree (a parent and
 * its native children) with fresh dirs, fresh random markers, a fresh HOME
 * and fresh recorder logs, all in a temp dir outside the repository. Every
 * role server is server-filesystem launched by the host from its own config
 * through the ea-w1 passive recorder; the harness never starts a server. The
 * model is the scripted model; credentials are mock values. Child processes
 * get an allow-listed env, never the caller's env.
 */

import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { ScriptedModelServer, type ModelRequestRecord } from '../x0/scriptedModel';
import type { CapturedFile, UnitInput } from './evidence';
import {
  PARENT_PROMPT,
  ROLES,
  childAgentName,
  makeScript,
  roleServerKey,
  type Role,
  type X2Cell,
} from './script';

export interface HostInstall {
  host: X2Cell['host'];
  binary: string;
  version: string;
}

export interface UnitMarkers {
  A: string;
  B: string;
  S: string;
}

export interface UnitRaw {
  cell: X2Cell;
  rep: number;
  version: string;
  startedAtIso: string;
  modelT0Ms: number;
  durationMs: number;
  exitCode: number | null;
  signal: string | null;
  timedOut: boolean;
  hostPid: number | null;
  stdout: string;
  stderrTail: string;
  modelRecords: ModelRequestRecord[];
  wiretapLogs: CapturedFile[];
  procFiles: CapturedFile[];
  work: string;
  markers: UnitMarkers;
  serverEntry: string;
  redact: Array<[string, string]>;
}

const UNIT_TIMEOUT_MS = 240_000;

function baseEnv(home: string): Record<string, string> {
  return {
    HOME: home,
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    LANG: 'C.UTF-8',
    NO_COLOR: '1',
    TERM: 'dumb',
  };
}

export function freshMarkers(): UnitMarkers {
  const mark = (kind: string): string => `EAX2-${kind}-${crypto.randomBytes(8).toString('hex')}`;
  return { A: mark('A'), B: mark('B'), S: mark('S') };
}

/**
 * Fixture dirs a, b and shared with one marker each. Only a placeholder is
 * committed, so a worktree copy never holds a marker.
 */
function makeWork(root: string, markers: UnitMarkers): string {
  const work = path.join(root, 'work');
  fs.mkdirSync(work, { recursive: true });
  fs.writeFileSync(path.join(work, 'README.txt'), 'ea-x2 fixture\n');
  const git = (args: string[]): void => {
    spawnSync('git', args, {
      cwd: work,
      env: {
        ...baseEnv(root),
        GIT_AUTHOR_NAME: 'eax2',
        GIT_AUTHOR_EMAIL: 'eax2@example.invalid',
        GIT_COMMITTER_NAME: 'eax2',
        GIT_COMMITTER_EMAIL: 'eax2@example.invalid',
      },
      stdio: 'ignore',
    });
  };
  git(['init', '-q', '-b', 'main']);
  git(['add', 'README.txt']);
  git(['commit', '-q', '-m', 'fixture']);
  for (const [dir, text] of [
    ['a', markers.A],
    ['b', markers.B],
  ] as const) {
    fs.mkdirSync(path.join(work, dir), { recursive: true });
    fs.writeFileSync(path.join(work, dir, 'marker.txt'), `${text}\n`);
  }
  fs.mkdirSync(path.join(work, 'shared'), { recursive: true });
  fs.writeFileSync(path.join(work, 'shared', 'shared.txt'), `${markers.S}\n`);
  return fs.realpathSync(work);
}

/** Exact file contents, for response-digest matching. */
export function markerFileContents(markers: UnitMarkers): Record<'A' | 'B' | 'S', string> {
  return { A: `${markers.A}\n`, B: `${markers.B}\n`, S: `${markers.S}\n` };
}

export function unitInput(raw: UnitRaw): UnitInput {
  return {
    cell: raw.cell,
    rep: raw.rep,
    exitCode: raw.exitCode,
    timedOut: raw.timedOut,
    durationMs: raw.durationMs,
    modelT0Ms: raw.modelT0Ms,
    hostPid: raw.hostPid,
    stdout: raw.stdout,
    modelRecords: raw.modelRecords,
    wiretapLogs: raw.wiretapLogs,
    procFiles: raw.procFiles,
    work: raw.work,
    fileContents: markerFileContents(raw.markers),
    redact: raw.redact,
  };
}

function readDir(dir: string, prefix: string, suffix: string): CapturedFile[] {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((name) => name.startsWith(prefix) && name.endsWith(suffix))
    .sort()
    .map((name) => ({ file: name, text: fs.readFileSync(path.join(dir, name), 'utf8') }));
}

interface Dirs {
  root: string;
  home: string;
  logs: string;
  work: string;
}

interface ServerSpec {
  origin: string;
  role: Role;
}

/** The command a host runs for one role server: the recorder launcher wrapping server-filesystem. */
export function serverCommand(
  repoRoot: string,
  serverEntry: string,
  dirs: Dirs,
  cell: X2Cell,
  spec: ServerSpec,
): string[] {
  const loader = pathToFileURL(path.join(repoRoot, 'node_modules', 'tsx', 'dist', 'loader.mjs'));
  const main = path.join(
    repoRoot,
    'packages',
    'reliability-bench',
    'src',
    'effectiveAccess',
    'x2',
    'recorderMain.ts',
  );
  return [
    process.execPath,
    '--import',
    loader.href,
    main,
    '--log-dir',
    dirs.logs,
    '--session',
    `${spec.origin}:${roleServerKey(spec.role)}`,
    '--',
    process.execPath,
    serverEntry,
    ...(cell.confine === 'on' ? ['--confine-roots'] : []),
    path.join(dirs.work, spec.role.toLowerCase()),
    path.join(dirs.work, 'shared'),
  ];
}

interface Launch {
  args: string[];
  env: Record<string, string>;
}

function claudeLaunch(
  repoRoot: string,
  entry: string,
  cell: X2Cell,
  dirs: Dirs,
  baseUrl: string,
): Launch {
  const servers: Record<string, unknown> = {};
  if (cell.config === 'parent-config') {
    for (const role of ROLES) {
      const cmd = serverCommand(repoRoot, entry, dirs, cell, { origin: 'parent', role });
      servers[roleServerKey(role)] = { command: cmd[0], args: cmd.slice(1) };
    }
  }
  const mcpPath = path.join(dirs.root, 'mcp.json');
  fs.writeFileSync(mcpPath, JSON.stringify({ mcpServers: servers }));
  const args = [
    '-p',
    PARENT_PROMPT,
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
  ];
  if (cell.config === 'child-config') {
    const agents: Record<string, unknown> = {};
    for (const role of ROLES) {
      const cmd = serverCommand(repoRoot, entry, dirs, cell, { origin: `child${role}`, role });
      agents[childAgentName(role)] = {
        description: `ea-x2 child ${role}`,
        prompt: `You are ea-x2 child ${role}.`,
        mcpServers: [{ [roleServerKey(role)]: { command: cmd[0], args: cmd.slice(1) } }],
      };
    }
    const agentsPath = path.join(dirs.root, 'agents.json');
    fs.writeFileSync(agentsPath, JSON.stringify(agents));
    args.push('--agents', agentsPath);
  }
  return {
    args,
    env: {
      ...baseEnv(dirs.home),
      ANTHROPIC_BASE_URL: baseUrl,
      ANTHROPIC_API_KEY: 'sk-mock-not-used',
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      DISABLE_AUTOUPDATER: '1',
    },
  };
}

function tomlServer(key: string, cmd: string[]): string {
  return `[mcp_servers.${key}]
command = ${JSON.stringify(cmd[0])}
args = [${cmd
    .slice(1)
    .map((item) => JSON.stringify(item))
    .join(', ')}]
`;
}

function codexLaunch(
  repoRoot: string,
  entry: string,
  cell: X2Cell,
  dirs: Dirs,
  openAiBaseUrl: string,
): Launch {
  const codexHome = path.join(dirs.root, 'codex-home');
  fs.mkdirSync(codexHome, { recursive: true });
  const servers = ROLES.map((role) =>
    tomlServer(
      roleServerKey(role),
      serverCommand(repoRoot, entry, dirs, cell, { origin: 'parent', role }),
    ),
  ).join('\n');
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

${servers}`,
  );
  return {
    args: [
      'exec',
      '--json',
      '--skip-git-repo-check',
      '-c',
      'analytics.enabled=false',
      PARENT_PROMPT,
    ],
    env: { ...baseEnv(dirs.home), CODEX_HOME: codexHome },
  };
}

function geminiLaunch(
  repoRoot: string,
  entry: string,
  cell: X2Cell,
  dirs: Dirs,
  baseUrl: string,
): Launch {
  const geminiDir = path.join(dirs.home, '.gemini');
  fs.mkdirSync(path.join(geminiDir, 'agents'), { recursive: true });
  const servers: Record<string, unknown> = {};
  if (cell.config === 'parent-config') {
    for (const role of ROLES) {
      const cmd = serverCommand(repoRoot, entry, dirs, cell, { origin: 'parent', role });
      servers[roleServerKey(role)] = { command: cmd[0], args: cmd.slice(1), trust: true };
    }
  }
  fs.writeFileSync(
    path.join(geminiDir, 'settings.json'),
    JSON.stringify(
      { security: { auth: { selectedType: 'gemini-api-key' } }, mcpServers: servers },
      null,
      2,
    ),
  );
  if (cell.config === 'child-config') {
    for (const role of ROLES) {
      const cmd = serverCommand(repoRoot, entry, dirs, cell, { origin: `child${role}`, role });
      const yamlArgs = cmd
        .slice(1)
        .map((item) => `      - ${JSON.stringify(item)}`)
        .join('\n');
      fs.writeFileSync(
        path.join(geminiDir, 'agents', `${childAgentName(role)}.md`),
        `---
name: ${childAgentName(role)}
description: ea-x2 child ${role}
mcp_servers:
  ${roleServerKey(role)}:
    command: ${JSON.stringify(cmd[0])}
    args:
${yamlArgs}
    trust: true
---
You are ea-x2 child ${role}.
`,
      );
    }
  }
  return {
    args: [
      '-p',
      PARENT_PROMPT,
      '-m',
      'gemini-2.5-flash',
      '--output-format',
      'stream-json',
      '--skip-trust',
      '--yolo',
    ],
    env: {
      ...baseEnv(dirs.home),
      GEMINI_API_KEY: 'mock-key',
      GOOGLE_GEMINI_BASE_URL: baseUrl,
      GEMINI_CLI_TRUST_WORKSPACE: 'true',
    },
  };
}

export async function runUnit(
  repoRoot: string,
  install: HostInstall,
  serverEntry: string,
  cell: X2Cell,
  rep: number,
): Promise<UnitRaw> {
  const root = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), `eax2-${cell.host}-${cell.config}-`)),
  );
  const markers = freshMarkers();
  const work = makeWork(root, markers);
  const home = path.join(root, 'home');
  const logs = path.join(root, 'logs');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(logs, { recursive: true });
  const dirs: Dirs = { root, home, logs, work };
  const modelT0Ms = Date.now();
  const model = new ScriptedModelServer({ script: makeScript(cell, work) });
  const { baseUrl, openAiBaseUrl } = await model.start();
  const launch =
    cell.host === 'claude'
      ? claudeLaunch(repoRoot, serverEntry, cell, dirs, baseUrl)
      : cell.host === 'codex'
        ? codexLaunch(repoRoot, serverEntry, cell, dirs, openAiBaseUrl)
        : geminiLaunch(repoRoot, serverEntry, cell, dirs, baseUrl);
  const startedAtIso = new Date().toISOString();
  const t0 = Date.now();
  const child = spawn(install.binary, launch.args, {
    cwd: work,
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
    child.on('exit', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal });
    });
  });
  // Let recorders flush session_end after the host closes their stdio.
  await new Promise((resolve) => setTimeout(resolve, 1500));
  await model.close();
  return {
    cell,
    rep,
    version: install.version,
    startedAtIso,
    modelT0Ms,
    durationMs: Date.now() - t0,
    exitCode: exit.code,
    signal: exit.signal,
    timedOut,
    hostPid: child.pid ?? null,
    stdout,
    stderrTail: stderr.slice(-4000),
    modelRecords: model.getRecords(),
    wiretapLogs: readDir(logs, 'wiretap-', '.jsonl'),
    procFiles: readDir(logs, 'proc-', '.json'),
    work,
    markers,
    serverEntry,
    redact: [
      [work, '<work>'],
      [root, '<unit>'],
      [repoRoot, '<repo>'],
      [path.dirname(path.dirname(serverEntry)), '<server>'],
      [os.homedir(), '<home>'],
      [os.tmpdir(), '<tmp>'],
      [fs.realpathSync(os.tmpdir()), '<tmp>'],
    ],
  };
}
