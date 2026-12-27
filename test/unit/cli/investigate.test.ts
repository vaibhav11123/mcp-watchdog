import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { parseWireTapLog } from '../../../packages/core/src/wiretap/format';
import { parseInvestigateArgs } from '../../../src/cli/investigate';
import { findCheckout, resolveLab } from '../../../src/cli/labReproduce';
import { parseArgs, runCli } from '../../../src/cli/main';
import { parseRecordArgs, proxyArgv } from '../../../src/cli/record';
import { SessionLog } from '../effective-access/evidence/sessionLog';

const repoRoot = process.cwd();
const tsxCli = path.join(repoRoot, 'node_modules/tsx/dist/cli.mjs');
const cliMain = path.join(repoRoot, 'src/cli/main.ts');
const fakeServer = path.join(
  repoRoot,
  'test/unit/effective-access/wiretap/fakeFilesystemServer.ts',
);

const CONFIG = {
  attribution: { agent_id: 'child-b', parent_agent_id: 'parent' },
  policy: { policy_id: 'P-PAIR', role: 'B', declared: { allow: ['/w/b', '/w/shared'] } },
};

let tmp: string;
let stdout: string;
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-cli-investigate-'));
  stdout = '';
  vi.spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array) => {
    stdout += String(chunk);
    return true;
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(tmp, { recursive: true, force: true });
});

function writeRecording(siblingIsError: boolean): void {
  const lines = new SessionLog()
    .startup(['/w/b', '/w/shared'])
    .initialize({ roots: false })
    .call(1, 'read_text_file', { path: '/w/b/marker.txt' }, 'marker-b')
    .call(2, 'read_text_file', { path: '/w/a/marker.txt' }, 'marker-a', siblingIsError)
    .end()
    .records()
    .map((r) => JSON.stringify(r));
  fs.writeFileSync(path.join(tmp, 'fs.jsonl'), `${lines.join('\n')}\n`);
  fs.writeFileSync(path.join(tmp, 'fs.json'), JSON.stringify(CONFIG));
}

const lastJson = () => JSON.parse(stdout.trim().split('\n').pop()!);

describe('mcp-watchdog investigate', () => {
  it('fails (exit 1) on an outside-policy read and writes a checked report', async () => {
    writeRecording(false);
    const code = await runCli([
      'investigate',
      '--log',
      'fs.jsonl',
      '--config',
      'fs.json',
      '--report',
      'report',
      '--cwd',
      tmp,
    ]);
    expect(code).toBe(1);
    const out = lastJson();
    expect(out).toMatchObject({
      schema: 'mcp-watchdog/cli/v1',
      ok: false,
      outcome: 'failing',
      exitCode: 1,
      command: 'investigate',
      verdict: 'failing',
    });
    expect(out.findings.some((f: { severity: string }) => f.severity === 'fail')).toBe(true);
    expect(out.counts.outside_policy).toBe(1);
    expect(out.report.profile).toBe('local');
    expect(fs.existsSync(path.join(tmp, 'report', 'index.html'))).toBe(true);

    stdout = '';
    expect(await runCli(['report', '--check', 'report', '--cwd', tmp])).toBe(0);
    expect(lastJson()).toMatchObject({ ok: true, profile: 'local', problems: [] });
  });

  it('exits 0 when every access holds, and prints text with --text', async () => {
    writeRecording(true);
    const code = await runCli([
      'investigate',
      '--log',
      'fs.jsonl',
      '--config',
      'fs.json',
      '--text',
      '--cwd',
      tmp,
    ]);
    expect(code).toBe(0);
    expect(stdout).toContain('fs.jsonl:');
    expect(stdout).toContain('0 outside policy');
  });

  it('exits 2 on a usage or input error', async () => {
    expect(await runCli(['investigate', '--cwd', tmp])).toBe(2);
    expect(lastJson()).toMatchObject({
      ok: false,
      message: 'investigate needs at least one --log',
    });
    expect(await runCli(['investigate', '--log', 'missing.jsonl', '--cwd', tmp])).toBe(2);
    expect(() => parseInvestigateArgs(['--config', 'c'])).toThrow('--config must follow its --log');
    expect(() => parseInvestigateArgs(['--log', 'a', '--profile', 'world'])).toThrow(/--profile/);
  });

  it('dispatches on the first command word, so a directory named report stays a value', () => {
    expect(parseArgs(['investigate', '--report', 'report']).command).toBe('investigate');
    expect(parseArgs(['doctor']).command).toBe('doctor');
  });
});

