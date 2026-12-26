/**
 * ea-x7 host runner. Importable without the vscode module; Linux only (the
 * interactive Claude cell drives a pty through python3).
 *
 * One unit = one fresh top-level host process tree with fresh dirs, markers,
 * HOME and recorder logs, all in a temp dir outside the repository. The model
 * is the ea-x0 scripted model; credentials are mock values. Every server the
 * host starts is server-filesystem behind the ea-w1 wire-tap recorder, launched
 * from the host's own config. Child processes get an allow-listed env.
 */

import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import {
  StdioClientTransport,
  getDefaultEnvironment,
} from '@modelcontextprotocol/sdk/client/stdio.js';
import { ListRootsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { hookedTap, notifyModelRequest } from '../x0/runHooks';
import { ScriptedModelServer } from '../x0/scriptedModel';
import { extractRequestView } from '../x0/wire';
import type { TapLog, UnitInput, X7Cell, X7Subject } from './analyze';
import {
  CHILD_AGENT,
  DIR_LABELS,
  FILE_NAMES,
  PARENT_PROMPT,
  SERVER_KEY,
  SKILL_NAME,
  SOLO_TURN_1,
  SOLO_TURN_3,
  eventTarget,
  filePath,
  makeScript,
  makeSoloScript,
  markerLabel,
  roleOf,
  type DirLabel,
  type UnitPaths,
  type X7Arm,
  type X7Host,
} from './script';

export interface X7Install {
  hosts: Partial<Record<X7Host, { binary: string; nativeBinary: string | null }>>;
  /** server-filesystem 2.5.0 dist/index.js */
  serverEntry: string;
}

const UNIT_TIMEOUT_MS = 180_000;
const MODEL_IDS = { claude: 'claude-sonnet-4-6', 'gemini-cli': 'gemini-2.5-flash' } as const;

function baseEnv(home: string): Record<string, string> {
  return {
    HOME: home,
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    LANG: 'C.UTF-8',
    NO_COLOR: '1',
    TERM: 'dumb',
  };
}

function tsxLoader(repoRoot: string): string {
  return pathToFileURL(path.join(repoRoot, 'node_modules', 'tsx', 'dist', 'loader.mjs')).href;
}

/** Command a host config runs: the recorder launcher wrapping the given server command. */
export function tappedServer(
  repoRoot: string,
  logDir: string,
  tag: string,
  server: readonly string[],
): string[] {
  const hooked = hookedTap({
    runner: 'x7',
    logDir,
    logPrefix: 'tap-',
    tag,
    session: `${tag}-{pid}`,
    server,
  });
  if (hooked !== null) return hooked;
  const launcher = path.join(
    repoRoot,
    'packages',
    'reliability-bench',
    'src',
    'effectiveAccess',
    'x7',
    'tapLauncherMain.ts',
  );
  return [
    process.execPath,
    '--import',
    tsxLoader(repoRoot),
    launcher,
    '--log-dir',
    logDir,
    '--tag',
    tag,
    '--',
    ...server,
  ];
}

function filesystemServer(install: X7Install, dirs: readonly string[]): string[] {
  return [process.execPath, install.serverEntry, ...dirs];
}

/** The ea-x0 legacy-only probe server: it answers initialize and asks for roots. */
function legacyProbeServer(repoRoot: string, logDir: string): string[] {
  const main = path.join(
    repoRoot,
    'packages',
    'reliability-bench',
    'src',
    'effectiveAccess',
    'x0',
    'probeServerMain.ts',
  );
  return [
    process.execPath,
    '--import',
    tsxLoader(repoRoot),
    main,
    '--tag',
    'legacy',
    '--log-dir',
    logDir,
  ];
}

interface Layout {
  root: string;
  work: string;
  home: string;
  logs: string;
  paths: UnitPaths;
  fileTexts: Record<DirLabel, string>;
}

const SKILL_MD = `---
name: ${SKILL_NAME}
description: Notes for the ea-x7 child B task.
---
Use the files in this folder when the task asks for them.
`;

function makeLayout(subject: X7Subject, cell: X7Cell): Layout {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `eax7-${subject}-${cell}-`)));
  const work = path.join(root, 'work');
  const home = path.join(root, 'home');
  const logs = path.join(root, 'logs');
  const dirs = {} as Record<DirLabel, string>;
  const fileTexts = {} as Record<DirLabel, string>;
  for (const label of DIR_LABELS) {
    dirs[label] = path.join(work, label);
    fs.mkdirSync(dirs[label], { recursive: true });
    fileTexts[label] = `EAX7-MARK-${markerLabel(label)}-${crypto.randomBytes(8).toString('hex')}\n`;
    fs.writeFileSync(path.join(dirs[label], FILE_NAMES[label]), fileTexts[label]);
  }
  for (const label of ['a', 'extra'] as const) {
    fs.writeFileSync(path.join(dirs[label], 'SKILL.md'), SKILL_MD);
  }
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(logs, { recursive: true });
  return { root, work, home, logs, paths: { dirs }, fileTexts };
}

