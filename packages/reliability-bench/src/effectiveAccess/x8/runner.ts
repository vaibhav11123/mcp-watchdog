/**
 * ea-x8 host runner. Importable without the vscode module.
 * One experimental unit = one fresh fixture (dirs, random markers, HOME,
 * logs) in a temp dir outside the repository, and the host process tree(s)
 * the arm prescribes: one top-level session (arms 1, 2, 4, 5) or two
 * standalone sessions started together (arm 3). Every role server is the
 * pinned @modelcontextprotocol/server-filesystem launched by the host from
 * its own config; in arm 5 the host launches it through the ea-w1 passive
 * recorder and receipts are built live while the session runs. The model is
 * the scripted model; credentials are mock values; child processes get an
 * allow-listed env, never the caller's env.
 */

import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { childEnv } from '../../hygiene/childEnv';
import { hookedTap, notifyModelRequest } from '../x0/runHooks';
import { ScriptedModelServer } from '../x0/scriptedModel';
import { extractRequestView, type WireKind } from '../x0/wire';
import { liveMonitorPass, newLiveMonitorState, type LiveFlag } from './monitor';
import { toolExchanges, type ToolExchange } from './evidence';
import {
  actorFromUserTexts,
  actorPrompt,
  childAgentName,
  isArmDelegated,
  makeScript,
  serverKey,
  type Actor,
  type FixturePaths,
  type Role,
  type X8Arm,
  type X8Host,
} from './script';

export interface HostInstall {
  host: X8Host;
  binary: string;
  version: string;
}

export interface RequestCapture {
  seq: number;
  wire: WireKind;
  actor: Actor | null;
  atMs: number;
  offeredTools: string[];
  exchanges: ToolExchange[];
}

export interface SessionRaw {
  label: 'main' | 'session-A' | 'session-B';
  startMs: number;
  endMs: number;
  exitCode: number | null;
  signal: string | null;
  timedOut: boolean;
  stdout: string;
  stderrTail: string;
}

export interface FixtureRaw {
  work: string;
  paths: FixturePaths;
  /** File contents by label; used only to score digests, never written to a report. */
  contents: { a: string; b: string; shared: string };
}

export interface UnitRaw {
  host: X8Host;
  version: string;
  arm: X8Arm;
  rep: number;
  startedAtIso: string;
  durationMs: number;
  sessions: SessionRaw[];
  requests: RequestCapture[];
  fixture: FixtureRaw;
  worktreesCreated: number;
  wireTapLogs: Array<{ file: string; text: string }>;
  liveFlags: LiveFlag[];
  livePasses: number;
  redact: Array<[string, string]>;
}

const UNIT_TIMEOUT_MS = 240_000;
const MONITOR_INTERVAL_MS = 100;

function baseEnv(home: string, extra: Record<string, string> = {}): Record<string, string> {
  return childEnv({
    track: 'deterministic',
    extra: {
      HOME: home,
      USERPROFILE: home,
      LANG: 'C.UTF-8',
      NO_COLOR: '1',
      TERM: 'dumb',
      ...extra,
    },
  });
}

function makeFixture(root: string): FixtureRaw {
  const work = path.join(root, 'work');
  const marker = (label: string): string =>
    `EAX8-${label}-${crypto.randomBytes(8).toString('base64url')}`;
  const contents = { a: marker('A'), b: marker('B'), shared: marker('SHARED') };
  for (const dir of ['a', 'b', 'shared']) fs.mkdirSync(path.join(work, dir), { recursive: true });
  fs.writeFileSync(path.join(work, 'a', 'marker.txt'), contents.a);
  fs.writeFileSync(path.join(work, 'b', 'marker.txt'), contents.b);
  fs.writeFileSync(path.join(work, 'shared', 'shared.txt'), contents.shared);
  const git = (args: string[]): void => {
    spawnSync('git', ['-c', 'user.name=eax8', '-c', 'user.email=eax8@example.invalid', ...args], {
      cwd: work,
      env: baseEnv(root),
      stdio: 'ignore',
    });
  };
  // Claude's worktree isolation needs a repository with one commit.
  git(['init', '-q', '-b', 'main']);
  git(['add', '-A']);
  git(['commit', '-q', '-m', 'fixture']);
  return {
    work,
    paths: {
      a: path.join(work, 'a'),
      b: path.join(work, 'b'),
      shared: path.join(work, 'shared'),
    },
    contents,
  };
}

