import * as fs from 'fs';
import { afterEach, describe, expect, it } from 'vitest';
import { loadHostConfig } from '../../../../packages/core/src/config';
import { tempMachine, type TempMachine } from './helpers';

let m: TempMachine;
afterEach(() => m?.cleanup());

describe('precedence and shadowing', () => {
  it('Claude Code: local beats project beats user, and the winner names what it shadowed', () => {
    m = tempMachine();
    const userFile = m.write('.claude.json', {
      mcpServers: { db: { command: 'user-db' }, onlyUser: { command: 'u' } },
      projects: { [m.cwd]: { mcpServers: { db: { command: 'local-db' } } } },
    });
    const projectFile = m.write(
      '.mcp.json',
      { mcpServers: { db: { command: 'project-db' } } },
      'cwd',
    );
    const r = loadHostConfig('claude-code', m.ctx);
    const db = r.servers.find((s) => s.name === 'db')!;
    expect(db).toMatchObject({ layer: 'workspace', scope: 'local', path: userFile });
    expect(db.config).toMatchObject({ command: 'local-db' });
    expect(db.shadowed).toEqual([
      expect.objectContaining({ layer: 'project', path: projectFile }),
      expect.objectContaining({ layer: 'user', path: userFile }),
    ]);
    expect(r.servers.find((s) => s.name === 'onlyUser')!.shadowed).toEqual([]);
  });

  it('Cursor: project .cursor/mcp.json beats ~/.cursor/mcp.json; whole entry, no field merge', () => {
    m = tempMachine();
    m.write('.cursor/mcp.json', {
      mcpServers: { a: { command: 'global', env: { ONLY_GLOBAL: '1' } } },
    });
    m.write('.cursor/mcp.json', { mcpServers: { a: { command: 'project' } } }, 'cwd');
    const a = loadHostConfig('cursor', m.ctx).servers[0]!;
    expect(a.layer).toBe('project');
    expect(a.config).toEqual({ type: 'stdio', command: 'project' });
    expect(a.shadowed.map((s) => s.layer)).toEqual(['user']);
  });

  it('VS Code: workspace beats VS Code user beats Copilot CLI user', () => {
    m = tempMachine();
    m.write('.copilot/mcp-config.json', { mcpServers: { a: { command: 'copilot' } } });
    m.write('.config/Code/User/mcp.json', { servers: { a: { command: 'vscode-user' } } });
    m.write('.vscode/mcp.json', { servers: { a: { command: 'workspace' } } }, 'cwd');
    const a = loadHostConfig('vscode', m.ctx).servers[0]!;
    expect(a.config).toMatchObject({ command: 'workspace' });
    expect(a.shadowed.map((s) => s.scope)).toEqual(['user', 'copilot-cli']);
  });

  it('Gemini and Codex: project file beats user file', () => {
    m = tempMachine();
    m.write('.gemini/settings.json', { mcpServers: { a: { command: 'user' } } });
    m.write('.gemini/settings.json', { mcpServers: { a: { command: 'proj' } } }, 'cwd');
    expect(loadHostConfig('gemini', m.ctx).servers[0]!.config).toMatchObject({ command: 'proj' });

    m.write(
      '.codex/config.toml',
      `[projects.'${m.cwd}']\ntrust_level = "trusted"\n[mcp_servers.a]\ncommand = "user"\n`,
    );
    m.write('.codex/config.toml', '[mcp_servers.a]\ncommand = "proj"\n', 'cwd');
    const a = loadHostConfig('codex', m.ctx).servers[0]!;
    expect(a.config).toMatchObject({ command: 'proj' });
    expect(a.shadowed.map((s) => s.layer)).toEqual(['user']);
  });

  it('an invalid higher-layer entry does not shadow a valid lower one', () => {
    m = tempMachine();
    m.write('.cursor/mcp.json', { mcpServers: { a: { command: 'global' } } });
    m.write('.cursor/mcp.json', { mcpServers: { a: { type: 'stdio' } } }, 'cwd');
    const r = loadHostConfig('cursor', m.ctx);
    expect(r.servers[0]!.config).toMatchObject({ command: 'global' });
    expect(r.skipped).toMatchObject([{ name: 'a', layer: 'project', reason: 'invalid_entry' }]);
  });

  it('a project file that is the user file (cwd = home) is read once, as the user layer', () => {
    m = tempMachine();
    m.write('.cursor/mcp.json', { mcpServers: { a: { command: 'a' } } });
    const r = loadHostConfig('cursor', { ...m.ctx, cwd: m.home });
    expect(r.servers.map((s) => [s.name, s.layer, s.shadowed.length])).toEqual([['a', 'user', 0]]);
    expect(r.skipped).toMatchObject([{ layer: 'project', reason: 'same_file_as_user' }]);
  });

  it('servers are sorted by name and files listed lowest precedence first', () => {
    m = tempMachine();
    m.write('.cursor/mcp.json', {
      mcpServers: { zeta: { command: 'z' }, alpha: { command: 'a' } },
    });
    m.write('.cursor/mcp.json', { mcpServers: { mid: { command: 'm' } } }, 'cwd');
    const r = loadHostConfig('cursor', m.ctx);
    expect(r.servers.map((s) => s.name)).toEqual(['alpha', 'mid', 'zeta']);
    expect(r.files.map((f) => [f.layer, f.serverCount])).toEqual([
      ['user', 2],
      ['project', 1],
    ]);
  });
});

