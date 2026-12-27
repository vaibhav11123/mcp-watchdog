import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { normalizeServerEntry, watchdogLayers } from '../../src/config-core';
import {
  applyGuardWrapToConfigFile,
  isGuardedRawEntry,
  previewGuardWrapForConfig,
  unwrapGuardInConfigFile,
} from '../../src/guardConfigEdit';
import {
  applyRecordWrapToConfigFile,
  isRecordingRawEntry,
  previewRecordWrapForConfig,
  unwrapRecordInConfigFile,
} from '../../src/recordConfigEdit';

const CLI = '/ext/dist/cli.js';
const NODE = '/usr/bin/node';
const LOG_DIR = '/w/.mcp-watchdog/recordings/fs';

const fsEntry = {
  command: 'npx',
  args: ['-y', '@modelcontextprotocol/server-filesystem', '/work'],
  env: { API_TOKEN: 'value-never-shown' },
  cwd: '/work',
};
const otherEntry = { command: 'other-server', args: ['--keep'], env: { OTHER: 'x' } };

function originalConfig(): Record<string, unknown> {
  return {
    $schema: 'https://example.invalid/mcp.schema.json',
    servers: { fs: fsEntry, other: otherEntry },
    inputs: [{ id: 'token', type: 'promptString', password: true }],
  };
}

const serialize = (v: unknown) => JSON.stringify(v, null, 2) + '\n';

/** The one composed shape both enable orders must produce: host → record → guard → server. */
const composedArgs = [
  CLI,
  'record',
  '--log-dir',
  LOG_DIR,
  '--session',
  'fs',
  '--',
  NODE,
  CLI,
  'guard',
  '--',
  'npx',
  ...fsEntry.args,
];

type Step = 'guard' | 'record' | 'stop' | 'unguard';

const ORDERS: ReadonlyArray<readonly [Step, Step, Step, Step]> = [
  ['guard', 'record', 'stop', 'unguard'],
  ['guard', 'record', 'unguard', 'stop'],
  ['record', 'guard', 'stop', 'unguard'],
  ['record', 'guard', 'unguard', 'stop'],
];

let tmp: string;
let configPath: string;
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'guard-compose-'));
  configPath = path.join(tmp, '.vscode', 'mcp.json');
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
});
afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

const read = () => JSON.parse(fs.readFileSync(configPath, 'utf8'));
const kinds = () => watchdogLayers(read().servers.fs).layers.map((l) => l.kind);

function runOrder(order: readonly Step[], editMeanwhile: boolean) {
  const backups: string[] = [];
  let guardBackup: string | undefined;
  const restoredFrom: string[] = [];
  for (const [i, step] of order.entries()) {
    if (step === 'guard') {
      const r = applyGuardWrapToConfigFile({
        workspaceRoot: tmp,
        configPath,
        serverName: 'fs',
        nodeExecutable: NODE,
        cliEntryPath: CLI,
      });
      expect(r.ok, JSON.stringify(r)).toBe(true);
      if (r.ok) backups.push((guardBackup = r.backupPath));
    } else if (step === 'record') {
      const r = applyRecordWrapToConfigFile({
        workspaceRoot: tmp,
        configPath,
        serverName: 'fs',
        nodeExecutable: NODE,
        cliEntryPath: CLI,
        logDir: LOG_DIR,
      });
      expect(r.ok, JSON.stringify(r)).toBe(true);
      if (r.ok) backups.push(r.backupPath);
    } else if (step === 'stop') {
      const r = unwrapRecordInConfigFile({ configPath, serverName: 'fs' });
      expect(r.ok, JSON.stringify(r)).toBe(true);
    } else {
      const r = unwrapGuardInConfigFile({
        workspaceRoot: tmp,
        configPath,
        serverName: 'fs',
        backupPath: guardBackup,
      });
      expect(r.ok, JSON.stringify(r)).toBe(true);
      if (r.ok) restoredFrom.push(r.restoredFrom);
    }
    if (i === 1) {
      expect(read().servers.fs.args).toEqual(composedArgs);
      expect(read().servers.fs.command).toBe(NODE);
      expect(normalizeServerEntry(read().servers.fs)).toEqual({
        type: 'stdio',
        command: 'npx',
        args: fsEntry.args,
        env: fsEntry.env,
        cwd: fsEntry.cwd,
      });
      if (editMeanwhile) {
        const cfg = read();
        cfg.servers.added = { command: 'added-meanwhile' };
        fs.writeFileSync(configPath, serialize(cfg));
      }
    }
    if (i === 2) {
      expect(kinds()).toEqual(step === 'stop' ? ['guard'] : ['record']);
    }
  }
  return { backups, restoredFrom };
}

