/**
 * Pinned installs and host binary records. Importable without the vscode module.
 *
 * `installFromLock` copies a committed package.json and package-lock.json into
 * a fresh dir outside the repository and runs `npm ci --ignore-scripts` there,
 * bounded and with the allow-listed child environment. It records the npm
 * integrity from the lockfile, checks that npm installed that exact entry, and
 * hashes the installed entry file. `recordHostBinary` hashes a host CLI and
 * records its reported version. Digests are SRI (`sha256-<base64>`) so they
 * pass the public-output scan.
 */

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describeFailure, execBounded, type ExecOptions, type ExecResult } from '../swarm/exec';
import { childEnv, scrubSecretValues } from './childEnv';
import { assertOutsideRepo, syntheticWorkRoot } from './workDirs';

export const NPM_CI_ARGS = [
  'npm',
  'ci',
  '--ignore-scripts',
  '--no-audit',
  '--no-fund',
  '--loglevel=error',
] as const;

export const INSTALL_TIMEOUT_MS = 5 * 60_000;
export const VERSION_TIMEOUT_MS = 30_000;

export type Runner = (argv: string[], options: ExecOptions) => Promise<ExecResult>;

export interface LockedPackage {
  name: string;
  version: string;
  integrity: string;
}

export interface PinnedInstallRecord {
  package: string;
  version: string;
  /** npm `dist.integrity` the committed lockfile pins. */
  lockfileIntegrity: string;
  /** SRI sha256 of the committed package-lock.json. */
  lockfileSha256: string;
  installedVersion: string;
  /** Entry file, relative to the installed package. */
  entry: string;
  /** SRI sha256 of the installed entry file. */
  entrySha256: string;
  installMethod: string;
}

export interface PinnedInstall {
  record: PinnedInstallRecord;
  installDir: string;
  entryPath: string;
}

export interface InstallFromLockOptions {
  repoRoot: string;
  /** Dir holding the committed package.json and package-lock.json. */
  lockDir: string;
  packageName: string;
  expectedVersion?: string;
  expectedIntegrity?: string;
  /** Parent for the install dir; defaults to a fresh dir under the OS temp dir. */
  installRoot?: string;
  entry?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  run?: Runner;
}

export function sriSha256(absPath: string): string {
  return `sha256-${createHash('sha256').update(fs.readFileSync(absPath)).digest('base64')}`;
}

interface LockFile {
  packages?: Record<string, { version?: string; integrity?: string }>;
}

function readLock(file: string): LockFile {
  const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as unknown;
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error(`${path.basename(file)} is not a lockfile object`);
  }
  return parsed as LockFile;
}

function lockEntry(lock: LockFile, packageName: string): LockedPackage | null {
  const entry = lock.packages?.[`node_modules/${packageName}`];
  if (!entry || typeof entry.version !== 'string' || typeof entry.integrity !== 'string') {
    return null;
  }
  return { name: packageName, version: entry.version, integrity: entry.integrity };
}

/** The top-level entry a committed lockfile pins for `packageName`. */
export function readLockedPackage(lockDir: string, packageName: string): LockedPackage {
  const entry = lockEntry(readLock(path.join(lockDir, 'package-lock.json')), packageName);
  if (!entry) {
    throw new Error(`lockfile does not pin ${packageName} with a version and integrity`);
  }
  return entry;
}

function tail(text: string): string {
  return scrubSecretValues(text.trim().split('\n').slice(-5).join('\n')).slice(-800);
}

