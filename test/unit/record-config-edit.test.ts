import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { normalizeServerEntry, recorderUpstream } from '../../src/config-core';
import { previewGuardWrapForConfig } from '../../src/guardConfigEdit';
import {
  applyRecordWrapToConfigFile,
  isRecordingRawEntry,
  launchLogsSince,
  previewRecordWrapForConfig,
  unwrapRecordInConfigFile,
} from '../../src/recordConfigEdit';

const CLI = '/ext/dist/cli.js';
const NODE = '/usr/bin/node';

const fsEntry = {
  command: 'npx',
  args: ['-y', '@modelcontextprotocol/server-filesystem', '/work'],
  env: { API_TOKEN: 'value-never-shown' },
};

function config(entry: unknown = fsEntry): string {
  return JSON.stringify({ servers: { fs: entry, other: { command: 'other-server' } } });
}

function recorded(logDir = '/w/.mcp-watchdog/recordings/fs') {
  return {
    ...fsEntry,
    command: NODE,
    args: [CLI, 'record', '--log-dir', logDir, '--session', 'fs', '--', 'npx', ...fsEntry.args],
  };
}

let tmp: string;
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'record-edit-'));
});
afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('recorder-wrapped mcp.json entries', () => {
  it('recognises the record wrapper and nothing else', () => {
    expect(recorderUpstream(recorded())).toEqual({
      command: 'npx',
      args: fsEntry.args,
      env: fsEntry.env,
      cwd: undefined,
    });
    expect(recorderUpstream(fsEntry)).toBeNull();
    const guarded = { command: NODE, args: [CLI, 'guard', '--', 'npx', 'record'] };
    expect(recorderUpstream(guarded)).toBeNull();
    expect(
      recorderUpstream({ command: NODE, args: ['/x/other.js', 'record', '--', 'a'] }),
    ).toBeNull();
    expect(
      recorderUpstream({
        command: NODE,
        args: ['C:\\ext\\bin\\mcp-watchdog.mjs', 'record', '--', 'a'],
      }),
    ).toMatchObject({ command: 'a', args: [] });
  });

  it("Watchdog's own monitor connects to the upstream, not the recorder", () => {
    expect(normalizeServerEntry(recorded())).toEqual({
      type: 'stdio',
      command: 'npx',
      args: fsEntry.args,
      env: fsEntry.env,
      cwd: undefined,
    });
  });
});

describe('previewRecordWrapForConfig', () => {
  const base = {
    configPath: '/w/.vscode/mcp.json',
    serverName: 'fs',
    nodeExecutable: NODE,
    cliEntryPath: CLI,
    logDir: '/w/.mcp-watchdog/recordings/fs',
  };

  it('wraps a stdio server with one log per launch and names env keys only', () => {
    const p = previewRecordWrapForConfig({ ...base, rawJson: config() });
    expect(p.ok).toBe(true);
    if (!p.ok) return;
    expect(p.wrappedEntry).toEqual(recorded());
    expect(p.beforeSummary).toContain('(env keys: API_TOKEN)');
    expect(p.afterSummary).toContain('record --log-dir /w/.mcp-watchdog/recordings/fs');
    expect(`${p.beforeSummary}${p.afterSummary}`).not.toContain('value-never-shown');
  });

  it('refuses HTTP servers and recorded servers', () => {
    const http = previewRecordWrapForConfig({ ...base, rawJson: config({ url: 'https://x' }) });
    expect(http).toMatchObject({ ok: false, reason: 'not_stdio' });
    const again = previewRecordWrapForConfig({ ...base, rawJson: config(recorded()) });
    expect(again).toMatchObject({ ok: false, reason: 'already_recording' });
    expect(previewRecordWrapForConfig({ ...base, rawJson: '{' })).toMatchObject({
      ok: false,
      reason: 'malformed_config',
    });
  });

  it('records a Catalog Guard server around the guard, recorder outermost', () => {
    const guarded = { command: NODE, args: [CLI, 'guard', '--', 'npx'] };
    const g = previewRecordWrapForConfig({ ...base, rawJson: config(guarded) });
    expect(g.ok).toBe(true);
    if (!g.ok) return;
    expect(g.wrappedEntry.args).toEqual([
      CLI,
      'record',
      '--log-dir',
      base.logDir,
      '--session',
      'fs',
      '--',
      NODE,
      CLI,
      'guard',
      '--',
      'npx',
    ]);
  });

  it('Catalog Guard on a recorded server goes inside the recorder', () => {
    const g = previewGuardWrapForConfig({
      rawJson: config(recorded()),
      configPath: base.configPath,
      serverName: 'fs',
      nodeExecutable: NODE,
      cliEntryPath: CLI,
    });
    expect(g.ok).toBe(true);
    if (!g.ok) return;
    expect(g.wrappedEntry.command).toBe(NODE);
    expect((g.wrappedEntry.args as string[]).slice(0, 2)).toEqual([CLI, 'record']);
    expect(recorderUpstream(g.wrappedEntry)).toMatchObject({
      command: NODE,
      args: [CLI, 'guard', '--', 'npx', ...fsEntry.args],
    });
  });
});

