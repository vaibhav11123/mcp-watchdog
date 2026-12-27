import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { CliIo } from '../../../src/cli/commands/types';
import { EXIT, OUTCOME_EXIT, resolvePointer, type CliDocument } from '../../../src/cli/contract';
import { runCli } from '../../../src/cli/main';

const echo = path.join(process.cwd(), 'mcp-watchdog-test', 'fixtures', 'echo-server.js');
const SECRET_ENV = 'multihost-env-secret-value';
const SECRET_HEADER = 'multihost-header-secret-value';

let root: string;
let home: string;
let cwd: string;
let out: string;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-cli-multihost-'));
  home = path.join(root, 'home');
  cwd = path.join(root, 'proj');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(cwd, { recursive: true });
  out = '';
});
afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

function write(base: string, rel: string, value: unknown): string {
  const file = path.join(base, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value));
  return file;
}

const echoServer = (tag: string) => ({
  command: process.execPath,
  args: [echo, `--tag=${tag}`],
  env: { API_KEY: SECRET_ENV },
});

async function run(argv: string[]) {
  out = '';
  const io: Partial<CliIo> = {
    stdout: (t) => {
      out += t;
    },
    stderr: () => {},
    stdoutIsTTY: false,
    stdinIsTTY: false,
    ask: async () => {
      throw new Error('no terminal in this test');
    },
    env: { PATH: process.env.PATH, MCP_WATCHDOG_INVOCATION: 'mcp-watchdog' },
    home,
    processCwd: cwd,
  };
  const code = await runCli([...argv, '--cwd', cwd], io);
  const doc = JSON.parse(out.trim()) as CliDocument;
  expect(doc.exitCode).toBe(code);
  expect(OUTCOME_EXIT[doc.outcome]).toBe(code);
  for (const f of doc.findings) {
    for (const ptr of f.evidence) expect(resolvePointer(doc, ptr), `${f.id} ${ptr}`).toBeDefined();
  }
  expect(out).not.toContain(SECRET_ENV);
  expect(out).not.toContain(SECRET_HEADER);
  return { code, doc };
}

type Server = { name: string; state: string; origin?: Record<string, unknown> };

