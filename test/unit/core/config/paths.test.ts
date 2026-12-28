import { describe, expect, it } from 'vitest';
import {
  claudeDesktopPath,
  loadHostConfig,
  samePath,
  vscodeUserPath,
  type LoaderContext,
} from '../../../../packages/core/src/config';
import { memoryReader } from './helpers';

const win = (files: Record<string, string | object>, env = {}): LoaderContext => ({
  cwd: 'C:\\Users\\dev\\proj',
  home: 'C:\\Users\\dev',
  platform: 'win32',
  env,
  readFile: memoryReader(files),
});

const mac = (files: Record<string, string | object>): LoaderContext => ({
  cwd: '/Users/dev/proj',
  home: '/Users/dev',
  platform: 'darwin',
  env: {},
  readFile: memoryReader(files),
});

describe('Windows paths', () => {
  it('resolves every host file under the user profile and %APPDATA%', () => {
    const ctx = win({}, { APPDATA: 'D:\\Roaming' });
    const paths = Object.fromEntries(
      (
        [
          'cursor',
          'vscode',
          'windsurf',
          'claude-code',
          'claude-desktop',
          'codex',
          'gemini',
        ] as const
      ).map((h) => [h, loadHostConfig(h, ctx).searched.map((s) => s.path)]),
    );
    expect(paths).toEqual({
      cursor: ['C:\\Users\\dev\\.cursor\\mcp.json', 'C:\\Users\\dev\\proj\\.cursor\\mcp.json'],
      vscode: [
        'C:\\Users\\dev\\.copilot\\mcp-config.json',
        'D:\\Roaming\\Code\\User\\mcp.json',
        'C:\\Users\\dev\\proj\\.vscode\\mcp.json',
      ],
      windsurf: ['C:\\Users\\dev\\.codeium\\windsurf\\mcp_config.json'],
      'claude-code': [
        'C:\\Users\\dev\\.claude.json',
        'C:\\Users\\dev\\proj\\.mcp.json',
        'C:\\Users\\dev\\.claude.json',
      ],
      'claude-desktop': ['D:\\Roaming\\Claude\\claude_desktop_config.json'],
      codex: ['C:\\Users\\dev\\.codex\\config.toml', 'C:\\Users\\dev\\proj\\.codex\\config.toml'],
      gemini: [
        'C:\\Users\\dev\\.gemini\\settings.json',
        'C:\\Users\\dev\\proj\\.gemini\\settings.json',
      ],
    });
  });

  it('falls back to <home>\\AppData\\Roaming without %APPDATA%', () => {
    expect(vscodeUserPath(win({}))).toBe('C:\\Users\\dev\\AppData\\Roaming\\Code\\User\\mcp.json');
    expect(claudeDesktopPath(win({}))).toBe(
      'C:\\Users\\dev\\AppData\\Roaming\\Claude\\claude_desktop_config.json',
    );
  });

  it('matches Claude Code projects keys written with forward slashes or another case', () => {
    const ctx = win({
      'C:\\Users\\dev\\.claude.json': {
        projects: { 'c:/users/dev/proj': { mcpServers: { local: { command: 'l.exe' } } } },
      },
    });
    const r = loadHostConfig('claude-code', ctx);
    expect(r.servers.map((s) => [s.name, s.scope])).toEqual([['local', 'local']]);
  });

  it('expands %VAR% for Gemini CLI on Windows only', () => {
    const ctx = win(
      {
        'C:\\Users\\dev\\.gemini\\settings.json': {
          mcpServers: { a: { command: 'a.exe', env: { TMP_DIR: '%TEMP%' } } },
        },
      },
      { TEMP: 'C:\\Temp' },
    );
    expect(loadHostConfig('gemini', ctx).servers[0]!.config).toMatchObject({
      env: { TMP_DIR: 'C:\\Temp' },
    });
  });
});

describe('macOS paths', () => {
  it('reads VS Code and Claude Desktop from ~/Library/Application Support', () => {
    const ctx = mac({
      '/Users/dev/Library/Application Support/Code/User/mcp.json': {
        servers: { a: { command: 'a' } },
      },
      '/Users/dev/Library/Application Support/Claude/claude_desktop_config.json': {
        mcpServers: { b: { command: 'b' } },
      },
    });
    expect(loadHostConfig('vscode', ctx).servers.map((s) => [s.name, s.path])).toEqual([
      ['a', '/Users/dev/Library/Application Support/Code/User/mcp.json'],
    ]);
    expect(loadHostConfig('claude-desktop', ctx).servers.map((s) => s.name)).toEqual(['b']);
  });

  it('ignores XDG_CONFIG_HOME on macOS', () => {
    const ctx = { ...mac({}), env: { XDG_CONFIG_HOME: '/tmp/xdg' } };
    expect(vscodeUserPath(ctx)).toBe('/Users/dev/Library/Application Support/Code/User/mcp.json');
  });
});

describe('samePath', () => {
  it('is case-insensitive on Windows and macOS, exact on Linux', () => {
    expect(samePath('C:\\A\\b', 'c:/a/B/', 'win32')).toBe(true);
    expect(samePath('/Users/A', '/users/a', 'darwin')).toBe(true);
    expect(samePath('/home/A', '/home/a', 'linux')).toBe(false);
    expect(samePath('/home/a/', '/home/a', 'linux')).toBe(true);
  });
});