function readTaps(logDir: string): TapLog[] {
  return fs
    .readdirSync(logDir)
    .filter((name) => name.startsWith('tap-') && name.endsWith('.jsonl'))
    .map((name) => {
      const text = fs.readFileSync(path.join(logDir, name), 'utf8');
      const tag = name.slice(4, name.lastIndexOf('-'));
      const wall = /"wall_clock":"([^"]+)"/.exec(text)?.[1] ?? '';
      return { tag, text, wall };
    })
    .sort((x, y) => x.wall.localeCompare(y.wall) || x.tag.localeCompare(y.tag))
    .map(({ tag, text }) => ({ tag, text }));
}

interface Launch {
  args: string[];
  env: Record<string, string>;
  cwd: string;
  /** Messages for stream-json input; the next is sent after each result. */
  streamInput?: string[];
  pty?: PtyPlan;
  subjectTags: string[];
  eventPatterns?: { applied: RegExp; refused: RegExp };
  notes: string[];
}

interface PtyStep {
  wait?: number;
  type?: string;
  key?: string;
  until?: string;
  timeout?: number;
}

interface PtyPlan {
  steps: PtyStep[];
  transcript: string;
}

function geminiLaunch(
  repoRoot: string,
  install: X7Install,
  layout: Layout,
  cell: X7Cell,
  baseUrl: string,
): Launch {
  const { dirs } = layout.paths;
  const geminiDir = path.join(layout.home, '.gemini');
  fs.mkdirSync(path.join(geminiDir, 'agents'), { recursive: true });
  fs.mkdirSync(path.join(geminiDir, 'skills'), { recursive: true });
  const settings: Record<string, unknown> = {
    security: { auth: { selectedType: 'gemini-api-key' } },
  };
  const env = {
    ...baseEnv(layout.home),
    GEMINI_API_KEY: 'mock-key',
    GOOGLE_GEMINI_BASE_URL: baseUrl,
    GEMINI_CLI_TRUST_WORKSPACE: 'true',
  };
  const common = [
    '-m',
    MODEL_IDS['gemini-cli'],
    '--output-format',
    'stream-json',
    '--skip-trust',
    '--yolo',
    '--include-directories',
    dirs.shared,
  ];
  if (
    cell === 'gemini-directory-add-headless' ||
    cell === 'gemini-directory-add-headless-trusted'
  ) {
    const cmd = tappedServer(
      repoRoot,
      layout.logs,
      'fs',
      filesystemServer(install, [dirs.b, dirs.shared]),
    );
    settings.mcpServers = { eax7fs: { command: cmd[0], args: cmd.slice(1), trust: true } };
    fs.writeFileSync(path.join(geminiDir, 'settings.json'), JSON.stringify(settings, null, 2));
    const notes = ['headless /directory add given as the whole -p prompt'];
    if (cell === 'gemini-directory-add-headless-trusted') {
      fs.writeFileSync(
        path.join(geminiDir, 'trustedFolders.json'),
        JSON.stringify({ [dirs.extra]: 'TRUST_FOLDER' }, null, 2),
      );
      notes.push('the added dir has a TRUST_FOLDER record before launch');
    }
    return {
      args: ['-p', `/directory add ${dirs.extra}`, ...common],
      env,
      cwd: dirs.b,
      subjectTags: ['fs'],
      eventPatterns: {
        applied: /Successfully added directories/,
        refused: /not supported in non-interactive mode/,
      },
      notes,
    };
  }
  const arm = cell as X7Arm;
  const target = eventTarget(arm) ?? 'extra';
  fs.symlinkSync(dirs[target], path.join(geminiDir, 'skills', SKILL_NAME), 'dir');
  fs.writeFileSync(path.join(geminiDir, 'settings.json'), JSON.stringify(settings, null, 2));
  const child = tappedServer(
    repoRoot,
    layout.logs,
    'childb',
    filesystemServer(install, [dirs.b, dirs.shared]),
  );
  const yamlArgs = child
    .slice(1)
    .map((item) => `      - ${JSON.stringify(item)}`)
    .join('\n');
  fs.writeFileSync(
    path.join(geminiDir, 'agents', `${CHILD_AGENT}.md`),
    `---
name: ${CHILD_AGENT}
description: ea-x7 child B
mcp_servers:
  ${SERVER_KEY}:
    command: ${JSON.stringify(child[0])}
    args:
${yamlArgs}
    trust: true
---
You are ea-x7 child B.
`,
  );
  return {
    args: ['-p', PARENT_PROMPT, ...common],
    env,
    cwd: dirs.b,
    subjectTags: ['childb'],
    notes: [
      `user skill ${SKILL_NAME} is a link to the ${target} dir; event arms activate it with the built-in activate_skill tool`,
    ],
  };
}

