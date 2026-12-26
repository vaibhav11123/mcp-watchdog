import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { HostInstallRecord } from '../../../../packages/reliability-bench/src/effectiveAccess/x1/report';
import { sriSha256 } from '../../../../packages/reliability-bench/src/hygiene/pinnedInstall';
import {
  defaultRoot,
  findInstallDir,
  linkBins,
  lockKey,
  staleHosts,
} from '../../../../scripts/provision-host-clis';

const temps: string[] = [];
function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'provision-host-clis-'));
  temps.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of temps.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function record(host: HostInstallRecord['host'], binarySha256: string | null): HostInstallRecord {
  return {
    host,
    npmPackage: host,
    version: '1.0.0',
    reportedVersion: '1.0.0',
    integrity: null,
    binarySha256,
  };
}

describe('provision-host-clis', () => {
  it('roots under XDG_DATA_HOME, else ~/.local/share', () => {
    expect(defaultRoot({ XDG_DATA_HOME: '/data' }, '/home/u')).toBe(
      path.join('/data', 'mcp-watchdog', 'host-clis'),
    );
    expect(defaultRoot({}, '/home/u')).toBe(
      path.join('/home/u', '.local', 'share', 'mcp-watchdog', 'host-clis'),
    );
  });

  it('keys the install dir by the lockfile digest', () => {
    const a = lockKey(`sha256-${Buffer.alloc(32, 1).toString('base64')}`);
    expect(a).toBe('0101010101010101');
    expect(lockKey(`sha256-${Buffer.alloc(32, 2).toString('base64')}`)).not.toBe(a);
  });

  it('finds only a completed install', () => {
    const versionDir = tempDir();
    expect(findInstallDir(versionDir, '2.1.358')).toBeNull();
    const dir = path.join(versionDir, '_anthropic-ai_claude-code-2.1.358');
    fs.mkdirSync(path.join(dir, 'node_modules'), { recursive: true });
    expect(findInstallDir(versionDir, '2.1.358')).toBe(dir);
    expect(findInstallDir(versionDir, '2.1.359')).toBeNull();
  });

  it('reuses an install only when every binary matches the ea-x1 record', () => {
    const dir = tempDir();
    const bins = Object.fromEntries(
      (['claude', 'codex', 'gemini-cli'] as const).map((host) => {
        const file = path.join(dir, host);
        fs.writeFileSync(file, `${host} binary`);
        return [host, file];
      }),
    );
    const lookup = (_dir: string, host: HostInstallRecord['host']) => bins[host] ?? null;
    const recorded = (['claude', 'codex', 'gemini-cli'] as const).map((host) =>
      record(host, sriSha256(bins[host])),
    );
    expect(staleHosts(dir, recorded, lookup)).toEqual([]);

    fs.writeFileSync(bins.codex, 'upgraded codex');
    expect(staleHosts(dir, recorded, lookup)).toEqual(['codex']);

    const missing = (_dir: string, host: HostInstallRecord['host']) =>
      host === 'gemini-cli' ? null : lookup(_dir, host);
    expect(staleHosts(dir, recorded.slice(0, 2), missing)).toEqual(['codex', 'gemini-cli']);
  });

  describe.skipIf(process.platform === 'win32')('links', () => {
    it('points ROOT/bin at the install and replaces its own stale links', () => {
      const installDir = tempDir();
      const binDir = path.join(tempDir(), 'bin');
      const dotBin = path.join(installDir, 'node_modules', '.bin');
      fs.mkdirSync(dotBin, { recursive: true });
      for (const name of ['claude', 'codex', 'gemini'])
        fs.writeFileSync(path.join(dotBin, name), name);
      fs.mkdirSync(binDir);
      fs.symlinkSync('/nonexistent/claude', path.join(binDir, 'claude'));

      const links = linkBins(binDir, installDir);
      expect(Object.keys(links).sort()).toEqual(['claude', 'codex', 'gemini']);
      for (const name of ['claude', 'codex', 'gemini']) {
        expect(fs.readlinkSync(path.join(binDir, name))).toBe(path.join(dotBin, name));
      }
    });

    it('refuses an install without a CLI', () => {
      const installDir = tempDir();
      fs.mkdirSync(path.join(installDir, 'node_modules', '.bin'), { recursive: true });
      expect(() => linkBins(path.join(tempDir(), 'bin'), installDir)).toThrow(/claude missing/);
    });
  });
});
