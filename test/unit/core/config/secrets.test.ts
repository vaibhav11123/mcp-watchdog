import { afterEach, describe, expect, it } from 'vitest';
import { discoverMcpConfigs } from '../../../../packages/core/src/config';
import { tempMachine, type TempMachine } from './helpers';

let m: TempMachine;
afterEach(() => m?.cleanup());

/** Distinct values per source, so a leak names where it came from. */
const S = {
  envLiteral: 'LITERAL-ENV-VALUE-9f2c',
  headerLiteral: 'LITERAL-HEADER-VALUE-4b1d',
  fromEnv: 'EXPANDED-FROM-ENV-77aa',
  bearer: 'BEARER-FROM-ENV-0c3e',
  envHeader: 'ENV-HEADER-VALUE-51f0',
  forwarded: 'FORWARDED-ENV-VALUE-e8d2',
  argSecret: 'sk-ant-ARGSECRETvalue0123456789',
  urlSecret: 'URL-QUERY-SECRET-a1b2',
  userinfo: 'USERINFO-PASSWORD-c3d4',
};

describe('env and header values never reach loader output', () => {
  it('JSON of the whole discovery result names env vars and headers but holds no value', () => {
    m = tempMachine({
      API_TOKEN: S.fromEnv,
      FIGMA_TOKEN: S.bearer,
      HDR: S.envHeader,
      FWD: S.forwarded,
    });
    const stdio = {
      command: 'npx',
      args: ['-y', 'srv', `--api-key=${S.argSecret}`, '--token', S.argSecret, '${env:API_TOKEN}'],
      env: { LITERAL: S.envLiteral, FROM_ENV: '${env:API_TOKEN}' },
    };
    const remote = {
      url: `https://user:${S.userinfo}@r.example.com/mcp?key=${S.urlSecret}`,
      headers: { 'X-Literal': S.headerLiteral, Authorization: 'Bearer ${env:API_TOKEN}' },
    };
    m.write('.cursor/mcp.json', { mcpServers: { stdio, remote } });
    m.write('.vscode/mcp.json', { servers: { stdio, remote: { type: 'http', ...remote } } }, 'cwd');
    m.write('.copilot/mcp-config.json', {
      mcpServers: { stdio: { ...stdio, env: { A: '$API_TOKEN', B: S.envLiteral } } },
    });
    m.write('.codeium/windsurf/mcp_config.json', {
      mcpServers: { stdio, remote: { serverUrl: remote.url, headers: remote.headers } },
    });
    m.write('.claude.json', {
      mcpServers: { stdio: { ...stdio, env: { A: '${API_TOKEN}', B: S.envLiteral } } },
      projects: { [m.cwd]: { mcpServers: { remote: { type: 'http', ...remote } } } },
    });
    m.write('.mcp.json', { mcpServers: { stdio } }, 'cwd');
    m.write('.config/Claude/claude_desktop_config.json', { mcpServers: { stdio } });
    m.write(
      '.codex/config.toml',
      `[mcp_servers.stdio]
command = "npx"
args = ["--api-key=${S.argSecret}"]
env_vars = ["FWD"]
[mcp_servers.stdio.env]
LITERAL = "${S.envLiteral}"
[mcp_servers.remote]
url = "https://r.example.com/mcp?key=${S.urlSecret}"
bearer_token_env_var = "FIGMA_TOKEN"
http_headers = { "X-Literal" = "${S.headerLiteral}" }
env_http_headers = { "X-Env" = "HDR" }
`,
    );
    m.write('.gemini/settings.json', {
      mcpServers: {
        stdio: { ...stdio, env: { A: '$API_TOKEN', B: S.envLiteral } },
        remote: { httpUrl: remote.url, headers: remote.headers },
      },
    });

    const result = discoverMcpConfigs(m.ctx);
    expect(result.detected).toHaveLength(7);
    const servers = result.hosts.flatMap((h) => h.servers);
    expect(servers.length).toBeGreaterThanOrEqual(13);

    const json = JSON.stringify(result);
    for (const [source, value] of Object.entries(S)) {
      expect(json, `value from ${source} leaked`).not.toContain(value);
    }
    expect(json).toContain('"LITERAL"');
    expect(json).toContain('"X-Literal"');
    expect(json).toContain('Authorization');

    // The probe still gets the real values.
    const codexRemote = result.hosts
      .find((h) => h.host === 'codex')!
      .servers.find((s) => s.name === 'remote')!;
    expect(codexRemote.config).toMatchObject({
      headers: { Authorization: `Bearer ${S.bearer}`, 'X-Env': S.envHeader },
    });
  });

  it('display keeps ${VAR} placeholders as written instead of their values', () => {
    m = tempMachine({ API_TOKEN: S.fromEnv });
    m.write(
      '.mcp.json',
      { mcpServers: { a: { command: 'srv', args: ['--x', '${API_TOKEN}'] } } },
      'cwd',
    );
    const a = discoverMcpConfigs(m.ctx, ['claude-code']).hosts[0]!.servers[0]!;
    expect(a.display.args).toEqual(['--x', '${API_TOKEN}']);
    expect(a.config).toMatchObject({ args: ['--x', S.fromEnv] });
  });

  it('unreadable results never quote file content', () => {
    m = tempMachine();
    m.write('.cursor/mcp.json', `{"mcpServers": {"a": {"env": {"K": "${S.envLiteral}"}}} oops`);
    m.write('.codex/config.toml', `[mcp_servers.a]\ntoken = "${S.envLiteral}\n`);
    const json = JSON.stringify(discoverMcpConfigs(m.ctx));
    expect(json).not.toContain(S.envLiteral);
    expect(json).toContain('"syntax"');
  });
});