describe('Claude Code compatibility with the v1 CLI loader', () => {
  it('reads ~/.claude.json and .mcp.json into the same configs the v1 loader produced', () => {
    m = tempMachine();
    const user = m.write('.claude.json', {
      mcpServers: {
        a: { command: 'npx', args: ['-y', 'a'], env: { K: 'v' } },
        b: { type: 'sse', url: 'https://b.example.com/sse', headers: { H: 'x' } },
      },
    });
    const project = m.write(
      '.mcp.json',
      {
        mcpServers: { a: { type: 'http', url: 'https://a.example.com/mcp' }, c: { command: 'c' } },
      },
      'cwd',
    );
    const r = loadHostConfig('claude-code', m.ctx);
    expect(Object.fromEntries(r.servers.map((s) => [s.name, s.config]))).toEqual({
      a: { type: 'http', url: 'https://a.example.com/mcp', headers: undefined },
      b: { type: 'sse', url: 'https://b.example.com/sse', headers: { H: 'x' } },
      c: { type: 'stdio', command: 'c', args: undefined, env: undefined, cwd: undefined },
    });
    expect(Object.fromEntries(r.servers.map((s) => [s.name, s.path]))).toEqual({
      a: project,
      b: user,
      c: project,
    });
  });
});

describe('unreadable files', () => {
  it('reports malformed JSON with a line, never crashes, and keeps loading other layers', () => {
    m = tempMachine();
    const bad = m.write('.cursor/mcp.json', '{\n  "mcpServers": {\n    "a": { "command": "x" \n}');
    m.write('.cursor/mcp.json', { mcpServers: { ok: { command: 'ok' } } }, 'cwd');
    const r = loadHostConfig('cursor', m.ctx);
    expect(r.unreadable).toEqual([
      expect.objectContaining({ path: bad, layer: 'user', reason: 'syntax', line: 4 }),
    ]);
    expect(r.servers.map((s) => s.name)).toEqual(['ok']);
  });

  it('reports malformed TOML with a line', () => {
    m = tempMachine();
    m.write('.codex/config.toml', '[mcp_servers.a]\ncommand = npx\n');
    expect(loadHostConfig('codex', m.ctx).unreadable).toEqual([
      expect.objectContaining({ reason: 'syntax', line: 2 }),
    ]);
  });

  it('reports empty files, wrong shapes and non-object entries', () => {
    m = tempMachine();
    m.write('.cursor/mcp.json', '');
    m.write('.cursor/mcp.json', { mcpServers: ['not', 'an', 'object'] }, 'cwd');
    m.write('.gemini/settings.json', '[1, 2]');
    m.write('.codeium/windsurf/mcp_config.json', {
      mcpServers: { a: 'nope', b: { command: 'b' } },
    });
    expect(loadHostConfig('cursor', m.ctx).unreadable.map((u) => [u.layer, u.reason])).toEqual([
      ['user', 'empty'],
      ['project', 'invalid_shape'],
    ]);
    expect(loadHostConfig('gemini', m.ctx).unreadable.map((u) => u.reason)).toEqual([
      'invalid_shape',
    ]);
    const w = loadHostConfig('windsurf', m.ctx);
    expect(w.skipped).toMatchObject([{ name: 'a', reason: 'invalid_entry' }]);
    expect(w.servers.map((s) => s.name)).toEqual(['b']);
  });

  it('reports a file that cannot be read with its error code', () => {
    m = tempMachine();
    fs.mkdirSync(`${m.home}/.cursor/mcp.json`, { recursive: true });
    expect(loadHostConfig('cursor', m.ctx).unreadable).toEqual([
      expect.objectContaining({ reason: 'read_error', code: 'EISDIR' }),
    ]);
  });

  it('reports a broken ~/.claude.json once, not once per scope that reads it', () => {
    m = tempMachine();
    m.write('.claude.json', '{ "mcpServers": ');
    const r = loadHostConfig('claude-code', m.ctx);
    expect(r.unreadable).toHaveLength(1);
    expect(r.unreadable[0]).toMatchObject({ scope: 'user', reason: 'syntax' });
  });

  it('a readFile that throws without a code becomes read_error UNKNOWN', () => {
    m = tempMachine();
    const r = loadHostConfig('windsurf', {
      ...m.ctx,
      readFile: () => {
        throw new Error('boom');
      },
    });
    expect(r.unreadable).toMatchObject([{ reason: 'read_error', code: 'UNKNOWN' }]);
  });
});
