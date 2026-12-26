#!/usr/bin/env node
/**
 * Install record for an Effective Access run. Needs npm and the network; no
 * host CLI is launched beyond its version flag, no model, no spend.
 *
 *   npx tsx scripts/effective-access-install-record.ts [--hosts claude,codex,gemini] [--out <file>]
 *
 * Installs every pinned server-filesystem from its committed lockfile into a
 * temp dir outside the repository, records npm integrity and the sha256 of the
 * installed entry, then records the sha256, size and version of each host
 * binary found on PATH. The record is redacted and scanned before it is
 * printed or written.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  PINNED_SERVERS,
  SERVER_PACKAGE,
} from '../packages/reliability-bench/src/effectiveAccess/protocolReference/contract';
import {
  installFromLock,
  recordHostBinary,
  type HostBinaryRecord,
  type PinnedInstallRecord,
} from '../packages/reliability-bench/src/hygiene/pinnedInstall';
import {
  liveRedactionContext,
  PublicRedactor,
  scanPublicText,
  summarizeLeaks,
} from '../packages/reliability-bench/src/hygiene/publicOutput';

const PINS_DIR = path.join('reports', 'effective-access', 'protocol-reference', 'pins');
const DEFAULT_HOSTS = ['claude', 'codex', 'gemini'];

function arg(argv: string[], name: string): string | undefined {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
}

/** First match on PATH, honouring PATHEXT on Windows. */
export function findOnPath(name: string, env: NodeJS.ProcessEnv = process.env): string | null {
  const exts = process.platform === 'win32' ? (env.PATHEXT ?? '.EXE;.CMD;.BAT').split(';') : [''];
  for (const dir of (env.PATH ?? '').split(path.delimiter)) {
    if (dir === '') {
      continue;
    }
    for (const ext of exts) {
      const candidate = path.join(dir, `${name}${ext}`);
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        return candidate;
      }
    }
  }
  return null;
}

export async function main(argv: string[], repoRoot = process.cwd()): Promise<number> {
  const hosts = (arg(argv, '--hosts') ?? DEFAULT_HOSTS.join(','))
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
  const out = arg(argv, '--out');
  const installRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ea-install-record-'));
  try {
    const servers: PinnedInstallRecord[] = [];
    for (const pin of PINNED_SERVERS) {
      const { record } = await installFromLock({
        repoRoot,
        lockDir: path.join(repoRoot, PINS_DIR, `server-filesystem-${pin.version}`),
        packageName: SERVER_PACKAGE,
        expectedVersion: pin.version,
        expectedIntegrity: pin.integrity,
        installRoot,
      });
      servers.push(record);
    }
    const hostRecords: Array<HostBinaryRecord | { name: string; found: false }> = [];
    for (const name of hosts) {
      const bin = findOnPath(name);
      hostRecords.push(bin === null ? { name, found: false } : await recordHostBinary(name, bin));
    }
    const redactor = new PublicRedactor(liveRedactionContext([repoRoot]));
    const record = redactor.value({
      schema: 'effective-access-install-record/v1',
      node: process.version,
      platform: `${process.platform}-${process.arch}`,
      servers,
      hosts: hostRecords,
    });
    const text = `${JSON.stringify(record, null, 2)}\n`;
    const leaks = scanPublicText(text);
    if (leaks.length > 0) {
      throw new Error(`install record is not redacted: ${summarizeLeaks(leaks)}`);
    }
    if (out) {
      fs.mkdirSync(path.dirname(path.resolve(repoRoot, out)), { recursive: true });
      fs.writeFileSync(path.resolve(repoRoot, out), text);
    } else {
      process.stdout.write(text);
    }
    return 0;
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  } finally {
    fs.rmSync(installRoot, { recursive: true, force: true });
  }
}

if (require.main === module) {
  void main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
