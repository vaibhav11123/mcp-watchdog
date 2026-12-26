import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { isSecretName } from '../../../packages/reliability-bench/src/hygiene/childEnv';
import { isInside } from '../../../packages/reliability-bench/src/hygiene/workDirs';
import {
  installFromLock,
  NPM_CI_ARGS,
  readLockedPackage,
  recordHostBinary,
  sriSha256,
  type Runner,
} from '../../../packages/reliability-bench/src/hygiene/pinnedInstall';
import type { ExecOptions } from '../../../packages/reliability-bench/src/swarm/exec';

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const PINS = path.join(REPO_ROOT, 'reports', 'effective-access', 'protocol-reference', 'pins');
const SERVER = '@modelcontextprotocol/server-filesystem';
const INTEGRITY_250 =
  'sha512-9G1lYOkaOFKsEOy5Uqewkk/343GcPCcRJdJ+dzGq7jqmre3U0zLdvgyXoe9MNIZb9cAOGFaMPin5vQBD0r+2AQ==';
const ENTRY_TEXT = 'console.log("pinned server");\n';

const temps: string[] = [];

afterEach(() => {
  for (const dir of temps.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hygiene-pin-'));
  temps.push(dir);
  return dir;
}

/** Stands in for `npm ci`: lays out node_modules from the copied lockfile. */
function fakeNpm(
  calls: Array<{ argv: string[]; options: ExecOptions }>,
  tweak: { hiddenIntegrity?: string; installedVersion?: string; status?: number } = {},
): Runner {
  return async (argv, options) => {
    calls.push({ argv, options });
    const lock = JSON.parse(
      fs.readFileSync(path.join(options.cwd, 'package-lock.json'), 'utf8'),
    ) as { packages: Record<string, { version: string; integrity: string }> };
    const entry = lock.packages[`node_modules/${SERVER}`]!;
    const pkgDir = path.join(options.cwd, 'node_modules', ...SERVER.split('/'));
    fs.mkdirSync(path.join(pkgDir, 'dist'), { recursive: true });
    fs.writeFileSync(
      path.join(pkgDir, 'package.json'),
      JSON.stringify({ name: SERVER, version: tweak.installedVersion ?? entry.version }),
    );
    fs.writeFileSync(path.join(pkgDir, 'dist', 'index.js'), ENTRY_TEXT);
    fs.writeFileSync(
      path.join(options.cwd, 'node_modules', '.package-lock.json'),
      JSON.stringify({
        packages: {
          [`node_modules/${SERVER}`]: {
            version: entry.version,
            integrity: tweak.hiddenIntegrity ?? entry.integrity,
          },
        },
      }),
    );
    return {
      status: tweak.status ?? 0,
      signal: null,
      timedOut: false,
      aborted: false,
      stdout: '',
      stderr: tweak.status ? 'npm ERR! integrity checksum failed' : '',
      durationMs: 1,
    };
  };
}

describe('committed lockfile pins', () => {
  it('reads the pinned integrity of server-filesystem 2.5.0', () => {
    expect(readLockedPackage(path.join(PINS, 'server-filesystem-2.5.0'), SERVER)).toEqual({
      name: SERVER,
      version: '2.5.0',
      integrity: INTEGRITY_250,
    });
  });

  it('refuses a lockfile that does not pin the package', () => {
    expect(() =>
      readLockedPackage(path.join(PINS, 'server-filesystem-2.5.0'), '@example/absent'),
    ).toThrow(/does not pin/);
  });
});

describe('installFromLock', () => {
  it('runs npm ci outside the repo with the allow-listed env and records provenance', async () => {
    const calls: Array<{ argv: string[]; options: ExecOptions }> = [];
    const lockDir = path.join(PINS, 'server-filesystem-2.5.0');
    const install = await installFromLock({
      repoRoot: REPO_ROOT,
      lockDir,
      packageName: SERVER,
      expectedVersion: '2.5.0',
      expectedIntegrity: INTEGRITY_250,
      installRoot: tempDir(),
      run: fakeNpm(calls),
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.argv).toEqual([...NPM_CI_ARGS]);
    expect(isInside(calls[0]!.options.cwd, REPO_ROOT)).toBe(false);
    expect(calls[0]!.options.timeoutMs).toBeGreaterThan(0);
    const childNames = Object.keys(calls[0]!.options.env ?? {});
    expect(childNames.filter((name) => isSecretName(name))).toEqual([]);
    expect(install.record).toEqual({
      package: SERVER,
      version: '2.5.0',
      lockfileIntegrity: INTEGRITY_250,
      lockfileSha256: sriSha256(path.join(lockDir, 'package-lock.json')),
      installedVersion: '2.5.0',
      entry: 'dist/index.js',
      entrySha256: `sha256-${createHash('sha256').update(ENTRY_TEXT).digest('base64')}`,
      installMethod:
        'npm ci --ignore-scripts from the committed lockfile into a temp dir outside the repository',
    });
    expect(fs.readFileSync(install.entryPath, 'utf8')).toBe(ENTRY_TEXT);
  });

  it('creates its own temp install dir when none is given', async () => {
    const install = await installFromLock({
      repoRoot: REPO_ROOT,
      lockDir: path.join(PINS, 'server-filesystem-2.6.0'),
      packageName: SERVER,
      run: fakeNpm([]),
    });
    temps.push(install.installDir);
    expect(isInside(install.installDir, os.tmpdir())).toBe(true);
    expect(install.record.version).toBe('2.6.0');
  });

  it('refuses an install dir inside the repository', async () => {
    await expect(
      installFromLock({
        repoRoot: REPO_ROOT,
        lockDir: path.join(PINS, 'server-filesystem-2.5.0'),
        packageName: SERVER,
        installRoot: path.join(REPO_ROOT, 'node_modules', '.cache', 'never-created'),
        run: fakeNpm([]),
      }),
    ).rejects.toThrow(/inside the repository/);
  });

  it('refuses a lockfile whose integrity differs from the recorded one', async () => {
    await expect(
      installFromLock({
        repoRoot: REPO_ROOT,
        lockDir: path.join(PINS, 'server-filesystem-2.6.0'),
        packageName: SERVER,
        expectedIntegrity: INTEGRITY_250,
        installRoot: tempDir(),
        run: fakeNpm([]),
      }),
    ).rejects.toThrow(/recorded integrity/);
  });

  it('fails when npm installed something other than the pinned entry', async () => {
    await expect(
      installFromLock({
        repoRoot: REPO_ROOT,
        lockDir: path.join(PINS, 'server-filesystem-2.5.0'),
        packageName: SERVER,
        installRoot: tempDir(),
        run: fakeNpm([], { hiddenIntegrity: 'sha512-other' }),
      }),
    ).rejects.toThrow(/pinned integrity/);
    await expect(
      installFromLock({
        repoRoot: REPO_ROOT,
        lockDir: path.join(PINS, 'server-filesystem-2.5.0'),
        packageName: SERVER,
        installRoot: tempDir(),
        run: fakeNpm([], { installedVersion: '9.9.9' }),
      }),
    ).rejects.toThrow(/different version/);
  });

  it('reports a failed npm ci with its exit and stderr tail', async () => {
    await expect(
      installFromLock({
        repoRoot: REPO_ROOT,
        lockDir: path.join(PINS, 'server-filesystem-2.5.0'),
        packageName: SERVER,
        installRoot: tempDir(),
        run: fakeNpm([], { status: 1 }),
      }),
    ).rejects.toThrow(/command exited 1[\s\S]*integrity checksum failed/);
  });
});

describe('recordHostBinary', () => {
  it('records the sha256, size and reported version of a real binary', async () => {
    const record = await recordHostBinary('node', process.execPath);
    const resolved = fs.realpathSync(process.execPath);
    expect(record).toEqual({
      name: 'node',
      file: path.basename(resolved),
      sha256: sriSha256(resolved),
      sizeBytes: fs.statSync(resolved).size,
      version: process.version,
    });
  });

  it('records a null version when the binary does not answer', async () => {
    const record = await recordHostBinary('node', process.execPath, {
      versionArgs: ['-e', 'process.exit(3)'],
    });
    expect(record.version).toBeNull();
  });
});
