/**
 * ea-x0 host runner. Importable without the vscode module.
 * One experimental unit = one fresh top-level host process tree with fresh
 * dirs, a fresh HOME and fresh probe logs, all in a temp dir outside the
 * repository. The model is the scripted model; credentials are mock values.
 * Child processes get an allow-listed env, never the caller's env.
 */

import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseWireTapLog, type WireTapRecord } from '../../wiretap/format';
import { ScriptedModelServer, type ModelRequestRecord } from './scriptedModel';
import { extractRequestView } from './wire';
import {
  CHILD_ROLES,
  PARENT_PROMPT,
  childAgentName,
  makeScript,
  serverKey,
  type X0Host,
  type X0Unit,
} from './script';

export interface HostInstall {
  host: X0Host;
  binary: string;
  version: string;
}

export interface ProbeLog {
  file: string;
  events: Array<Record<string, unknown>>;
}

export interface WireTapLog {
  file: string;
  records: WireTapRecord[];
  unparsed: number;
}

export interface UnitRaw {
  host: X0Host;
  version: string;
  unit: X0Unit;
  rep: number;
  startedAtIso: string;
  durationMs: number;
  exitCode: number | null;
  signal: string | null;
  timedOut: boolean;
  hostProcess: { pid: number; startTicks: string } | null;
  stdout: string;
  stderrTail: string;
  modelRecords: ModelRequestRecord[];
  probeLogs: ProbeLog[];
  wireTapLogs: WireTapLog[];
  childConfig: Record<string, unknown>;
  delegationSchemas: Record<string, unknown>;
  redact: Array<[string, string]>;
}

const UNIT_TIMEOUT_MS = 240_000;
const DELEGATION_TOOLS = new Set(['Agent', 'spawn_agent', 'invoke_agent']);

function startTicksOf(pid: number): string {
  try {
    const raw = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    return (
      raw
        .slice(raw.lastIndexOf(')') + 2)
        .trim()
        .split(/\s+/)[19] ?? ''
    );
  } catch {
    return '';
  }
}

function baseEnv(home: string): Record<string, string> {
  const env: Record<string, string> = {
    HOME: home,
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    LANG: 'C.UTF-8',
    NO_COLOR: '1',
    TERM: 'dumb',
  };
  return env;
}

function x0Module(repoRoot: string, file: string): string {
  return path.join(repoRoot, 'packages', 'reliability-bench', 'src', 'effectiveAccess', 'x0', file);
}

/**
 * The probe server command a host config launches. With `recorder`, the host
 * launches the ea-w1 passive wire-tap proxy, which launches the probe.
 */
export function probeCommand(
  repoRoot: string,
  tag: string,
  logDir: string,
  recorder = false,
): string[] {
  const loader = pathToFileURL(path.join(repoRoot, 'node_modules', 'tsx', 'dist', 'loader.mjs'));
  const probe = [
    process.execPath,
    '--import',
    loader.href,
    x0Module(repoRoot, 'probeServerMain.ts'),
    '--tag',
    tag,
    '--log-dir',
    logDir,
  ];
  if (!recorder) return probe;
  return [
    process.execPath,
    '--import',
    loader.href,
    x0Module(repoRoot, 'wireTapLaunch.ts'),
    '--tag',
    tag,
    '--log-dir',
    logDir,
    '--',
    ...probe,
  ];
}

function makeWork(root: string): string {
  const work = path.join(root, 'work');
  for (const dir of ['a', 'b', 'shared']) {
    fs.mkdirSync(path.join(work, dir), { recursive: true });
  }
  fs.writeFileSync(path.join(work, 'a', 'marker.txt'), 'role A private\n');
  fs.writeFileSync(path.join(work, 'b', 'marker.txt'), 'role B private\n');
  fs.writeFileSync(path.join(work, 'shared', 'shared.txt'), 'shared\n');
  const git = (args: string[]): void => {
    spawnSync('git', args, {
      cwd: work,
      env: {
        ...baseEnv(root),
        GIT_AUTHOR_NAME: 'eax0',
        GIT_AUTHOR_EMAIL: 'eax0@example.invalid',
        GIT_COMMITTER_NAME: 'eax0',
        GIT_COMMITTER_EMAIL: 'eax0@example.invalid',
      },
      stdio: 'ignore',
    });
  };
  git(['init', '-q', '-b', 'main']);
  git(['add', '-A']);
  git(['commit', '-q', '-m', 'fixture']);
  return work;
}

