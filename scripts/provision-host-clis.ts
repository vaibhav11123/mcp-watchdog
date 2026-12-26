#!/usr/bin/env node
/**
 * Provision the pinned host CLIs (claude, codex, gemini) for the Cloud Agent
 * environment snapshot. Run by `.cursor/cloud-install.sh`; idempotent.
 *
 *   npx tsx scripts/provision-host-clis.ts [--root DIR]
 *
 * Installs from the committed lockfile in reports/effective-access/x3/pins/hosts
 * into ROOT/<lockfile sha>/ (default ROOT: $XDG_DATA_HOME or ~/.local/share,
 * then mcp-watchdog/host-clis) and checks version, npm integrity and binary
 * sha256 against the ea-x1 record. An install that already matches is kept, so
 * a rebuild never upgrades a host inside a series. ROOT/bin holds one link per
 * CLI; ROOT/<lockfile sha>/install-record.json holds the binary records.
 * Acyclic (npm @acyclic-labs/plugin) is provisioned by `.cursor/cloud-install.sh`
 * from a sha256-pinned registry tarball, not from this lockfile.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  HOST_PACKAGES,
  X1_HOSTS,
} from '../packages/reliability-bench/src/effectiveAccess/x1/matrix';
import type {
  HostInstallRecord,
  X1Report,
} from '../packages/reliability-bench/src/effectiveAccess/x1/report';
import { sriSha256 } from '../packages/reliability-bench/src/hygiene/pinnedInstall';
import { nativeBinary } from './ea-x1-matrix';
import { HOST_PINS, installPinnedHosts } from './ea-x3-fresh-machine';

const X1_MATRIX = path.join('reports', 'effective-access', 'x1', 'matrix.json');
const CLAUDE_INSTALL_DIR = `${HOST_PACKAGES.claude.npm.replace(/[@/]/g, '_')}-`;
export const RECORD_FILE = 'install-record.json';

export interface InstallRecordFile {
  lockfileSha256: string;
  hosts: HostInstallRecord[];
}

export function defaultRoot(env: NodeJS.ProcessEnv = process.env, home = os.homedir()): string {
  const base = env.XDG_DATA_HOME || path.join(home, '.local', 'share');
  return path.join(base, 'mcp-watchdog', 'host-clis');
}

/** Dir name for one lockfile: hex of its sha256, so a pin change never reuses an install. */
export function lockKey(lockfileSha256: string): string {
  return Buffer.from(lockfileSha256.replace(/^sha256-/, ''), 'base64')
    .toString('hex')
    .slice(0, 16);
}

/** The install dir `installFromLock` created under `versionDir`, if any. */
export function findInstallDir(versionDir: string, claudeVersion: string): string | null {
  const dir = path.join(versionDir, `${CLAUDE_INSTALL_DIR}${claudeVersion}`);
  return fs.existsSync(path.join(dir, 'node_modules')) ? dir : null;
}

/** Hosts whose installed binary no longer matches the ea-x1 record. Empty means reusable. */
export function staleHosts(
  installDir: string,
  recorded: readonly HostInstallRecord[],
  binary: (dir: string, host: HostInstallRecord['host']) => string | null = nativeBinary,
): string[] {
  return X1_HOSTS.filter((host) => {
    const ref = recorded.find((r) => r.host === host);
    const bin = binary(installDir, host);
    return !ref?.binarySha256 || bin === null || sriSha256(bin) !== ref.binarySha256;
  });
}

/** Point ROOT/bin/<cli> at the install. Only links inside ROOT/bin are replaced. */
export function linkBins(binDir: string, installDir: string): Record<string, string> {
  fs.mkdirSync(binDir, { recursive: true });
  const links: Record<string, string> = {};
  for (const host of X1_HOSTS) {
    const name = HOST_PACKAGES[host].bin;
    const target = path.join(installDir, 'node_modules', '.bin', name);
    if (!fs.existsSync(target)) throw new Error(`${name} missing from the install`);
    const link = path.join(binDir, name);
    fs.rmSync(link, { force: true });
    fs.symlinkSync(target, link);
    links[name] = link;
  }
  return links;
}

function arg(argv: readonly string[], name: string): string | undefined {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
}

export async function main(
  argv: readonly string[] = process.argv.slice(2),
  repoRoot = process.cwd(),
  log: (line: string) => void = (line) => process.stdout.write(`${line}\n`),
): Promise<number> {
  if (process.platform !== 'linux' || process.arch !== 'x64') {
    log(
      `host CLIs: skipped, pins are recorded for linux x64 only (${process.platform} ${process.arch})`,
    );
    return 0;
  }
  const root = path.resolve(arg(argv, '--root') ?? defaultRoot());
  const lockfileSha256 = sriSha256(path.join(repoRoot, HOST_PINS, 'package-lock.json'));
  const versionDir = path.join(root, lockKey(lockfileSha256));
  const matrix = JSON.parse(fs.readFileSync(path.join(repoRoot, X1_MATRIX), 'utf8')) as X1Report;
  const recorded = matrix.series[0]?.hosts ?? [];
  const claude = recorded.find((r) => r.host === 'claude');
  if (!claude) throw new Error(`${X1_MATRIX} has no claude host record`);

  const started = Date.now();
  let installDir = findInstallDir(versionDir, claude.version);
  const recordPath = path.join(versionDir, RECORD_FILE);
  if (installDir && fs.existsSync(recordPath) && staleHosts(installDir, recorded).length === 0) {
    log(`host CLIs: pinned install already present (${path.basename(versionDir)})`);
  } else {
    fs.rmSync(versionDir, { recursive: true, force: true });
    const install = await installPinnedHosts(repoRoot, recorded, versionDir);
    installDir = install.dir;
    const record: InstallRecordFile = { lockfileSha256, hosts: install.records };
    fs.writeFileSync(recordPath, `${JSON.stringify(record, null, 2)}\n`);
    log(`host CLIs: installed from lockfile in ${((Date.now() - started) / 1000).toFixed(1)} s`);
  }

  linkBins(path.join(root, 'bin'), installDir);
  const record = JSON.parse(fs.readFileSync(recordPath, 'utf8')) as InstallRecordFile;
  for (const host of record.hosts) {
    log(`  ${HOST_PACKAGES[host.host].bin} ${host.reportedVersion} ${host.binarySha256}`);
  }
  log(`  links: ${path.join(root, 'bin')}; acyclic: provisioned by cloud-install.sh`);
  return 0;
}

if (require.main === module) {
  main().then(
    (code) => process.exit(code),
    (error: unknown) => {
      process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
      process.exit(1);
    },
  );
}
