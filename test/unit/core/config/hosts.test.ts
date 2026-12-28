import { afterEach, describe, expect, it } from 'vitest';
import {
  discoverMcpConfigs,
  isMcpHostId,
  loadHostConfig,
  MCP_HOSTS,
} from '../../../../packages/core/src/config';
import { tempMachine, type TempMachine } from './helpers';

let m: TempMachine;
afterEach(() => m?.cleanup());

function byName(host: Parameters<typeof loadHostConfig>[0]) {
  const r = loadHostConfig(host, m.ctx);
  return Object.fromEntries(r.servers.map((s) => [s.name, s]));
}

describe('Cursor', () => {
  it('reads ~/.cursor/mcp.json and .cursor/mcp.json with comments and all transports', () => {
    m = tempMachine({ TOKEN: 't0k3n-value' });
    m.write(
      '.cursor/mcp.json',
      `{
  // global
  "mcpServers": {
    "exa": { "command": "npx", "args": ["-y", "exa-mcp"], },
    "remote": { "url": "https://mcp.example.com/mcp", "headers": { "Authorization": "Bearer \${env:TOKEN}" } },
  },
}`,
    );
    m.write(
      '.cursor/mcp.json',
      { mcpServers: { legacy: { url: 'https://old.example.com/sse', type: 'sse' } } },
      'cwd',
    );
    const s = byName('cursor');
    expect(s.exa!.config).toEqual({ type: 'stdio', command: 'npx', args: ['-y', 'exa-mcp'] });
    expect(s.exa!.layer).toBe('user');
    expect(s.remote!.transport).toBe('http');
    expect(s.remote!.config).toMatchObject({ headers: { Authorization: 'Bearer t0k3n-value' } });
    expect(s.legacy!).toMatchObject({ layer: 'project', scope: 'project', transport: 'sse' });
  });

  it('expands ${workspaceFolder} and ${userHome}', () => {
    m = tempMachine();
    m.write(
      '.cursor/mcp.json',
      { mcpServers: { a: { command: '${userHome}/bin/srv', args: ['${workspaceFolder}/x'] } } },
      'cwd',
    );
    expect(byName('cursor').a!.config).toEqual({
      type: 'stdio',
      command: `${m.home}/bin/srv`,
      args: [`${m.cwd}/x`],
    });
  });
});

describe('VS Code and Copilot CLI', () => {
  it('reads .vscode/mcp.json `servers` with inputs and flags unresolved ${input:...}', () => {
    m = tempMachine();
    m.write(
      '.vscode/mcp.json',
      {
        inputs: [{ id: 'gh-token', type: 'promptString', password: true }],
        servers: {
          github: {
            type: 'http',
            url: 'https://api.githubcopilot.com/mcp/',
            headers: { Authorization: 'Bearer ${input:gh-token}' },
          },
          fs: { type: 'stdio', command: 'npx', args: ['-y', 'fs-mcp'] },
        },
      },
      'cwd',
    );
    const s = byName('vscode');
    expect(s.github!).toMatchObject({ layer: 'project', scope: 'workspace', transport: 'http' });
    expect(s.github!.warnings).toContain('needs_input:gh-token');
    expect(s.fs!.config).toEqual({ type: 'stdio', command: 'npx', args: ['-y', 'fs-mcp'] });
  });

  it('reads the Linux VS Code user profile and honours XDG_CONFIG_HOME', () => {
    m = tempMachine();
    m.write('.config/Code/User/mcp.json', { servers: { a: { command: 'a' } } });
    expect(byName('vscode').a!.path).toBe(`${m.home}/.config/Code/User/mcp.json`);

    const xdg = `${m.home}/xdg`;
    m.ctx = { ...m.ctx, env: { XDG_CONFIG_HOME: xdg } };
    m.write('xdg/Code/User/mcp.json', { servers: { b: { command: 'b' } } });
    expect(Object.keys(byName('vscode'))).toEqual(['b']);
  });

  it('reads ~/.copilot/mcp-config.json with type local, streamable-http alias and $VAR forms', () => {
    m = tempMachine({ CTX_KEY: 'ctx-secret' });
    m.write('.copilot/mcp-config.json', {
      mcpServers: {
        playwright: {
          type: 'local',
          command: 'npx',
          args: ['@playwright/mcp@latest'],
          tools: ['*'],
        },
        context7: {
          type: 'streamable-http',
          url: 'https://mcp.context7.com/mcp',
          headers: { CONTEXT7_API_KEY: '$CTX_KEY', Region: '${REGION:-us}' },
          tools: ['*'],
        },
      },
    });
    const s = byName('vscode');
    expect(s.playwright!).toMatchObject({ scope: 'copilot-cli', transport: 'stdio' });
    expect(s.context7!.config).toEqual({
      type: 'http',
      url: 'https://mcp.context7.com/mcp',
      headers: { CONTEXT7_API_KEY: 'ctx-secret', Region: 'us' },
    });
  });

  it('honours COPILOT_HOME', () => {
    m = tempMachine();
    m.ctx = { ...m.ctx, env: { COPILOT_HOME: `${m.home}/elsewhere` } };
    m.write('elsewhere/mcp-config.json', { mcpServers: { a: { command: 'a' } } });
    expect(byName('vscode').a!.path).toBe(`${m.home}/elsewhere/mcp-config.json`);
  });
});