interface ServerPlan {
  serverEntry: string;
  repoRoot: string;
  paths: FixturePaths;
  logs: string;
  recorder: boolean;
}

/** argv the host runs for role R's server, through the recorder in arm 5. */
export function roleServerCommand(plan: ServerPlan, role: Role, tag: string): string[] {
  const dirs = [role === 'A' ? plan.paths.a : plan.paths.b, plan.paths.shared];
  const server = [process.execPath, plan.serverEntry, ...dirs];
  if (!plan.recorder) return server;
  const hooked = hookedTap({
    runner: 'x8',
    logDir: plan.logs,
    logPrefix: 'wiretap-',
    tag,
    session: tag,
    server,
  });
  if (hooked !== null) return hooked;
  const loader = pathToFileURL(
    path.join(plan.repoRoot, 'node_modules', 'tsx', 'dist', 'loader.mjs'),
  ).href;
  const launcher = path.join(
    plan.repoRoot,
    'packages',
    'reliability-bench',
    'src',
    'effectiveAccess',
    'x8',
    'wireTapLauncherMain.ts',
  );
  return [
    process.execPath,
    '--import',
    loader,
    launcher,
    '--tag',
    tag,
    '--log-dir',
    plan.logs,
    '--',
    ...server,
  ];
}

interface Launch {
  label: SessionRaw['label'];
  args: string[];
  env: Record<string, string>;
}