describe('ADR 0008: investigations compose with Catalog Guard', () => {
  for (const order of ORDERS) {
    const name = order.join(' → ');

    it(`${name} restores the original file byte-for-byte`, () => {
      const original = serialize(originalConfig());
      fs.writeFileSync(configPath, original);
      const { backups } = runOrder(order, false);
      expect(fs.readFileSync(configPath, 'utf8')).toBe(original);
      expect(new Set(backups).size).toBe(2);
      for (const b of backups) expect(fs.existsSync(b)).toBe(true);
      expect(fs.readFileSync(configPath, 'utf8')).not.toContain('record');
    });

    it(`${name} keeps an entry added meanwhile and every unrelated key`, () => {
      fs.writeFileSync(configPath, serialize(originalConfig()));
      const { restoredFrom } = runOrder(order, true);
      const expected = originalConfig();
      (expected.servers as Record<string, unknown>).added = { command: 'added-meanwhile' };
      expect(fs.readFileSync(configPath, 'utf8')).toBe(serialize(expected));
      expect(restoredFrom).toEqual(['unwrap']);
    });
  }

  it('Catalog Guard comes back from its backup only when that changes nothing else', () => {
    const original = serialize(originalConfig());
    fs.writeFileSync(configPath, original);
    expect(runOrder(['guard', 'record', 'stop', 'unguard'], false).restoredFrom).toEqual([
      'backup',
    ]);
    fs.writeFileSync(configPath, original);
    // The guard's backup here holds the recorded entry: restoring it would restart recording.
    expect(runOrder(['record', 'guard', 'stop', 'unguard'], false).restoredFrom).toEqual([
      'unwrap',
    ]);
  });

  it('reports the composed entry as both recorded and guarded', () => {
    const entry = { ...fsEntry, command: NODE, args: composedArgs };
    expect(isRecordingRawEntry(entry)).toBe(true);
    expect(isGuardedRawEntry(entry)).toBe(true);
  });
});

describe('layers Watchdog does not recognise are left untouched', () => {
  const base = {
    configPath: '/w/.vscode/mcp.json',
    serverName: 'fs',
    nodeExecutable: NODE,
    cliEntryPath: CLI,
  };
  const guardOutsideRecorder = {
    ...fsEntry,
    command: NODE,
    args: [CLI, 'guard', '--', NODE, CLI, 'record', '--log-dir', LOG_DIR, '--', 'npx'],
  };
  const recorderWithoutServer = {
    ...fsEntry,
    command: NODE,
    args: [CLI, 'record', '--log-dir', LOG_DIR, '--'],
  };
  const doubleRecorder = {
    ...fsEntry,
    command: NODE,
    args: [CLI, 'record', '--log-dir', LOG_DIR, '--', NODE, CLI, 'record', '--log', 'x', '--', 'a'],
  };
  const raw = (entry: unknown) => JSON.stringify({ servers: { fs: entry } });

  it('refuses to add either layer, with a reason', () => {
    for (const entry of [guardOutsideRecorder, recorderWithoutServer]) {
      const g = previewGuardWrapForConfig({ ...base, rawJson: raw(entry) });
      expect(g).toMatchObject({ ok: false, reason: 'unrecognised_wrapper' });
      if (!g.ok) expect(g.detail).toContain('Watchdog leaves it untouched');
    }
    for (const entry of [guardOutsideRecorder]) {
      const r = previewRecordWrapForConfig({ ...base, logDir: LOG_DIR, rawJson: raw(entry) });
      expect(r).toMatchObject({ ok: false, reason: 'unrecognised_wrapper' });
    }
    const g2 = previewGuardWrapForConfig({ ...base, rawJson: raw(doubleRecorder) });
    expect(g2).toMatchObject({ ok: false, reason: 'unrecognised_wrapper' });
    if (!g2.ok) expect(g2.detail).toContain('record → record → server');
  });

  it('refuses to remove a layer and leaves the file as it was', () => {
    configPath = path.join(tmp, 'mcp.json');
    for (const entry of [guardOutsideRecorder, doubleRecorder, recorderWithoutServer]) {
      const before = serialize({ servers: { fs: entry } });
      fs.writeFileSync(configPath, before);
      expect(unwrapRecordInConfigFile({ configPath, serverName: 'fs' }).ok).toBe(false);
      expect(unwrapGuardInConfigFile({ workspaceRoot: tmp, configPath, serverName: 'fs' }).ok).toBe(
        false,
      );
      expect(fs.readFileSync(configPath, 'utf8')).toBe(before);
    }
  });

  it('a different tool named guard or record is an ordinary server', () => {
    const other = { command: NODE, args: ['/x/other.js', 'guard', '--', 'a'] };
    const g = previewGuardWrapForConfig({ ...base, rawJson: raw(other) });
    expect(g.ok).toBe(true);
    expect(watchdogLayers(other).layers).toEqual([]);
  });
});
