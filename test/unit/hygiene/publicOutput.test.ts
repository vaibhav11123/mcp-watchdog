import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  liveRedactionContext,
  PublicRedactor,
  scanPublicFile,
  scanPublicText,
  summarizeLeaks,
} from '../../../packages/reliability-bench/src/hygiene/publicOutput';

const temps: string[] = [];

afterEach(() => {
  for (const dir of temps.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const BOOT_ID = '0f1e2d3c-4b5a-4969-8877-665544332211';
const OTHER_UUID = 'A1B2C3D4-E5F6-4789-9ABC-DEF012345678';
const MACHINE = 'ab'.repeat(32);
const OTHER_HEX = 'cd'.repeat(32);
const DIGEST = 'ef'.repeat(32);

function redactor(): PublicRedactor {
  return new PublicRedactor({
    workspaceRoots: ['/agent/repos/mcp-watchdog'],
    homeDirs: ['/home/ubuntu'],
    tempDirs: ['/tmp'],
    bootIds: [BOOT_ID],
    hostnames: ['ip-10-0-3-17'],
    machineIdSha256s: [MACHINE],
  });
}

describe('public-output redactor', () => {
  it('replaces workspace, home and temp paths with labels', () => {
    const out = redactor().text(
      'cwd /agent/repos/mcp-watchdog/.m014-work/a, config /home/ubuntu/.gemini/settings.json, unit /tmp/wd-x/b',
    );
    expect(out).toBe(
      'cwd [workspace]/.m014-work/a, config ~/.gemini/settings.json, unit [tmp]/wd-x/b',
    );
  });

  it('does not treat a longer sibling path as the workspace', () => {
    const out = redactor().text('/agent/repos/mcp-watchdog-ops/STATUS.md');
    expect(out).toBe('[agent]/repos/mcp-watchdog-ops/STATUS.md');
  });

  it('replaces unknown home, Users and agent paths generically', () => {
    const out = redactor().text(
      '/home/alice/x /Users/bob/y C:\\Users\\carol\\z C:\\\\Users\\\\dave\\\\w /agent/other',
    );
    expect(out).toBe('~/x ~/y ~\\z ~\\\\w [agent]/other');
  });

  it('labels boot id, machine id, hostname, UUIDs and bare 64-hex ids by ordinal', () => {
    const r = redactor();
    const out = r.text(
      `boot ${BOOT_ID} machine ${MACHINE} host ip-10-0-3-17 thread ${OTHER_UUID} id ${OTHER_HEX} again ${OTHER_UUID.toLowerCase()}`,
    );
    expect(out).toBe(
      'boot boot-1 machine machine-1 host host-1 thread uuid-1 id id64-1 again uuid-1',
    );
  });

  it('keeps labelled content digests verifiable', () => {
    const text = `digest sha256:${DIGEST} sri sha256-C3WosDyLuKnD15kah58tQC9j1jDIAHJij5HAjY1hDqs=`;
    expect(redactor().text(text)).toBe(text);
  });

  it('does not rewrite prose when the hostname is an ordinary word', () => {
    const r = new PublicRedactor({ hostnames: ['cursor'] });
    expect(r.text('the cursor agent')).toBe('the cursor agent');
    expect(r.value({ hostname: 'cursor', note: 'cursor' })).toEqual({
      hostname: 'host-1',
      note: 'cursor',
    });
  });

  it('labels PIDs in JSON values, JSON text and prose consistently', () => {
    const r = redactor();
    const value = r.value({
      pid: 4242,
      ppid: 1,
      hostPid: '4242',
      startId: '123:1',
      children: [{ pid: 777 }],
    });
    expect(value).toEqual({
      pid: 'pid-1',
      ppid: 'pid-2',
      hostPid: 'pid-1',
      startId: '123:1',
      children: [{ pid: 'pid-3' }],
    });
    expect(r.text('{"pid": 777, "note": "child pid=4242 exited"}')).toBe(
      '{"pid": "pid-3", "note": "child pid-1 exited"}',
    );
    expect(JSON.parse(r.text(JSON.stringify({ pid: 99 })))).toEqual({ pid: 'pid-4' });
  });

  it('labels identity fields in JSON values and raw JSON text', () => {
    const r = redactor();
    const identity = {
      machineIdSha256: OTHER_HEX,
      bootId: OTHER_UUID,
      hostname: 'worker-a',
      cpuModel: 'x',
    };
    expect(r.value({ identity })).toEqual({
      identity: {
        machineIdSha256: 'machine-2',
        bootId: 'boot-2',
        hostname: 'host-2',
        cpuModel: 'x',
      },
    });
    expect(r.text(JSON.stringify(identity))).toBe(
      '{"machineIdSha256":"machine-2","bootId":"boot-2","hostname":"host-2","cpuModel":"x"}',
    );
  });

  it('redacts object keys and is deterministic across instances', () => {
    const input = { '/home/ubuntu/a': [OTHER_UUID, { pid: 5 }], other: OTHER_HEX };
    const a = redactor().value(input);
    const b = redactor().value(input);
    expect(a).toEqual(b);
    expect(Object.keys(a)).toEqual(['~/a', 'other']);
  });

  it('leaves nothing the scan flags in a messy packet', () => {
    const packet = {
      cwd: '/agent/repos/mcp-watchdog/.m014-work/wd-m014-gemini-AbC123',
      home: '/home/ubuntu/.codex',
      user: '/Users/someone/Library',
      session: OTHER_UUID,
      identity: { machineIdSha256: MACHINE, bootId: BOOT_ID, hostname: 'ip-10-0-3-17' },
      trace: `pid 31337 read /agent/repos/mcp-watchdog/a.txt (${OTHER_HEX})`,
      provenance: { entrySha256: `sha256:${DIGEST}` },
    };
    const text = JSON.stringify(redactor().value(packet), null, 2);
    expect(scanPublicText(text)).toEqual([]);
  });

  it('builds a live context for this machine', () => {
    const context = liveRedactionContext(['/some/repo']);
    expect(context.workspaceRoots).toEqual(['/some/repo']);
    expect(context.homeDirs).toEqual([os.homedir()]);
    const out = new PublicRedactor(context).text(path.join(os.homedir(), 'x'));
    expect(out.startsWith('~')).toBe(true);
  });
});

describe('public-output scan', () => {
  it('flags each forbidden spelling by kind and line, without the matched text', () => {
    const text = [
      'clean line',
      'path /agent/repos/x',
      'home /home/u/y and /Users/v/z',
      `ids ${OTHER_UUID} ${OTHER_HEX}`,
      `digest sha256:${DIGEST}`,
    ].join('\n');
    const leaks = scanPublicText(text);
    expect(leaks).toEqual([
      { kind: 'agent-path', line: 2 },
      { kind: 'home-path', line: 3 },
      { kind: 'users-path', line: 3 },
      { kind: 'hex64', line: 4 },
      { kind: 'uuid', line: 4 },
    ]);
    const summary = summarizeLeaks(leaks);
    expect(summary).toBe(
      '1 agent-path, 1 hex64, 1 home-path, 1 users-path, 1 uuid (first at line 2)',
    );
    expect(summary).not.toContain(OTHER_UUID);
  });

  it('does not flag 64 hex chars inside a longer hex run', () => {
    expect(scanPublicText('ab'.repeat(64))).toEqual([]);
  });

  it('scans binary media for the same ASCII spellings', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'public-scan-'));
    temps.push(dir);
    const file = path.join(dir, 'frame.png');
    fs.writeFileSync(
      file,
      Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff]), Buffer.from('/home/u/')]),
    );
    expect(scanPublicFile(file)).toEqual([{ kind: 'home-path', line: 1 }]);
  });

  it('reports clean when nothing is found', () => {
    expect(summarizeLeaks([])).toBe('clean');
  });
});