describe('apply and unwrap', () => {
  it('round-trips the entry, keeps other edits and removes only the env keys the wrap added', () => {
    const configPath = path.join(tmp, '.vscode', 'mcp.json');
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    fs.writeFileSync(configPath, config());
    const logDir = path.join(tmp, '.mcp-watchdog', 'recordings', 'fs');

    const applied = applyRecordWrapToConfigFile({
      workspaceRoot: tmp,
      configPath,
      serverName: 'fs',
      nodeExecutable: NODE,
      cliEntryPath: CLI,
      logDir,
      extraEnv: { ELECTRON_RUN_AS_NODE: '1' },
    });
    expect(applied.ok).toBe(true);
    if (!applied.ok) return;
    expect(fs.existsSync(applied.backupPath)).toBe(true);
    const wrapped = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    expect(isRecordingRawEntry(wrapped.servers.fs)).toBe(true);
    expect(Object.keys(wrapped.servers.fs.env)).toEqual(['API_TOKEN', 'ELECTRON_RUN_AS_NODE']);

    wrapped.servers.added = { command: 'added-meanwhile' };
    fs.writeFileSync(configPath, JSON.stringify(wrapped));
    const res = unwrapRecordInConfigFile({
      configPath,
      serverName: 'fs',
      addedEnvKeys: ['ELECTRON_RUN_AS_NODE'],
    });
    expect(res.ok).toBe(true);
    const after = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    expect(after.servers.fs).toEqual(fsEntry);
    expect(after.servers.added).toEqual({ command: 'added-meanwhile' });

    expect(unwrapRecordInConfigFile({ configPath, serverName: 'fs' })).toMatchObject({ ok: false });
  });
});

describe('launchLogsSince', () => {
  it('returns the non-empty launch logs written since the investigation started', () => {
    const dir = path.join(tmp, 'rec');
    fs.mkdirSync(dir);
    const old = path.join(dir, 'fs-a.jsonl');
    fs.writeFileSync(old, '{}\n');
    const past = new Date(Date.now() - 3_600_000);
    fs.utimesSync(old, past, past);
    const started = new Date(Date.now() - 60_000).toISOString();
    fs.writeFileSync(path.join(dir, 'fs-c.jsonl'), '{}\n');
    fs.writeFileSync(path.join(dir, 'fs-b.jsonl'), '{}\n');
    fs.writeFileSync(path.join(dir, 'fs-empty.jsonl'), '');
    fs.writeFileSync(path.join(dir, 'notes.txt'), 'x');
    expect(launchLogsSince(dir, started).map((f) => path.basename(f))).toEqual([
      'fs-b.jsonl',
      'fs-c.jsonl',
    ]);
    expect(launchLogsSince(path.join(tmp, 'missing'), started)).toEqual([]);
  });
});
