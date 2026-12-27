import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CLI_SCHEMA, EXIT, resolvePointer, type CliDocument } from '../../../src/cli/contract';
import { MCP_INSTRUCTIONS, MCP_LIMITS } from '../../../src/cli/mcpAdapter';
import { buildCliBundle } from '../../../scripts/pack-cli.mjs';

/**
 * `mcp-watchdog mcp` driven the way a client drives it: the bundled CLI started
 * over stdio by the SDK client (ADR 0006).
 */

const echo = path.join(process.cwd(), 'mcp-watchdog-test', 'fixtures', 'echo-server.js');
const SECRET_ARG = 'argsecret-0123456789abcdef';
const SECRET_ENV = 'envsecret-value-do-not-print';
const SECRET_HEADER = 'headersecret-0123456789';
const SECRET_QUERY = 'querysecret-0123456789';
const SECRET_ADAPTER_ENV = 'adapter-env-secret-0123456789';

let root: string;
let cli: string;
const outputs: string[] = [];

beforeAll(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-mcp-adapter-'));
  cli = path.join(root, 'bundle', 'cli.js');
  const built = await buildCliBundle(cli);
  expect(built.problems).toEqual([]);
}, 120_000);

afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true });
  const all = outputs.join('\n');
  for (const secret of [SECRET_ARG, SECRET_ENV, SECRET_HEADER, SECRET_QUERY, SECRET_ADAPTER_ENV]) {
    expect(all).not.toContain(secret);
  }
});

function project(name: string, servers?: Record<string, unknown>): string {
  const dir = path.join(root, name);
  fs.mkdirSync(path.join(dir, 'home'), { recursive: true });
  if (servers)
    fs.writeFileSync(path.join(dir, '.mcp.json'), JSON.stringify({ mcpServers: servers }));
  return dir;
}

const marker = (dir: string, name: string) => path.join(dir, `${name}.started`);

function echoWithMarker(dir: string, name: string) {
  return {
    command: process.execPath,
    args: [
      '-e',
      `require('fs').writeFileSync(${JSON.stringify(marker(dir, name))}, '1'); require(${JSON.stringify(echo)})`,
      '--',
      '--token',
      SECRET_ARG,
    ],
    env: { API_KEY: SECRET_ENV },
  };
}

async function connect(dir: string): Promise<{ client: Client; pid: number | null }> {
  const home = path.join(dir, 'home');
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (typeof v === 'string') env[k] = v;
  Object.assign(env, {
    HOME: home,
    USERPROFILE: home,
    MCP_WATCHDOG_APPROVE: 'all',
    MCP_WATCHDOG_INVOCATION: 'mcp-watchdog',
    SOME_TOKEN: SECRET_ADAPTER_ENV,
  });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [cli, 'mcp'],
    cwd: dir,
    env,
    stderr: 'pipe',
  });
  transport.stderr?.on('data', (d) => outputs.push(String(d)));
  const client = new Client({ name: 'wd-mcp-adapter-test', version: '0.0.0' });
  await client.connect(transport);
  return { client, pid: transport.pid };
}

interface ToolOut {
  isError: boolean;
  doc: CliDocument & Record<string, unknown>;
  text: string;
}

async function call(client: Client, name: string, args: Record<string, unknown> = {}) {
  const r = await client.callTool({ name, arguments: args });
  const content = r.content as Array<{ type: string; text: string }>;
  expect(content).toHaveLength(1);
  expect(content[0]!.type).toBe('text');
  const text = content[0]!.text;
  outputs.push(text);
  expect(text.length).toBeLessThanOrEqual(MCP_LIMITS.resultChars);
  const doc = JSON.parse(text) as ToolOut['doc'];
  expect(doc.schema).toBe(CLI_SCHEMA);
  expect(doc.ok).toBe(doc.exitCode === 0);
  for (const f of doc.findings) {
    for (const ptr of f.evidence) expect(resolvePointer(doc, ptr), `${f.id} ${ptr}`).toBeDefined();
  }
  return { isError: r.isError === true, doc, text } satisfies ToolOut;
}