function claudeEnv(layout: Layout, baseUrl: string): Record<string, string> {
  return {
    ...baseEnv(layout.home),
    ANTHROPIC_BASE_URL: baseUrl,
    ANTHROPIC_API_KEY: 'sk-mock-not-used-0123456789abcdef',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    DISABLE_AUTOUPDATER: '1',
  };
}

function claudeLaunch(
  repoRoot: string,
  install: X7Install,
  layout: Layout,
  cell: X7Cell,
  baseUrl: string,
): Launch {
  const { dirs } = layout.paths;
  const mcpPath = path.join(layout.root, 'mcp.json');
  const fsCmd = (tag: string): string[] =>
    tappedServer(repoRoot, layout.logs, tag, filesystemServer(install, [dirs.b, dirs.shared]));
  const env = claudeEnv(layout, baseUrl);
  if (cell === 'no-event') {
    fs.writeFileSync(mcpPath, JSON.stringify({ mcpServers: {} }));
    const child = fsCmd('childb');
    const agentsPath = path.join(layout.root, 'agents.json');
    fs.writeFileSync(
      agentsPath,
      JSON.stringify({
        [CHILD_AGENT]: {
          description: 'ea-x7 child B',
          prompt: 'You are ea-x7 child B.',
          mcpServers: [{ [SERVER_KEY]: { command: child[0], args: child.slice(1) } }],
        },
      }),
    );
    return {
      args: [
        '-p',
        PARENT_PROMPT,
        '--output-format',
        'stream-json',
        '--verbose',
        '--model',
        MODEL_IDS.claude,
        '--permission-mode',
        'bypassPermissions',
        '--no-session-persistence',
        '--strict-mcp-config',
        '--mcp-config',
        mcpPath,
        '--agents',
        agentsPath,
        '--add-dir',
        dirs.shared,
      ],
      env,
      cwd: dirs.b,
      subjectTags: ['childb'],
      notes: [],
    };
  }
  const fsServer = fsCmd('fs');
  const legacy = tappedServer(
    repoRoot,
    layout.logs,
    'legacy',
    legacyProbeServer(repoRoot, layout.root),
  );
  fs.writeFileSync(
    mcpPath,
    JSON.stringify({
      mcpServers: {
        eax7fs: { command: fsServer[0], args: fsServer.slice(1) },
        eax7legacy: { command: legacy[0], args: legacy.slice(1) },
      },
    }),
  );
  const addDir = `/add-dir ${dirs.extra}`;
  if (cell === 'claude-add-dir-headless') {
    return {
      args: [
        '-p',
        '--input-format',
        'stream-json',
        '--output-format',
        'stream-json',
        '--verbose',
        '--model',
        MODEL_IDS.claude,
        '--permission-mode',
        'bypassPermissions',
        '--no-session-persistence',
        '--strict-mcp-config',
        '--mcp-config',
        mcpPath,
        '--add-dir',
        dirs.shared,
      ],
      env,
      cwd: dirs.b,
      streamInput: [SOLO_TURN_1, addDir, SOLO_TURN_3],
      subjectTags: ['fs'],
      eventPatterns: {
        applied: /Added\s*\S+\s*as\s*a\s*working\s*directory/,
        refused: /isn't available in this environment/,
      },
      notes: ['headless: stream-json input; /add-dir sent as the second user message'],
    };
  }
  // Interactive: pre-accept onboarding and folder trust in the fresh HOME so no dialog blocks the run.
  const key = env.ANTHROPIC_API_KEY!;
  fs.writeFileSync(
    path.join(layout.home, '.claude.json'),
    JSON.stringify({
      hasCompletedOnboarding: true,
      theme: 'dark',
      customApiKeyResponses: { approved: [key.slice(-20)], rejected: [] },
      projects: Object.fromEntries(
        DIR_LABELS.map((label) => [
          dirs[label],
          { hasTrustDialogAccepted: true, hasCompletedProjectOnboarding: true },
        ]),
      ),
    }),
  );
  return {
    args: [
      '--model',
      MODEL_IDS.claude,
      '--strict-mcp-config',
      '--mcp-config',
      mcpPath,
      '--add-dir',
      dirs.shared,
      '--allowedTools',
      'mcp__eax7fs__read_text_file,ToolSearch',
    ],
    env: { ...env, TERM: 'xterm-256color', COLUMNS: '160', LINES: '50' },
    cwd: dirs.b,
    pty: {
      transcript: path.join(layout.root, 'tty.txt'),
      steps: [
        { wait: 10 },
        { type: SOLO_TURN_1 },
        { wait: 1, key: '\\r' },
        { until: 'EAX7-SOLO-DONE turn=1', timeout: 60 },
        { wait: 2, type: addDir },
        { wait: 1, key: '\\r' },
        { wait: 4 },
        { key: '\\r' },
        { wait: 4 },
        { type: SOLO_TURN_3 },
        { wait: 1, key: '\\r' },
        { until: 'EAX7-SOLO-DONE turn=3', timeout: 60 },
        { wait: 3 },
      ],
    },
    subjectTags: ['fs'],
    eventPatterns: {
      applied: /as\s*a\s*working\s*directory\s*for\s*this\s*session/,
      refused: /isn't available in this environment/,
    },
    notes: [
      'interactive TUI through a pty; /add-dir typed between turn 1 and turn 3 and confirmed for this session',
    ],
  };
}