describe('Windsurf', () => {
  it('maps serverUrl to url and keeps disabled entries visible', () => {
    m = tempMachine();
    m.write('.codeium/windsurf/mcp_config.json', {
      mcpServers: {
        remote: { serverUrl: 'https://w.example.com/mcp', headers: { API_KEY: 'v' } },
        off: { command: 'node', args: ['x.js'], disabled: true },
      },
    });
    const s = byName('windsurf');
    expect(s.remote!.config).toEqual({
      type: 'http',
      url: 'https://w.example.com/mcp',
      headers: { API_KEY: 'v' },
    });
    expect(s.off!.disabled).toBe(true);
  });
});

describe('Claude Code', () => {
  it('reads user, project (.mcp.json) and local (projects[cwd]) scopes', () => {
    m = tempMachine({ API_KEY: 'k' });
    m.write('.claude.json', {
      numStartups: 4,
      mcpServers: { userOnly: { type: 'stdio', command: 'u' } },
      projects: {
        [m.cwd]: { mcpServers: { localOnly: { type: 'http', url: 'https://l.example.com/mcp' } } },
        '/some/other/project': { mcpServers: { elsewhere: { command: 'x' } } },
      },
    });
    m.write(
      '.mcp.json',
      {
        mcpServers: {
          shared: {
            type: 'http',
            url: '${BASE:-https://api.example.com}/mcp',
            headers: { Authorization: 'Bearer ${API_KEY}' },
          },
        },
      },
      'cwd',
    );
    const r = loadHostConfig('claude-code', m.ctx);
    expect(r.servers.map((s) => [s.name, s.layer, s.scope])).toEqual([
      ['localOnly', 'workspace', 'local'],
      ['shared', 'project', 'project'],
      ['userOnly', 'user', 'user'],
    ]);
    const shared = r.servers.find((s) => s.name === 'shared')!;
    expect(shared.config).toEqual({
      type: 'http',
      url: 'https://api.example.com/mcp',
      headers: { Authorization: 'Bearer k' },
    });
    expect(r.precedence).toEqual(['workspace', 'project', 'user']);
  });

  it('warns on unset ${VAR} without default', () => {
    m = tempMachine();
    m.write(
      '.mcp.json',
      { mcpServers: { a: { type: 'http', url: 'https://a.example.com/${MISSING}' } } },
      'cwd',
    );
    const a = byName('claude-code').a!;
    expect(a.warnings).toEqual(['missing_env:MISSING']);
    expect(a.config).toMatchObject({ url: 'https://a.example.com/${MISSING}' });
  });

  it('a url entry without type is rejected as Claude Code rejects it, and shadows nothing', () => {
    m = tempMachine();
    m.write('.claude.json', { mcpServers: { a: { type: 'sse', url: 'https://u.example.com' } } });
    m.write(
      '.mcp.json',
      { mcpServers: { a: { url: 'https://p.example.com' }, b: { url: 'https://b.example.com' } } },
      'cwd',
    );
    const r = loadHostConfig('claude-code', m.ctx);
    expect(r.servers.map((s) => [s.name, s.layer, s.shadowed.length])).toEqual([['a', 'user', 0]]);
    expect(r.skipped.map((s) => [s.name, s.reason, s.detail, s.layer])).toEqual([
      ['a', 'rejected_by_host', 'missing_type', 'project'],
      ['b', 'rejected_by_host', 'missing_type', 'project'],
    ]);
  });

  it('skips ws and sdk transports with a reason', () => {
    m = tempMachine();
    m.write(
      '.mcp.json',
      {
        mcpServers: {
          sock: { type: 'ws', url: 'wss://x.example.com' },
          inproc: { type: 'sdk' },
          ok: { command: 'node' },
        },
      },
      'cwd',
    );
    const r = loadHostConfig('claude-code', m.ctx);
    expect(r.servers.map((s) => s.name)).toEqual(['ok']);
    expect(r.skipped.map((s) => [s.name, s.reason, s.detail])).toEqual([
      ['sock', 'unsupported_transport', 'ws'],
      ['inproc', 'unsupported_transport', 'sdk'],
    ]);
  });

  it('marks servers disabled by the per-project lists in ~/.claude.json', () => {
    m = tempMachine();
    m.write('.claude.json', {
      mcpServers: { u: { command: 'u' } },
      projects: { [m.cwd]: { disabledMcpServers: ['u'], disabledMcpjsonServers: ['p'] } },
    });
    m.write('.mcp.json', { mcpServers: { p: { command: 'p' }, q: { command: 'q' } } }, 'cwd');
    const s = byName('claude-code');
    expect([s.u!.disabled, s.p!.disabled, s.q!.disabled]).toEqual([true, true, false]);
  });

  it('honours CLAUDE_CONFIG_DIR', () => {
    m = tempMachine();
    m.ctx = { ...m.ctx, env: { CLAUDE_CONFIG_DIR: `${m.home}/cc` } };
    m.write('cc/.claude.json', { mcpServers: { a: { command: 'a' } } });
    expect(byName('claude-code').a!.path).toBe(`${m.home}/cc/.claude.json`);
  });

  it('a ~/.claude.json without MCP servers is read, not an error', () => {
    m = tempMachine();
    m.write('.claude.json', { numStartups: 1, projects: {} });
    const r = loadHostConfig('claude-code', m.ctx);
    expect(r.unreadable).toEqual([]);
    expect(r.files.map((f) => [f.scope, f.serverCount])).toEqual([['user', 0]]);
  });
});