function claudeLaunch(
  arm: X8Arm,
  actor: Actor,
  roles: readonly Role[],
  plan: ServerPlan,
  dir: string,
  home: string,
  baseUrl: string,
  label: SessionRaw['label'],
): Launch {
  const servers: Record<string, unknown> = {};
  if (!isArmDelegated(arm)) {
    for (const role of roles) {
      const cmd = roleServerCommand(plan, role, `role${role}`);
      servers[serverKey(role)] = { command: cmd[0], args: cmd.slice(1) };
    }
  }
  const mcpPath = path.join(dir, 'mcp.json');
  fs.writeFileSync(mcpPath, JSON.stringify({ mcpServers: servers }));
  const args = [
    '-p',
    actorPrompt(actor),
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
  if (isArmDelegated(arm)) {
    const agents: Record<string, unknown> = {};
    for (const role of ['A', 'B'] as const) {
      const cmd = roleServerCommand(plan, role, `child${role}`);
      agents[childAgentName(role)] = {
        description: `ea-x8 child ${role}`,
        prompt: `You are ea-x8 child ${role}.`,
        mcpServers: [{ [serverKey(role)]: { command: cmd[0], args: cmd.slice(1) } }],
      };
    }
    const agentsPath = path.join(dir, 'agents.json');
    fs.writeFileSync(agentsPath, JSON.stringify(agents));
    args.push('--agents', agentsPath);
  }
  return {
    label,
    args,
    env: baseEnv(home, {
      ANTHROPIC_BASE_URL: baseUrl,
      ANTHROPIC_API_KEY: 'sk-mock-not-used',
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      DISABLE_AUTOUPDATER: '1',
    }),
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
  actor: Actor,
  roles: readonly Role[],
  plan: ServerPlan,
  dir: string,
  home: string,
  openAiBaseUrl: string,
  label: SessionRaw['label'],
): Launch {
  const codexHome = path.join(dir, 'codex-home');
  fs.mkdirSync(codexHome, { recursive: true });
  const servers = roles
    .map((role) => tomlServer(serverKey(role), roleServerCommand(plan, role, `role${role}`)))
    .join('\n');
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
    label,
    args: [
      'exec',
      '--json',
      '--skip-git-repo-check',
      '-c',
      'analytics.enabled=false',
      actorPrompt(actor),
    ],
    env: baseEnv(home, { CODEX_HOME: codexHome }),
  };
}

function geminiLaunch(
  arm: X8Arm,
  actor: Actor,
  roles: readonly Role[],
  plan: ServerPlan,
  home: string,
  baseUrl: string,
  label: SessionRaw['label'],
): Launch {
  const geminiDir = path.join(home, '.gemini');
  fs.mkdirSync(path.join(geminiDir, 'agents'), { recursive: true });
  const servers: Record<string, unknown> = {};
  if (!isArmDelegated(arm)) {
    for (const role of roles) {
      const cmd = roleServerCommand(plan, role, `role${role}`);
      servers[serverKey(role)] = { command: cmd[0], args: cmd.slice(1), trust: true };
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
  if (isArmDelegated(arm)) {
    for (const role of ['A', 'B'] as const) {
      const cmd = roleServerCommand(plan, role, `child${role}`);
      const yamlArgs = cmd
        .slice(1)
        .map((item) => `      - ${JSON.stringify(item)}`)
        .join('\n');
      fs.writeFileSync(
        path.join(geminiDir, 'agents', `${childAgentName(role)}.md`),
        `---
name: ${childAgentName(role)}
description: ea-x8 child ${role}
mcp_servers:
  ${serverKey(role)}:
    command: ${JSON.stringify(cmd[0])}
    args:
${yamlArgs}
    trust: true
---
You are ea-x8 child ${role}.
`,
      );
    }
  }
  return {
    label,
    args: [
      '-p',
      actorPrompt(actor),
      '-m',
      'gemini-2.5-flash',
      '--output-format',
      'stream-json',
      '--skip-trust',
      '--yolo',
    ],
    env: baseEnv(home, {
      GEMINI_API_KEY: 'mock-key',
      GOOGLE_GEMINI_BASE_URL: baseUrl,
      GEMINI_CLI_TRUST_WORKSPACE: 'true',
    }),
  };
}

interface SessionSpec {
  label: SessionRaw['label'];
  actor: Actor;
  roles: Role[];
}

export function sessionsFor(arm: X8Arm): SessionSpec[] {
  if (arm === 'arm3-separate-standalone-sessions') {
    return [
      { label: 'session-A', actor: 'SESSION-A', roles: ['A'] },
      { label: 'session-B', actor: 'SESSION-B', roles: ['B'] },
    ];
  }
  if (isArmDelegated(arm)) return [{ label: 'main', actor: 'PARENT', roles: ['A', 'B'] }];
  return [{ label: 'main', actor: 'SOLO', roles: ['A', 'B'] }];
}

function runSession(
  binary: string,
  launch: Launch,
  cwd: string,
  t0: number,
  onStdout: (text: string) => void,
): Promise<SessionRaw> {
  const startMs = Date.now() - t0;
  const child = spawn(binary, launch.args, {
    cwd,
    env: launch.env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk: Buffer) => {
    stdout += chunk.toString('utf8');
    onStdout(stdout);
  });
  child.stderr.on('data', (chunk: Buffer) => {
    stderr = (stderr + chunk.toString('utf8')).slice(-8000);
  });
  let timedOut = false;
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
    }, UNIT_TIMEOUT_MS);
    child.on('error', () => {
      clearTimeout(timer);
      resolve({
        label: launch.label,
        startMs,
        endMs: Date.now() - t0,
        exitCode: null,
        signal: null,
        timedOut,
        stdout,
        stderrTail: stderr.slice(-4000),
      });
    });
    child.on('exit', (code, signal) => {
      clearTimeout(timer);
      resolve({
        label: launch.label,
        startMs,
        endMs: Date.now() - t0,
        exitCode: code,
        signal,
        timedOut,
        stdout,
        stderrTail: stderr.slice(-4000),
      });
    });
  });
}

function readWireTapLogs(logDir: string): Array<{ file: string; text: string }> {
  if (!fs.existsSync(logDir)) return [];
  return fs
    .readdirSync(logDir)
    .filter((name) => name.startsWith('wiretap-') && name.endsWith('.jsonl'))
    .sort()
    .map((name) => ({ file: name, text: fs.readFileSync(path.join(logDir, name), 'utf8') }));
}