export async function installFromLock(options: InstallFromLockOptions): Promise<PinnedInstall> {
  const locked = readLockedPackage(options.lockDir, options.packageName);
  if (options.expectedVersion !== undefined && locked.version !== options.expectedVersion) {
    throw new Error(
      `lockfile pins ${locked.name}@${locked.version}, not ${options.expectedVersion}`,
    );
  }
  if (options.expectedIntegrity !== undefined && locked.integrity !== options.expectedIntegrity) {
    throw new Error(
      `lockfile for ${locked.name}@${locked.version} does not pin the recorded integrity`,
    );
  }

  let installDir: string;
  if (options.installRoot === undefined) {
    installDir = syntheticWorkRoot('ea-pin-', options.repoRoot);
  } else {
    installDir = path.join(
      options.installRoot,
      `${locked.name.replace(/[@/]/g, '_')}-${locked.version}`,
    );
    fs.mkdirSync(installDir, { recursive: true });
  }
  assertOutsideRepo(installDir, options.repoRoot);
  for (const file of ['package.json', 'package-lock.json']) {
    fs.copyFileSync(path.join(options.lockDir, file), path.join(installDir, file));
  }

  const run = options.run ?? execBounded;
  const timeoutMs = options.timeoutMs ?? INSTALL_TIMEOUT_MS;
  const result = await run([...NPM_CI_ARGS], {
    cwd: installDir,
    env: childEnv(),
    timeoutMs,
    signal: options.signal,
  });
  if (result.status !== 0 || result.timedOut || result.aborted) {
    const detail = tail(result.stderr);
    throw new Error(
      `npm ci for ${locked.name}@${locked.version} failed: ${describeFailure(result, timeoutMs)}${detail ? `\n${detail}` : ''}`,
    );
  }

  const hidden = lockEntry(
    readLock(path.join(installDir, 'node_modules', '.package-lock.json')),
    locked.name,
  );
  if (!hidden || hidden.integrity !== locked.integrity || hidden.version !== locked.version) {
    throw new Error(
      `npm did not install ${locked.name}@${locked.version} with the pinned integrity`,
    );
  }
  const packageDir = path.join(installDir, 'node_modules', ...locked.name.split('/'));
  const installed = JSON.parse(fs.readFileSync(path.join(packageDir, 'package.json'), 'utf8')) as {
    version?: unknown;
  };
  if (installed.version !== locked.version) {
    throw new Error(`installed ${locked.name} reports a different version than the lockfile`);
  }
  const entry = options.entry ?? 'dist/index.js';
  const entryPath = path.join(packageDir, ...entry.split('/'));
  return {
    installDir,
    entryPath,
    record: {
      package: locked.name,
      version: locked.version,
      lockfileIntegrity: locked.integrity,
      lockfileSha256: sriSha256(path.join(options.lockDir, 'package-lock.json')),
      installedVersion: String(installed.version),
      entry,
      entrySha256: sriSha256(entryPath),
      installMethod:
        'npm ci --ignore-scripts from the committed lockfile into a temp dir outside the repository',
    },
  };
}

export interface HostBinaryRecord {
  name: string;
  /** Basename of the resolved file (symlinks followed); never the full path. */
  file: string;
  sha256: string;
  sizeBytes: number;
  /** First non-empty line the binary printed for its version flag, or null. */
  version: string | null;
}

export interface RecordHostBinaryOptions {
  versionArgs?: readonly string[];
  timeoutMs?: number;
  run?: Runner;
}

export async function recordHostBinary(
  name: string,
  binPath: string,
  options: RecordHostBinaryOptions = {},
): Promise<HostBinaryRecord> {
  const resolved = fs.realpathSync(binPath);
  const run = options.run ?? execBounded;
  const result = await run([binPath, ...(options.versionArgs ?? ['--version'])], {
    cwd: os.tmpdir(),
    env: childEnv(),
    timeoutMs: options.timeoutMs ?? VERSION_TIMEOUT_MS,
  });
  const line =
    result.status === 0
      ? `${result.stdout}\n${result.stderr}`
          .split('\n')
          .map((item) => item.trim())
          .find((item) => item.length > 0)
      : undefined;
  return {
    name,
    file: path.basename(resolved),
    sha256: sriSha256(resolved),
    sizeBytes: fs.statSync(resolved).size,
    version: line === undefined ? null : scrubSecretValues(line).slice(0, 200),
  };
}