describe('Claude Desktop', () => {
  it('reads claude_desktop_config.json from the Linux config dir', () => {
    m = tempMachine();
    m.write('.config/Claude/claude_desktop_config.json', {
      mcpServers: { files: { command: 'npx', args: ['-y', 'fs'], env: { ROOT: '/data' } } },
    });
    const s = byName('claude-desktop');
    expect(s.files!.config).toEqual({
      type: 'stdio',
      command: 'npx',
      args: ['-y', 'fs'],
      env: { ROOT: '/data' },
    });
  });
});

describe('Codex CLI', () => {
  it('reads [mcp_servers.*] stdio and Streamable HTTP entries', () => {
    m = tempMachine({ FIGMA_TOKEN: 'figma-secret', REGION_HDR: 'eu', FWD: 'forwarded' });
    m.write(
      '.codex/config.toml',
      `model = "gpt-5"

[mcp_servers.context7]
command = "npx"
args = ["-y", "@upstash/context7-mcp"]
env_vars = ["FWD", "NOT_SET"]
cwd = "/tmp"

[mcp_servers.context7.env]
MODE = "fast"

[mcp_servers.figma]
url = "https://mcp.figma.com/mcp"
bearer_token_env_var = "FIGMA_TOKEN"
http_headers = { "X-Client" = "watchdog" }
env_http_headers = { "X-Region" = "REGION_HDR" }

[mcp_servers.off]
command = "node"
enabled = false
`,
    );
    const s = byName('codex');
    expect(s.context7!.config).toEqual({
      type: 'stdio',
      command: 'npx',
      args: ['-y', '@upstash/context7-mcp'],
      env: { MODE: 'fast', FWD: 'forwarded' },
      cwd: '/tmp',
    });
    expect(s.context7!.warnings).toEqual(['missing_env:NOT_SET']);
    expect(s.figma!.config).toEqual({
      type: 'http',
      url: 'https://mcp.figma.com/mcp',
      headers: { 'X-Client': 'watchdog', 'X-Region': 'eu', Authorization: 'Bearer figma-secret' },
    });
    expect(s.off!.disabled).toBe(true);
  });

  it('loads .codex/config.toml only for a project trusted in the user config', () => {
    m = tempMachine();
    m.write('.codex/config.toml', '[mcp_servers.proj]\ncommand = "p"\n', 'cwd');
    let r = loadHostConfig('codex', m.ctx);
    expect(r.servers).toEqual([]);
    expect(r.skipped).toMatchObject([{ layer: 'project', reason: 'untrusted_project' }]);

    m.write('.codex/config.toml', `[projects.'${m.cwd}']\ntrust_level = "trusted"\n`);
    r = loadHostConfig('codex', m.ctx);
    expect(r.servers.map((s) => [s.name, s.layer])).toEqual([['proj', 'project']]);
  });

  it('honours CODEX_HOME', () => {
    m = tempMachine();
    m.ctx = { ...m.ctx, env: { CODEX_HOME: `${m.home}/codex-home` } };
    m.write('codex-home/config.toml', '[mcp_servers.a]\ncommand = "a"\n');
    expect(byName('codex').a!.path).toBe(`${m.home}/codex-home/config.toml`);
  });
});

