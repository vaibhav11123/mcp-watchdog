import { describe, expect, it } from 'vitest';
import { parseToml } from '../../../../packages/core/src/config';

function ok(text: string): Record<string, unknown> {
  const r = parseToml(text);
  if (!r.ok) throw new Error(`unexpected syntax error on line ${r.line}`);
  return r.value;
}

describe('parseToml', () => {
  it('reads a realistic Codex config with mcp_servers tables', () => {
    const doc = ok(`# Codex
model = "gpt-5"
approval_policy = "on-request"

[projects."/home/me/proj"]
trust_level = "trusted"

[mcp_servers.context7]
command = "npx"
args = ["-y", "@upstash/context7-mcp"]

[mcp_servers.context7.env]
API_KEY = "abc"

[mcp_servers.figma]
url = "https://mcp.figma.com/mcp"
bearer_token_env_var = "FIGMA_TOKEN"
http_headers = { "X-Region" = "us" }
startup_timeout_sec = 20
enabled = false
`);
    expect(doc.model).toBe('gpt-5');
    expect(doc.projects).toEqual({ '/home/me/proj': { trust_level: 'trusted' } });
    expect(doc.mcp_servers).toEqual({
      context7: { command: 'npx', args: ['-y', '@upstash/context7-mcp'], env: { API_KEY: 'abc' } },
      figma: {
        url: 'https://mcp.figma.com/mcp',
        bearer_token_env_var: 'FIGMA_TOKEN',
        http_headers: { 'X-Region': 'us' },
        startup_timeout_sec: 20,
        enabled: false,
      },
    });
  });

  it('reads dotted keys, literal strings and escapes', () => {
    const doc = ok(`
mcp_servers.a.command = 'C:\\tools\\srv.exe'
mcp_servers.a.args = ["say \\"hi\\"", "tab\\tend", "\\u00e9"]
`);
    expect(doc).toEqual({
      mcp_servers: { a: { command: 'C:\\tools\\srv.exe', args: ['say "hi"', 'tab\tend', 'é'] } },
    });
  });

  it('reads multi-line strings and arrays with comments and trailing commas', () => {
    const doc = ok(`
instructions = """
line one
line two"""
raw = '''
C:\\no\\escapes'''
args = [
  "-y", # comment
  "pkg",
]
`);
    expect(doc.instructions).toBe('line one\nline two');
    expect(doc.raw).toBe('C:\\no\\escapes');
    expect(doc.args).toEqual(['-y', 'pkg']);
  });

  it('reads numbers, booleans, dates and arrays of tables', () => {
    const doc = ok(`
int = 1_000
hex = 0xff
float = 3.5e2
neg = -2
yes = true
when = 1979-05-27T07:32:00Z
[[profiles]]
name = "a"
[[profiles]]
name = "b"
`);
    expect(doc).toMatchObject({
      int: 1000,
      hex: 255,
      float: 350,
      neg: -2,
      yes: true,
      when: '1979-05-27T07:32:00Z',
      profiles: [{ name: 'a' }, { name: 'b' }],
    });
  });

  it('reports the line of a syntax error without quoting it', () => {
    const r = parseToml('a = 1\n[mcp_servers.x]\ntoken = "sk-SECRET\n');
    expect(r).toEqual({ ok: false, reason: 'syntax', line: 3 });
  });

  it('rejects duplicate keys and repeated table headers', () => {
    expect(parseToml('a = 1\na = 2\n').ok).toBe(false);
    expect(parseToml('[t]\n[t]\n').ok).toBe(false);
  });

  it('rejects garbage values and unterminated arrays', () => {
    expect(parseToml('a = what\n').ok).toBe(false);
    expect(parseToml('a = [1, 2\n').ok).toBe(false);
    expect(parseToml('[unterminated\n').ok).toBe(false);
  });
});