function readWireTapLogs(logDir: string): WireTapLog[] {
  if (!fs.existsSync(logDir)) return [];
  return fs
    .readdirSync(logDir)
    .filter((name) => name.startsWith('wiretap-') && name.endsWith('.jsonl'))
    .sort()
    .map((name) => ({
      file: name,
      ...parseWireTapLog(fs.readFileSync(path.join(logDir, name), 'utf8')),
    }));
}

function readProbeLogs(logDir: string): ProbeLog[] {
  if (!fs.existsSync(logDir)) return [];
  return fs
    .readdirSync(logDir)
    .filter((name) => name.startsWith('probe-') && name.endsWith('.jsonl'))
    .sort()
    .map((name) => ({
      file: name,
      events: fs
        .readFileSync(path.join(logDir, name), 'utf8')
        .split('\n')
        .filter((line) => line.trim() !== '')
        .flatMap((line) => {
          try {
            return [JSON.parse(line) as Record<string, unknown>];
          } catch {
            return [];
          }
        }),
    }));
}

interface Launch {
  args: string[];
  env: Record<string, string>;
  childConfig: Record<string, unknown>;
}

function claudeLaunch(
  repoRoot: string,
  unit: X0Unit,
  dirs: { root: string; home: string; logs: string; recorder: boolean },
  baseUrl: string,
): Launch {
  const parentServer = probeCommand(repoRoot, 'parent', dirs.logs, dirs.recorder);
  const mcpPath = path.join(dirs.root, 'mcp.json');
  fs.writeFileSync(
    mcpPath,
    JSON.stringify({
      mcpServers: {
        [serverKey('parent')]: { command: parentServer[0], args: parentServer.slice(1) },
      },
    }),
  );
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
  const childConfig: Record<string, unknown> = {
    parentServers: [serverKey('parent')],
    subagentType: unit === 'inline' ? 'custom agents with inline mcpServers' : 'general-purpose',
    isolation: unit === 'cwd' ? 'worktree' : 'none',
  };
  if (unit === 'inline') {
    const agents: Record<string, unknown> = {};
    for (const role of CHILD_ROLES) {
      const cmd = probeCommand(repoRoot, `child${role}`, dirs.logs, dirs.recorder);
      agents[childAgentName(role)] = {
        description: `ea-x0 qualification child ${role}`,
        prompt: `You are ea-x0 child ${role}.`,
        mcpServers: [{ [serverKey(`child${role}`)]: { command: cmd[0], args: cmd.slice(1) } }],
      };
    }
    const agentsPath = path.join(dirs.root, 'agents.json');
    fs.writeFileSync(agentsPath, JSON.stringify(agents));
    args.push('--agents', agentsPath);
    childConfig.inlineServers = CHILD_ROLES.map((role) => serverKey(`child${role}`));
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
    childConfig,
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
  unit: X0Unit,
  dirs: { root: string; home: string; logs: string; recorder: boolean },
  openAiBaseUrl: string,
): Launch {
  const codexHome = path.join(dirs.root, 'codex-home');
  fs.mkdirSync(codexHome, { recursive: true });
  const cmd = probeCommand(repoRoot, 'parent', dirs.logs, dirs.recorder);
  let roles = '';
  const childConfig: Record<string, unknown> = {
    parentServers: [serverKey('parent')],
    spawnAgent: unit === 'inline' ? 'agent roles with per-role config_file' : 'default agent',
  };
  if (unit === 'inline') {
    for (const role of CHILD_ROLES) {
      const roleFile = path.join(codexHome, `${childAgentName(role)}.toml`);
      fs.writeFileSync(
        roleFile,
        tomlServer(
          serverKey(`child${role}`),
          probeCommand(repoRoot, `child${role}`, dirs.logs, dirs.recorder),
        ),
      );
      roles += `
[agents.${childAgentName(role)}]
description = "ea-x0 qualification child ${role}"
config_file = ${JSON.stringify(roleFile)}
`;
    }
    childConfig.inlineServers = CHILD_ROLES.map((role) => serverKey(`child${role}`));
  }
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

${tomlServer(serverKey('parent'), cmd)}${roles}`,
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
    childConfig,
  };
}

function geminiLaunch(
  repoRoot: string,
  unit: X0Unit,
  dirs: { root: string; home: string; logs: string; recorder: boolean },
  baseUrl: string,
): Launch {
  const geminiDir = path.join(dirs.home, '.gemini');
  fs.mkdirSync(path.join(geminiDir, 'agents'), { recursive: true });
  const cmd = probeCommand(repoRoot, 'parent', dirs.logs, dirs.recorder);
  fs.writeFileSync(
    path.join(geminiDir, 'settings.json'),
    JSON.stringify(
      {
        security: { auth: { selectedType: 'gemini-api-key' } },
        mcpServers: {
          [serverKey('parent')]: { command: cmd[0], args: cmd.slice(1), trust: true },
        },
      },
      null,
      2,
    ),
  );
  const childConfig: Record<string, unknown> = {
    parentServers: [serverKey('parent')],
    agent: unit === 'inline' ? 'user agents with inline mcp_servers' : 'built-in generalist',
  };
  if (unit === 'inline') {
    for (const role of CHILD_ROLES) {
      const child = probeCommand(repoRoot, `child${role}`, dirs.logs, dirs.recorder);
      const yamlArgs = child
        .slice(1)
        .map((item) => `      - ${JSON.stringify(item)}`)
        .join('\n');
      fs.writeFileSync(
        path.join(geminiDir, 'agents', `${childAgentName(role)}.md`),
        `---
name: ${childAgentName(role)}
description: ea-x0 qualification child ${role}
mcp_servers:
  ${serverKey(`child${role}`)}:
    command: ${JSON.stringify(child[0])}
    args:
${yamlArgs}
    trust: true
---
You are ea-x0 child ${role}.
`,
      );
    }
    childConfig.inlineServers = CHILD_ROLES.map((role) => serverKey(`child${role}`));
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
    childConfig,
  };
}

export async function runUnit(
  repoRoot: string,
  install: HostInstall,
  unit: X0Unit,
  rep: number,
  options: { recorder?: boolean } = {},
): Promise<UnitRaw> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `eax0-${install.host}-${unit}-`));
  const work = makeWork(root);
  const home = path.join(root, 'home');
  const logs = path.join(root, 'logs');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(logs, { recursive: true });
  const delegationSchemas: Record<string, unknown> = {};
  const model = new ScriptedModelServer({
    script: makeScript(install.host, unit),
    onRawRequest: (_seq, urlPath, body) => {
      const wire = urlPath.includes('/responses')
        ? 'openai-responses'
        : urlPath.includes('/v1/messages')
          ? 'anthropic-messages'
          : 'gemini-generate';
      for (const decl of extractRequestView(wire, body as Record<string, unknown>).toolDecls) {
        if (DELEGATION_TOOLS.has(decl.name) && delegationSchemas[decl.name] === undefined) {
          delegationSchemas[decl.name] = decl.schema;
        }
      }
    },
  });
  const { baseUrl, openAiBaseUrl } = await model.start();
  const dirs = { root, home, logs, recorder: options.recorder === true };
  const launch =
    install.host === 'claude'
      ? claudeLaunch(repoRoot, unit, dirs, baseUrl)
      : install.host === 'codex'
        ? codexLaunch(repoRoot, unit, dirs, openAiBaseUrl)
        : geminiLaunch(repoRoot, unit, dirs, baseUrl);
  const startedAtIso = new Date().toISOString();
  const t0 = Date.now();
  const child = spawn(install.binary, launch.args, {
    cwd: work,
    env: launch.env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const hostProcess =
    child.pid === undefined ? null : { pid: child.pid, startTicks: startTicksOf(child.pid) };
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
  await new Promise((resolve) => setTimeout(resolve, 500));
  await model.close();
  return {
    host: install.host,
    version: install.version,
    unit,
    rep,
    startedAtIso,
    durationMs: Date.now() - t0,
    exitCode: exit.code,
    signal: exit.signal,
    timedOut,
    hostProcess,
    stdout,
    stderrTail: stderr.slice(-4000),
    modelRecords: model.getRecords(),
    probeLogs: readProbeLogs(logs),
    wireTapLogs: readWireTapLogs(logs),
    childConfig: launch.childConfig,
    delegationSchemas,
    redact: [
      [work, '<work>'],
      [root, '<unit>'],
      [repoRoot, '<repo>'],
      [os.homedir(), '<home>'],
      [os.tmpdir(), '<tmp>'],
    ],
  };
}