describe('Gemini CLI', () => {
  it('maps httpUrl to http and url to sse, expanding $VAR in env', () => {
    m = tempMachine({ MY_TOKEN: 'gem-secret' });
    m.write('.gemini/settings.json', {
      theme: 'dark',
      mcpServers: {
        stream: { httpUrl: 'https://g.example.com/mcp', headers: { 'X-Key': 'v' } },
        events: { url: 'http://localhost:8080/sse' },
        typed: { url: 'https://t.example.com/mcp', type: 'http' },
        local: { command: 'node', args: ['s.js'], env: { API_KEY: '$MY_TOKEN', NONE: '$UNSET' } },
      },
    });
    const s = byName('gemini');
    expect(s.stream!.transport).toBe('http');
    expect(s.events!.transport).toBe('sse');
    expect(s.typed!.transport).toBe('http');
    expect(s.local!.config).toMatchObject({ env: { API_KEY: 'gem-secret', NONE: '' } });
    expect(s.local!.warnings).toEqual(['missing_env:UNSET']);
  });

  it('applies mcp.excluded and mcp.allowed, workspace settings over user settings', () => {
    m = tempMachine();
    m.write('.gemini/settings.json', {
      mcp: { excluded: ['a'] },
      mcpServers: { a: { command: 'a' }, b: { command: 'b' }, c: { command: 'c' } },
    });
    let s = byName('gemini');
    expect([s.a!.disabled, s.b!.disabled, s.c!.disabled]).toEqual([true, false, false]);

    m.write('.gemini/settings.json', { mcp: { allowed: ['c'] } }, 'cwd');
    s = byName('gemini');
    expect([s.a!.disabled, s.b!.disabled, s.c!.disabled]).toEqual([true, true, false]);
  });
});

describe('ADR 0008 recorder and guard wrappers', () => {
  it('loads the original server behind record and guard, and names the layers', () => {
    m = tempMachine();
    m.write(
      '.mcp.json',
      {
        mcpServers: {
          wrapped: {
            command: 'node',
            args: [
              '/opt/watchdog/dist/cli.js',
              'record',
              '--log-dir',
              '/tmp/rec',
              '--',
              'node',
              '/opt/watchdog/dist/cli.js',
              'guard',
              '--',
              'npx',
              '-y',
              'real-server',
            ],
          },
        },
      },
      'cwd',
    );
    const w = byName('claude-code').wrapped!;
    expect(w.config).toEqual({ type: 'stdio', command: 'npx', args: ['-y', 'real-server'] });
    expect(w.display.watchdogLayers).toEqual(['record', 'guard']);
  });
});

describe('discovery', () => {
  it('detects only hosts with a config file and loads all of them', () => {
    m = tempMachine();
    m.write('.cursor/mcp.json', { mcpServers: { a: { command: 'a' } } });
    m.write('.gemini/settings.json', '{ broken');
    const d = discoverMcpConfigs(m.ctx);
    expect(d.detected).toEqual(['cursor', 'gemini']);
    expect(d.hosts.map((h) => h.host)).toEqual([...MCP_HOSTS]);
  });

  it('lists every searched path, found or not', () => {
    m = tempMachine();
    const r = loadHostConfig('vscode', m.ctx);
    expect(r.searched.map((s) => s.path)).toEqual([
      `${m.home}/.copilot/mcp-config.json`,
      `${m.home}/.config/Code/User/mcp.json`,
      `${m.cwd}/.vscode/mcp.json`,
    ]);
    expect(r.files).toEqual([]);
  });

  it('recognises host ids', () => {
    expect(isMcpHostId('claude-code')).toBe(true);
    expect(isMcpHostId('auto')).toBe(false);
  });
});