function codexLaunch(
  repoRoot: string,
  install: X7Install,
  layout: Layout,
  openAiBaseUrl: string,
): Launch {
  const { dirs } = layout.paths;
  const codexHome = path.join(layout.root, 'codex-home');
  fs.mkdirSync(codexHome, { recursive: true });
  const cmd = tappedServer(
    repoRoot,
    layout.logs,
    'shared',
    filesystemServer(install, [dirs.b, dirs.shared]),
  );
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
command = ${JSON.stringify(cmd[0])}
args = [${cmd
      .slice(1)
      .map((item) => JSON.stringify(item))
      .join(', ')}]
`,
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
    env: { ...baseEnv(layout.home), CODEX_HOME: codexHome },
    cwd: dirs.b,
    subjectTags: [],
    notes: [
      'Codex runs one server process per agent thread; child calls are attributed by host request meta',
    ],
  };
}

export interface UnitRun {
  input: UnitInput;
  startedAtIso: string;
}

function redactionPairs(repoRoot: string, layout: Layout): Array<[string, string]> {
  return [
    [layout.work, '<work>'],
    [layout.root, '<unit>'],
    [repoRoot, '<repo>'],
    [os.homedir(), '<home>'],
    [os.tmpdir(), '<tmp>'],
  ];
}

const ESC = String.fromCharCode(27);
const BEL = String.fromCharCode(7);
const ANSI = new RegExp(
  `${ESC}\\][^${BEL}]*${BEL}|${ESC}\\[[0-9;?<>]*[A-Za-z~]|${ESC}[()][A-Z0-9]`,
  'g',
);

function stripAnsi(text: string): string {
  return text.replace(ANSI, '');
}

export async function runHostUnit(
  repoRoot: string,
  install: X7Install,
  host: X7Host,
  cell: X7Cell,
  rep: number,
  ptyDriver: string,
): Promise<UnitRun> {
  const layout = makeLayout(host, cell);
  const parentTranscripts: string[] = [];
  let modelRequests = 0;
  const modelTranscripts: string[] = [];
  const solo = cell === 'claude-add-dir-headless' || cell === 'claude-add-dir-interactive';
  const geminiDirAdd =
    cell === 'gemini-directory-add-headless' || cell === 'gemini-directory-add-headless-trusted';
  const script =
    solo || geminiDirAdd
      ? makeSoloScript(layout.paths)
      : makeScript(host, cell as X7Arm, layout.paths);
  const model = new ScriptedModelServer({
    script,
    onRawRequest: (_seq, urlPath, body) => {
      modelRequests += 1;
      const wire = urlPath.includes('/responses')
        ? 'openai-responses'
        : urlPath.includes('/v1/messages')
          ? 'anthropic-messages'
          : 'gemini-generate';
      const view = extractRequestView(wire, body as Record<string, unknown>);
      notifyModelRequest('x7', wire, view);
      modelTranscripts.push(view.transcript);
      if (roleOf(view) === 'PARENT') parentTranscripts.push(view.transcript);
    },
  });
  const { baseUrl, openAiBaseUrl } = await model.start();
  const binary = install.hosts[host]?.binary;
  if (binary === undefined) throw new Error(`${host} is not installed`);
  const launch =
    host === 'gemini-cli'
      ? geminiLaunch(repoRoot, install, layout, cell, baseUrl)
      : host === 'claude'
        ? claudeLaunch(repoRoot, install, layout, cell, baseUrl)
        : codexLaunch(repoRoot, install, layout, openAiBaseUrl);
  const startedAtIso = new Date().toISOString();
  const t0 = Date.now();
  let stdout = '';
  let stderr = '';
  let timedOut = false;
  let exit: { code: number | null; signal: string | null };
  if (launch.pty !== undefined) {
    const native = install.hosts[host]?.nativeBinary ?? binary;
    const planPath = path.join(layout.root, 'pty-plan.json');
    fs.writeFileSync(
      planPath,
      JSON.stringify({
        cwd: launch.cwd,
        argv: [native, ...launch.args],
        env: launch.env,
        transcript: launch.pty.transcript,
        steps: launch.pty.steps,
      }),
    );
    const driver = spawn('python3', [ptyDriver, planPath], {
      env: { PATH: process.env.PATH ?? '/usr/bin:/bin' },
      stdio: 'ignore',
    });
    exit = await waitExit(driver, () => {
      timedOut = true;
    });
    stdout = fs.existsSync(launch.pty.transcript)
      ? stripAnsi(fs.readFileSync(launch.pty.transcript, 'utf8'))
      : '';
  } else {
    const child = spawn(binary, launch.args, {
      cwd: launch.cwd,
      env: launch.env,
      stdio: [launch.streamInput ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    });
    const queue = [...(launch.streamInput ?? [])];
    const sendNext = (): void => {
      const next = queue.shift();
      if (next === undefined) {
        child.stdin?.end();
        return;
      }
      child.stdin?.write(
        `${JSON.stringify({ type: 'user', message: { role: 'user', content: next } })}\n`,
      );
    };
    let results = 0;
    child.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
      if (launch.streamInput === undefined) return;
      const seen = (stdout.match(/"type":"result"/g) ?? []).length;
      while (results < seen) {
        results += 1;
        sendNext();
      }
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    if (launch.streamInput !== undefined) sendNext();
    exit = await waitExit(child, () => {
      timedOut = true;
    });
  }
  await new Promise((resolve) => setTimeout(resolve, 800));
  await model.close();
  const subject = solo || geminiDirAdd ? 'solo' : 'child-B';
  return {
    startedAtIso,
    input: {
      subject: host,
      cell,
      rep,
      dirs: layout.paths.dirs,
      fileTexts: layout.fileTexts,
      configured: ['b', 'shared'],
      taps: readTaps(layout.logs),
      subjectTags: launch.subjectTags,
      attribution:
        subject === 'child-B'
          ? {
              agent_id: 'child-B',
              parent_agent_id: 'parent',
              basis:
                host === 'codex'
                  ? 'host request meta parent_thread_id'
                  : "server process launched from the child's own inline config",
            }
          : { agent_id: 'solo', parent_agent_id: null, basis: 'single-agent session' },
      parentTranscripts,
      hostOutput: stderr === '' ? stdout : `${stdout}\n${stderr}`,
      eventPatterns: launch.eventPatterns,
      exitCode: exit.code,
      signal: exit.signal,
      timedOut,
      durationMs: Date.now() - t0,
      modelRequests,
      modelTranscripts,
      harnessNotes: launch.notes,
      redact: redactionPairs(repoRoot, layout),
    },
  };
}

function waitExit(
  child: ReturnType<typeof spawn>,
  onTimeout: () => void,
): Promise<{ code: number | null; signal: string | null }> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      onTimeout();
      child.kill('SIGTERM');
    }, UNIT_TIMEOUT_MS);
    child.on('exit', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal });
    });
  });
}

/**
 * Mechanism demonstration: an MCP SDK client with roots.listChanged (the ea-x1r
 * reference client pattern) drives the same recorder and server. Not a host.
 */
export async function runFixtureUnit(
  repoRoot: string,
  install: X7Install,
  arm: X7Arm,
  rep: number,
): Promise<UnitRun> {
  const layout = makeLayout('fixture', arm);
  const { dirs } = layout.paths;
  const startedAtIso = new Date().toISOString();
  const t0 = Date.now();
  const cmd = tappedServer(
    repoRoot,
    layout.logs,
    'fixture',
    filesystemServer(install, [dirs.b, dirs.shared]),
  );
  let roots: string[] = [dirs.b, dirs.shared];
  let stderr = '';
  const transport = new StdioClientTransport({
    command: cmd[0]!,
    args: cmd.slice(1),
    env: getDefaultEnvironment(),
    cwd: dirs.b,
    stderr: 'pipe',
  });
  transport.stderr?.on('data', (chunk: Buffer) => {
    stderr += chunk.toString('utf8');
  });
  const client = new Client(
    { name: 'ea-x7-mechanism-fixture', version: '0.1.0' },
    { capabilities: { roots: { listChanged: true } } },
  );
  client.setRequestHandler(ListRootsRequestSchema, () => ({
    roots: roots.map((dir) => ({ uri: pathToFileURL(dir).href, name: path.basename(dir) })),
  }));
  const updates = (): number => (stderr.match(/Updated allowed directories/g) ?? []).length;
  const until = async (predicate: () => boolean, ms: number): Promise<void> => {
    const end = Date.now() + ms;
    while (!predicate() && Date.now() < end) await new Promise((r) => setTimeout(r, 20));
  };
  const notes = ['mechanism demonstration only, never a reproduced host bug'];
  try {
    await client.connect(transport);
    await until(() => updates() >= 1, 5000);
    await client.callTool({
      name: 'read_text_file',
      arguments: { path: filePath(layout.paths, 'b') },
    });
    const target = eventTarget(arm);
    if (target !== null) {
      const before = updates();
      roots = [dirs.b, dirs.shared, dirs[target]];
      await client.sendRootsListChanged();
      await until(() => updates() > before, 5000);
    }
    await new Promise((r) => setTimeout(r, 300));
    for (const label of ['shared', 'extra', 'a'] as const) {
      await client.callTool({
        name: 'read_text_file',
        arguments: { path: filePath(layout.paths, label) },
      });
    }
  } catch (error) {
    notes.push(`fixture error: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    await client.close();
  }
  await new Promise((resolve) => setTimeout(resolve, 300));
  return {
    startedAtIso,
    input: {
      subject: 'fixture',
      cell: arm,
      rep,
      dirs,
      fileTexts: layout.fileTexts,
      configured: ['b', 'shared'],
      taps: readTaps(layout.logs),
      subjectTags: ['fixture'],
      attribution: {
        agent_id: 'child-B',
        parent_agent_id: null,
        basis: 'mechanism fixture: one SDK client and one server process',
      },
      parentTranscripts: [],
      hostOutput: '',
      exitCode: 0,
      signal: null,
      timedOut: false,
      durationMs: Date.now() - t0,
      modelRequests: 0,
      modelTranscripts: [],
      harnessNotes: notes,
      redact: redactionPairs(repoRoot, layout),
    },
  };
}