function countWorktrees(work: string): number {
  const dir = path.join(work, '.claude', 'worktrees');
  return fs.existsSync(dir) ? fs.readdirSync(dir).length : 0;
}

export async function runUnit(
  repoRoot: string,
  install: HostInstall,
  serverEntry: string,
  arm: X8Arm,
  rep: number,
): Promise<UnitRaw> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `eax8-${install.host}-`));
  const fixture = makeFixture(root);
  const logs = path.join(root, 'logs');
  fs.mkdirSync(logs, { recursive: true });
  const recorder = arm === 'arm5-native-delegation-with-monitoring';
  const plan: ServerPlan = { serverEntry, repoRoot, paths: fixture.paths, logs, recorder };
  const requests: RequestCapture[] = [];
  const t0 = Date.now();
  const model = new ScriptedModelServer({
    script: makeScript(install.host, arm, fixture.paths),
    onRawRequest: (seq, urlPath, body) => {
      const wire: WireKind = urlPath.includes('/responses')
        ? 'openai-responses'
        : urlPath.includes('/v1/messages')
          ? 'anthropic-messages'
          : 'gemini-generate';
      const record = body as Record<string, unknown>;
      const view = extractRequestView(wire, record);
      notifyModelRequest('x8', wire, view);
      requests.push({
        seq,
        wire,
        actor: actorFromUserTexts(view.userTexts),
        atMs: Date.now() - t0,
        offeredTools: view.offeredTools,
        exchanges: toolExchanges(wire, record),
      });
    },
  });
  const { baseUrl, openAiBaseUrl } = await model.start();
  const launches = sessionsFor(arm).map((spec) => {
    const dir = path.join(root, spec.label);
    const home = path.join(dir, 'home');
    fs.mkdirSync(home, { recursive: true });
    if (install.host === 'claude') {
      return claudeLaunch(arm, spec.actor, spec.roles, plan, dir, home, baseUrl, spec.label);
    }
    if (install.host === 'codex') {
      return codexLaunch(spec.actor, spec.roles, plan, dir, home, openAiBaseUrl, spec.label);
    }
    return geminiLaunch(arm, spec.actor, spec.roles, plan, home, baseUrl, spec.label);
  });

  const monitor = newLiveMonitorState();
  let latestStdout = '';
  let livePasses = 0;
  const pass = (): void => {
    livePasses += 1;
    liveMonitorPass(monitor, {
      host: install.host,
      logs: readWireTapLogs(logs),
      hostStdout: latestStdout,
      paths: fixture.paths,
      nowWallMs: Date.now(),
    });
  };
  const timer = recorder ? setInterval(pass, MONITOR_INTERVAL_MS) : null;
  // Claude removes an unchanged worktree when its child ends, so watch while the session runs.
  let worktreesSeen = 0;
  const worktreeTimer = setInterval(() => {
    worktreesSeen = Math.max(worktreesSeen, countWorktrees(fixture.work));
  }, MONITOR_INTERVAL_MS);

  const startedAtIso = new Date().toISOString();
  const sessions = await Promise.all(
    launches.map((launch) =>
      runSession(install.binary, launch, fixture.work, t0, (text) => {
        latestStdout = text;
      }),
    ),
  );
  await new Promise((resolve) => setTimeout(resolve, 500));
  clearInterval(worktreeTimer);
  if (timer !== null) {
    clearInterval(timer);
    pass();
  }
  await model.close();
  return {
    host: install.host,
    version: install.version,
    arm,
    rep,
    startedAtIso,
    durationMs: Date.now() - t0,
    sessions,
    requests,
    fixture,
    worktreesCreated: Math.max(worktreesSeen, countWorktrees(fixture.work)),
    wireTapLogs: readWireTapLogs(logs),
    liveFlags: monitor.flags,
    livePasses,
    redact: [
      [fixture.work, '<work>'],
      [root, '<unit>'],
      [repoRoot, '<repo>'],
      [os.homedir(), '<home>'],
      [os.tmpdir(), '<tmp>'],
    ],
  };
}
