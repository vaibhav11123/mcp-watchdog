import { afterEach, describe, expect, it } from 'vitest';
import { isCliHost, loadCliConfig, originText, resolveServerName } from '../../src/cli/hostConfig';
import { tempMachine, type TempMachine } from './core/config/helpers';

let m: TempMachine;
afterEach(() => m?.cleanup());

describe('loadCliConfig', () => {
  it('auto reads every host with a config file', () => {
    m = tempMachine();
    m.write('.cursor/mcp.json', { mcpServers: { a: { command: 'a' } } });
    m.write('.gemini/settings.json', { mcpServers: { g: { command: 'g' } } });
    const c = loadCliConfig('auto', m.ctx);
    expect(c.hosts).toEqual(['cursor', 'gemini']);
    expect(Object.keys(c.servers).sort()).toEqual(['a', 'g']);
    expect(c.origins.a![0]).toMatchObject({ host: 'cursor', layer: 'user' });
  });

  it('auto with only Claude Code configs reads Claude Code, project over user', () => {
    m = tempMachine();
    m.write('.claude.json', {
      mcpServers: {
        echo: { command: 'node', args: ['user-echo.js'] },
        shared: { command: 'node', args: ['from-user.js'] },
      },
    });
    m.write(
      '.mcp.json',
      { mcpServers: { shared: { command: 'node', args: ['from-project.js'] } } },
      'cwd',
    );
    const c = loadCliConfig('auto', m.ctx);
    expect(c.hosts).toEqual(['claude-code']);
    expect(Object.keys(c.servers).sort()).toEqual(['echo', 'shared']);
    expect(c.servers.shared).toMatchObject({
      type: 'stdio',
      command: 'node',
      args: ['from-project.js'],
    });
    expect(c.origins.shared![0]).toMatchObject({ layer: 'project', shadowed: [{ layer: 'user' }] });
  });

  it('one host reads only that host, even when it has no config', () => {
    m = tempMachine();
    m.write('.cursor/mcp.json', { mcpServers: { a: { command: 'a' } } });
    const c = loadCliConfig('codex', m.ctx);
    expect(c.hosts).toEqual(['codex']);
    expect(c.servers).toEqual({});
  });

  it('checks an identical cross-host definition once and a differing one per host', () => {
    m = tempMachine();
    m.write('.cursor/mcp.json', {
      mcpServers: { same: { command: 'npx', args: ['x'] }, diff: { command: 'one' } },
    });
    m.write(
      '.mcp.json',
      { mcpServers: { same: { command: 'npx', args: ['x'] }, diff: { command: 'two' } } },
      'cwd',
    );
    const c = loadCliConfig('auto', m.ctx);
    expect(Object.keys(c.servers).sort()).toEqual(['diff@claude-code', 'diff@cursor', 'same']);
    expect(c.origins.same!.map((o) => o.host)).toEqual(['cursor', 'claude-code']);
  });

  it('lists host-disabled servers without returning them for probing', () => {
    m = tempMachine();
    m.write('.codex/config.toml', '[mcp_servers.off]\ncommand = "x"\nenabled = false\n');
    const c = loadCliConfig('codex', m.ctx);
    expect(c.servers).toEqual({});
    expect(c.disabled).toMatchObject([{ name: 'off', host: 'codex' }]);
  });

  it('describes the winning layer and what it overrode', () => {
    m = tempMachine();
    m.write('.cursor/mcp.json', { mcpServers: { a: { command: 'g' } } });
    m.write('.cursor/mcp.json', { mcpServers: { a: { command: 'p' } } }, 'cwd');
    const c = loadCliConfig('cursor', m.ctx);
    expect(originText(c.origins.a![0]!)).toBe(
      'Cursor .cursor/mcp.json, overriding Cursor ~/.cursor/mcp.json',
    );
  });

  it('resolves a plain name or <name>@<host> to the one check it names', () => {
    m = tempMachine();
    m.write('.cursor/mcp.json', { mcpServers: { same: { command: 's' }, db: { command: 'd1' } } });
    m.write('.gemini/settings.json', {
      mcpServers: { same: { command: 's' }, db: { command: 'd2' } },
    });
    const c = loadCliConfig('auto', m.ctx);
    expect(resolveServerName(c, 'same')).toEqual({ kind: 'match', name: 'same' });
    expect(resolveServerName(c, 'same@gemini')).toEqual({ kind: 'match', name: 'same' });
    expect(resolveServerName(c, 'db@cursor')).toEqual({ kind: 'match', name: 'db@cursor' });
    expect(resolveServerName(c, 'db')).toEqual({
      kind: 'ambiguous',
      names: ['db@cursor', 'db@gemini'],
    });
    expect(resolveServerName(c, 'same@codex')).toEqual({ kind: 'none' });
    expect(resolveServerName(c, 'nope')).toEqual({ kind: 'none' });
  });

  it('accepts auto and the seven host ids', () => {
    expect(
      [
        'auto',
        'cursor',
        'vscode',
        'windsurf',
        'claude-code',
        'claude-desktop',
        'codex',
        'gemini',
      ].every(isCliHost),
    ).toBe(true);
    expect(isCliHost('pi')).toBe(false);
  });
});