describe('doctor --host', () => {
  it('auto checks every host with a config and reports the layer that won', async () => {
    write(home, '.cursor/mcp.json', { mcpServers: { tools: echoServer('cursor-user') } });
    write(cwd, '.cursor/mcp.json', { mcpServers: { tools: echoServer('cursor-project') } });
    write(home, '.gemini/settings.json', { mcpServers: { gem: echoServer('gemini') } });
    const { code, doc } = await run(['doctor', '--approve', 'all']);
    expect(code).toBe(EXIT.ok);
    expect(doc.host).toBe('auto');
    expect(doc.hosts).toEqual(['cursor', 'gemini']);
    const servers = doc.servers as Server[];
    const tools = servers.find((s) => s.name === 'tools')!;
    expect(tools.state).toBe('healthy');
    expect(tools.origin).toMatchObject({
      host: 'cursor',
      layer: 'project',
      path: path.join(cwd, '.cursor', 'mcp.json'),
      shadowed: [{ host: 'cursor', layer: 'user', path: path.join(home, '.cursor', 'mcp.json') }],
    });
    const layer = doc.findings.find((f) => f.id === 'layer:tools')!;
    expect(layer.statement).toContain('overriding Cursor ~/.cursor/mcp.json');
    expect(doc.checked).toContain('Cursor and Gemini CLI config');
    expect(doc.findings.find((f) => f.id === 'host-session')!.subject).toBe(
      'Cursor and Gemini CLI session',
    );
  }, 30_000);

  it('a single host reads only that host and keeps the legacy host key', async () => {
    write(home, '.cursor/mcp.json', { mcpServers: { c: echoServer('c') } });
    write(
      home,
      '.codex/config.toml',
      `[mcp_servers.x]\ncommand = "${'node'}"\nargs = ["-e", "1"]\n`,
    );
    const { code, doc } = await run(['doctor', '--host', 'cursor', '--approve', 'all']);
    expect(code).toBe(EXIT.ok);
    expect(doc.host).toBe('cursor');
    expect((doc.servers as Server[]).map((s) => s.name)).toEqual(['c']);
  }, 30_000);

  it('a host with no config fails (1) and says where Watchdog looked', async () => {
    const { code, doc } = await run(['doctor', '--host', 'codex']);
    expect(code).toBe(EXIT.failing);
    expect(doc.summary).toContain('No Codex CLI MCP config found');
    expect(doc.summary).toContain('~/.codex/config.toml');
    expect(doc.searched).toEqual([
      path.join(home, '.codex', 'config.toml'),
      path.join(cwd, '.codex', 'config.toml'),
    ]);
  });

  it('auto with no config anywhere fails (1) and names every host', async () => {
    const { code, doc } = await run(['doctor']);
    expect(code).toBe(EXIT.failing);
    expect(doc.summary).toBe(
      'No MCP config found for Cursor, VS Code, Windsurf, Claude Code, Claude Desktop, Codex CLI and Gemini CLI.',
    );
  });

  it('an unreadable config is a failing finding with its line, even when every probe passes', async () => {
    write(
      home,
      '.cursor/mcp.json',
      `{\n  "mcpServers": {\n    "a": { "env": { "K": "${SECRET_ENV}" } \n`,
    );
    write(cwd, '.mcp.json', { mcpServers: { ok: echoServer('ok') } });
    const { code, doc } = await run(['doctor', '--approve', 'all']);
    expect(code).toBe(EXIT.failing);
    const bad = doc.findings.find((f) => f.id.startsWith('config:unreadable:'))!;
    expect(bad).toMatchObject({ severity: 'fail', source: 'config_files' });
    expect(bad.statement).toMatch(/~\/\.cursor\/mcp\.json is not valid JSON or TOML \(line \d+/);
    expect((doc.servers as Server[]).map((s) => [s.name, s.state])).toEqual([['ok', 'healthy']]);
  }, 30_000);

  it('host-disabled servers are listed, not started; loader warnings become findings', async () => {
    write(
      home,
      '.codex/config.toml',
      '[mcp_servers.off]\ncommand = "node"\nenabled = false\n' +
        '[mcp_servers.remote]\nurl = "https://127.0.0.1:9/mcp"\nbearer_token_env_var = "NOT_SET_HERE"\n',
    );
    const { code, doc } = await run(['doctor', '--host', 'codex']);
    expect(code).toBe(EXIT.approvalRequired);
    expect((doc.approval.items ?? []).map((i) => i.name)).toEqual(['remote']);
    const config = doc.config as { skipped: unknown[]; warnings: unknown[] };
    expect(config.skipped).toEqual([
      expect.objectContaining({ name: 'off', host: 'codex', reason: 'disabled_in_host' }),
    ]);
    const warn = doc.findings.find(
      (f) => f.id === 'config:warning:remote:missing_env:NOT_SET_HERE',
    )!;
    expect(warn).toMatchObject({ severity: 'warn' });
    expect(warn.statement).toContain('NOT_SET_HERE');
  });

  it('differing definitions of one name are checked per host; fix is offered for Claude Code only', async () => {
    const broken = { command: process.execPath, args: ['-e', 'process.exit(3)'] };
    write(home, '.cursor/mcp.json', {
      mcpServers: {
        db: broken,
        remote: { url: 'https://x.example.com/mcp', headers: { A: SECRET_HEADER } },
      },
    });
    write(cwd, '.mcp.json', { mcpServers: { db: { ...broken, args: ['-e', 'process.exit(4)'] } } });
    const { code, doc } = await run(['doctor', '--approve', 'db@cursor,db@claude-code']);
    expect(code).toBe(EXIT.failing);
    expect((doc.servers as Server[]).map((s) => s.name).sort()).toEqual([
      'db@claude-code',
      'db@cursor',
    ]);
    expect(doc.nextAction!.command).toBe('mcp-watchdog fix --approve db');
  }, 30_000);

  it('a Claude Code url entry without type fails as Claude Code refuses it, and is not started', async () => {
    write(cwd, '.mcp.json', {
      mcpServers: {
        remote: { url: 'https://remote.example.com/mcp', headers: { A: SECRET_HEADER } },
        ok: echoServer('ok'),
      },
    });
    const { code, doc } = await run(['doctor', '--approve', 'all']);
    expect(code).toBe(EXIT.failing);
    expect((doc.servers as Server[]).map((s) => [s.name, s.state])).toEqual([['ok', 'healthy']]);
    const rejected = doc.findings.find((f) => f.id === 'config:rejected:claude-code:remote')!;
    expect(rejected).toMatchObject({ severity: 'fail', subject: 'remote', source: 'config_files' });
    expect(rejected.statement).toBe(
      'Claude Code refuses remote in ./.mcp.json: it has a "url" but no "type". Add "type": "http" (or "sse") to the entry. Watchdog did not check it, because Claude Code would not start it.',
    );
    expect(doc.config).toMatchObject({
      skipped: [{ name: 'remote', reason: 'rejected_by_host', detail: 'missing_type' }],
    });
  }, 30_000);

  it('a refused entry alone fails without asking to start anything', async () => {
    write(cwd, '.mcp.json', { mcpServers: { remote: { url: 'https://remote.example.com/mcp' } } });
    const { code, doc } = await run(['doctor']);
    expect(code).toBe(EXIT.failing);
    expect(doc.approval.required).toBe(false);
    expect(doc.findings.map((f) => f.id)).toContain('config:rejected:claude-code:remote');
  });

  it('--approve takes a plain name or <name>@<host> when it names one server', async () => {
    write(home, '.cursor/mcp.json', { mcpServers: { tools: echoServer('t') } });
    write(cwd, '.mcp.json', { mcpServers: { tools: echoServer('t'), db: echoServer('db1') } });
    write(home, '.gemini/settings.json', { mcpServers: { db: echoServer('db2') } });
    const byHost = await run(['doctor', '--approve', 'tools@cursor,db@gemini']);
    expect(byHost.code).toBe(EXIT.ok);
    expect((byHost.doc.servers as Server[]).map((s) => [s.name, s.state]).sort()).toEqual([
      ['db@gemini', 'healthy'],
      ['tools', 'healthy'],
    ]);
    expect(byHost.doc.skipped).toEqual([{ name: 'db@claude-code', reason: 'not_approved' }]);
    const ambiguous = await run(['doctor', '--approve', 'db']);
    expect(ambiguous.code).toBe(EXIT.usage);
    expect(ambiguous.doc.summary).toContain('db@claude-code, db@gemini');
  }, 30_000);

  it('fix for another host says it cannot edit that config and names the file', async () => {
    write(home, '.cursor/mcp.json', { mcpServers: { a: echoServer('a') } });
    const { code, doc } = await run(['fix', '--host', 'cursor']);
    expect(code).toBe(EXIT.usage);
    expect(doc.summary).toBe(
      "fix edits Claude Code configs only; Watchdog cannot edit Cursor's config. Edit ~/.cursor/mcp.json yourself; doctor --host cursor names what to change.",
    );
    expect(doc.nextAction!.command).toBe('mcp-watchdog doctor --host cursor');
  });

  it("fix for a server only another host configures names that host's file", async () => {
    write(home, '.codex/config.toml', '[mcp_servers.search]\ncommand = "node"\n');
    write(cwd, '.mcp.json', { mcpServers: { a: echoServer('a') } });
    const { code, doc } = await run(['fix', '--approve', 'search']);
    expect(code).toBe(EXIT.usage);
    expect(doc.summary).toBe(
      "fix edits Claude Code configs only; Watchdog cannot edit Codex CLI's config, where search is defined. Edit ~/.codex/config.toml yourself; doctor --host codex names what to change.",
    );
    expect(doc.nextAction!.command).toBe('mcp-watchdog doctor --host codex --approve search');
  });

  it('fix accepts the <name>@claude-code form doctor prints', async () => {
    write(cwd, '.mcp.json', { mcpServers: { a: echoServer('a') } });
    const { code, doc } = await run(['fix', '--approve', 'a@claude-code']);
    expect(code).toBe(EXIT.ok);
    expect(doc.summary).toContain('Nothing to fix');
  }, 30_000);
});