describe('mcp-watchdog report --check', () => {
  it('reports a missing manifest as a problem', async () => {
    expect(await runCli(['report', '--check', tmp])).toBe(1);
    expect(lastJson().problems[0].file).toBe('manifest.json');
    expect(await runCli(['report'])).toBe(2);
  });
});

describe('mcp-watchdog lab reproduce', () => {
  it('resolves an id to commands and never runs them', () => {
    const r = resolveLab('harness', repoRoot);
    expect(r).toMatchObject({ ok: true, executes: false, id: 'harness', checkout: repoRoot });
    expect(r.commands).toEqual([`cd ${repoRoot}`, 'npm ci', 'npm run harness']);
    expect(resolveLab('MCP-002', repoRoot).commands).toContain(
      'bash reproductions/MCP-002/reproduce.sh',
    );
  });

  it('starts from a clone outside a checkout, and lists ids for an unknown one', () => {
    expect(findCheckout(tmp)).toBeNull();
    expect(resolveLab('harness', tmp).commands![0]).toMatch(/^git clone /);
    const unknown = resolveLab('nope', tmp);
    expect(unknown.ok).toBe(false);
    expect(unknown.available.map((a) => a.id)).toContain('effective-access');
  });

  it('every referenced script exists in this checkout', () => {
    for (const id of ['effective-access', 'mcp-001', 'mcp-002', 'mcp-003', 'mcp-004']) {
      const cmd = resolveLab(id, repoRoot).commands!.join(' ');
      const script = /(reports|reproductions)\/[\w./-]+\.sh/.exec(cmd)![0];
      expect(fs.existsSync(path.join(repoRoot, script)), script).toBe(true);
    }
  });
});

describe('mcp-watchdog record', () => {
  it('needs a log and a server command', () => {
    expect(() => parseRecordArgs(['--', 'node'])).toThrow('exactly one of --log');
    expect(() => parseRecordArgs(['--log', 'a', '--log-dir', 'b', '--', 'node'])).toThrow(
      'exactly one of --log',
    );
    expect(() => parseRecordArgs(['--log', 'x.jsonl'])).toThrow('server command after --');
    expect(proxyArgv(parseRecordArgs(['--log', 'x.jsonl', '--', 'node', 's.js']), tmp)).toEqual([
      '--log',
      path.join(tmp, 'x.jsonl'),
      '--',
      'node',
      's.js',
    ]);
  });

  it('--log-dir gives every launch its own file', () => {
    const parsed = parseRecordArgs(['--log-dir', 'rec', '--session', 'my fs', '--', 'node']);
    const at = new Date('2026-12-27T12:00:00.123Z');
    expect(proxyArgv(parsed, tmp, at, 41)).toEqual([
      '--log',
      path.join(tmp, 'rec', 'my_fs-2026-12-27T12-00-00-123Z-41.jsonl'),
      '--session',
      'my fs',
      '--',
      'node',
    ]);
    expect(proxyArgv(parsed, tmp, at, 42)[1]).not.toBe(proxyArgv(parsed, tmp, at, 41)[1]);
  });

  it('sits between a real client and server, forwarding unchanged and recording to --log', async () => {
    vi.restoreAllMocks();
    const logPath = path.join(tmp, 'recordings', 'fs.jsonl');
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) if (typeof v === 'string') env[k] = v;
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [
        tsxCli,
        cliMain,
        'record',
        '--log',
        logPath,
        '--session',
        'cli-record',
        '--',
        process.execPath,
        tsxCli,
        fakeServer,
      ],
      cwd: repoRoot,
      env,
      stderr: 'pipe',
    });
    const client = new Client({ name: 'record-unit', version: '1.0.0' }, { capabilities: {} });
    await client.connect(transport);
    try {
      const { tools } = await client.listTools();
      expect(tools.length).toBeGreaterThan(0);
    } finally {
      await client.close();
    }
    const deadline = Date.now() + 20_000;
    let kinds: string[] = [];
    while (Date.now() < deadline) {
      kinds = fs.existsSync(logPath)
        ? parseWireTapLog(fs.readFileSync(logPath, 'utf8')).records.map((r) => r.kind)
        : [];
      if (kinds.includes('session_end')) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(kinds[0]).toBe('session_start');
    expect(kinds).toContain('frame');
    expect(kinds).toContain('session_end');
    const start = parseWireTapLog(fs.readFileSync(logPath, 'utf8')).records[0]!;
    expect(start.kind === 'session_start' && start.session).toBe('cli-record');
  }, 60_000);
});