async function exited(pid: number | null): Promise<boolean> {
  if (!pid) return true;
  for (let i = 0; i < 40; i++) {
    try {
      process.kill(pid, 0);
    } catch {
      return true;
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  return false;
}

describe('mcp adapter: starts with no config', () => {
  it('initializes and lists its tools without reading or starting anything', async () => {
    const dir = project('empty');
    const { client, pid } = await connect(dir);
    try {
      expect(client.getServerVersion()?.name).toBe('mcp-watchdog');
      expect(client.getInstructions()).toBe(MCP_INSTRUCTIONS);
      expect(MCP_INSTRUCTIONS.length).toBeLessThanOrEqual(512);
      const head = MCP_INSTRUCTIONS.slice(0, 200);
      expect(head).toContain('ask the user');
      expect(head).toContain('without approve it starts nothing');
      const { tools } = await client.listTools();
      expect(tools.map((t) => t.name)).toEqual(['list_servers', 'doctor']);
      const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
      expect(byName.list_servers!.annotations).toMatchObject({
        readOnlyHint: true,
        openWorldHint: false,
      });
      expect(byName.doctor!.annotations).toMatchObject({
        readOnlyHint: false,
        destructiveHint: false,
        openWorldHint: true,
      });
      for (const t of tools) expect(t.inputSchema).toMatchObject({ additionalProperties: false });
      expect(fs.readdirSync(dir).sort()).toEqual(['home']);

      const list = await call(client, 'list_servers');
      expect(list.isError).toBe(false);
      expect(list.doc).toMatchObject({ outcome: 'ok', serverCount: 0, servers: [] });
      expect(list.doc.findings.map((f) => f.id)).toEqual(['config']);

      const doctor = await call(client, 'doctor');
      expect(doctor.isError).toBe(false);
      expect(doctor.doc).toMatchObject({ outcome: 'failing', exitCode: EXIT.failing });
      expect(fs.readdirSync(dir).sort()).toEqual(['home']);
    } finally {
      await client.close();
    }
    expect(await exited(pid)).toBe(true);
  }, 30_000);
});

describe('mcp adapter: consent and output', () => {
  let dir: string;
  let client: Client;
  let pid: number | null;

  beforeAll(async () => {
    dir = project('servers');
    fs.writeFileSync(
      path.join(dir, '.mcp.json'),
      JSON.stringify({
        mcpServers: {
          a: echoWithMarker(dir, 'a'),
          broken: { command: process.execPath, args: ['-e', 'process.exit(3)'] },
          remote: {
            type: 'http',
            url: `https://mcp.example.invalid/mcp?key=${SECRET_QUERY}`,
            headers: { Authorization: `Bearer ${SECRET_HEADER}` },
          },
        },
      }),
    );
    ({ client, pid } = await connect(dir));
  }, 30_000);

  afterAll(async () => {
    await client.close();
    expect(await exited(pid)).toBe(true);
  });

  it('list_servers reads config only: names, commands, env and header names', async () => {
    const { isError, doc } = await call(client, 'list_servers');
    expect(isError).toBe(false);
    expect(doc).toMatchObject({ outcome: 'ok', serverCount: 3 });
    expect(doc.nextAction).toMatchObject({ requiresApproval: true });
    const servers = doc.servers as Array<Record<string, unknown>>;
    expect(servers.map((s) => s.name)).toEqual(['a', 'broken', 'remote']);
    expect(servers[0]).toMatchObject({ transport: 'stdio', envNames: ['API_KEY'] });
    expect(servers[2]).toMatchObject({ transport: 'http', headerNames: ['Authorization'] });
    expect(servers[0]!.origin).toMatchObject({ label: 'Claude Code project' });
    expect(fs.existsSync(marker(dir, 'a'))).toBe(false);
  });

  it('doctor without approve starts nothing, even with MCP_WATCHDOG_APPROVE=all in its env', async () => {
    const { isError, doc } = await call(client, 'doctor');
    expect(isError).toBe(false);
    expect(doc).toMatchObject({
      outcome: 'approval_required',
      exitCode: EXIT.approvalRequired,
      approval: { required: true, action: 'start_servers' },
    });
    expect(doc.approval.items!.map((i) => i.name)).toEqual(['a', 'broken', 'remote']);
    expect(fs.existsSync(marker(dir, 'a'))).toBe(false);
  });

  it('doctor starts exactly the approved servers', async () => {
    const { isError, doc } = await call(client, 'doctor', { approve: ['a'] });
    expect(isError).toBe(false);
    expect(fs.existsSync(marker(dir, 'a'))).toBe(true);
    expect(doc).toMatchObject({ outcome: 'ok', checkedCount: 1 });
    expect(doc.skipped).toEqual([
      { name: 'broken', reason: 'not_approved' },
      { name: 'remote', reason: 'not_approved' },
    ]);
    const ids = doc.findings.map((f) => f.id);
    expect(ids).toContain('probe:a');
    expect(ids).toContain('host-session');
    expect(doc.findings.find((f) => f.id === 'host-session')).toMatchObject({
      severity: 'unknown',
      basis: 'unknown',
    });
  }, 30_000);

  it('pages findings with cursor and limit without checking again', async () => {
    fs.rmSync(marker(dir, 'a'), { force: true });
    const first = await call(client, 'doctor', { approve: ['a', 'broken'], limit: 1 });
    expect(first.doc).toMatchObject({ outcome: 'failing', exitCode: EXIT.failing });
    const total = first.doc.findingsTotal as number;
    expect(total).toBeGreaterThan(2);
    const seen = [...first.doc.findings.map((f) => f.id)];
    let cursor = first.doc.nextCursor as string | undefined;
    fs.rmSync(marker(dir, 'a'), { force: true });
    while (cursor) {
      const page = await call(client, 'doctor', { cursor, limit: 1 });
      expect(page.isError).toBe(false);
      expect(page.doc.findings).toHaveLength(1);
      expect(page.doc.generatedAt).toBe(first.doc.generatedAt);
      seen.push(page.doc.findings[0]!.id);
      cursor = page.doc.nextCursor as string | undefined;
    }
    expect(fs.existsSync(marker(dir, 'a'))).toBe(false);
    expect(seen).toHaveLength(total);
    expect(new Set(seen)).toEqual(
      new Set(['probe:a', 'probe:broken', 'cause:broken', 'skipped:remote', 'host-session']),
    );
  }, 30_000);

  it('answers bad input with a usage_error document and isError', async () => {
    const cases: Array<[string, Record<string, unknown>]> = [
      ['doctor', { approve: ['nosuch'] }],
      ['doctor', { approve: 'a' }],
      ['doctor', { approve: ['a,broken'] }],
      ['doctor', { approve: ['a'], cursor: 'x' }],
      ['doctor', { cursor: 'not-a-cursor' }],
      ['doctor', { limit: 0 }],
      ['list_servers', { limit: MCP_LIMITS.maxPage + 1 }],
      ['nope', {}],
    ];
    for (const [name, args] of cases) {
      const { isError, doc } = await call(client, name, args);
      expect(isError, `${name} ${JSON.stringify(args)}`).toBe(true);
      expect(doc).toMatchObject({ outcome: 'usage_error', exitCode: EXIT.usage });
    }
    expect(fs.existsSync(marker(dir, 'a'))).toBe(false);
  });
});

describe('mcp adapter: large configs', () => {
  it('pages list_servers and keeps every result under the size limit', async () => {
    const servers: Record<string, unknown> = {};
    for (let i = 0; i < 60; i++) {
      servers[`server-${String(i).padStart(2, '0')}`] = {
        command: 'node',
        args: ['-e', `/* ${'x'.repeat(280)} */`],
        env: { API_KEY: SECRET_ENV },
      };
    }
    const dir = project('large', servers);
    const { client, pid } = await connect(dir);
    try {
      const names: string[] = [];
      let cursor: string | undefined;
      let pages = 0;
      do {
        const { doc } = await call(client, 'list_servers', cursor ? { cursor } : {});
        const page = doc.servers as Array<{ name: string }>;
        expect(page.length).toBeLessThanOrEqual(MCP_LIMITS.defaultPage);
        names.push(...page.map((s) => s.name));
        cursor = doc.nextCursor as string | undefined;
        pages++;
      } while (cursor);
      expect(pages).toBe(3);
      expect(names).toEqual(Object.keys(servers));

      const big = await call(client, 'list_servers', { limit: MCP_LIMITS.maxPage });
      expect((big.doc.servers as unknown[]).length).toBeLessThanOrEqual(MCP_LIMITS.maxPage);
      expect(big.doc.nextCursor).toBeTruthy();
    } finally {
      await client.close();
    }
    expect(await exited(pid)).toBe(true);
  }, 30_000);
});
