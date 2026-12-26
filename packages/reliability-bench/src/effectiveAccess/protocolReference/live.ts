/**
 * ea-x1r protocol reference: the live, npm-backed run.
 *
 * Installs each pinned server from its committed lockfile into a temp dir
 * outside the repository, checks the recorded integrity, builds a fresh
 * synthetic work tree per run outside the repository, and drives every cell
 * over stdio. Not used by unit tests (it needs npm and the network).
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { installFromLock } from '../../hygiene/pinnedInstall';
import {
  StdioClientTransport,
  getDefaultEnvironment,
} from '@modelcontextprotocol/sdk/client/stdio.js';
import {
  DIR_LABELS,
  PINNED_SERVERS,
  PROBE_FILES,
  SERVER_PACKAGE,
  enumerateCells,
  probeFileContent,
  type DirLabel,
} from './contract';
import {
  OBSERVATIONS_FILE,
  OBSERVATIONS_SCHEMA,
  findLeaks,
  writeContractTable,
  type ObservationsFile,
  type ServerProvenance,
} from './contractTable';
import {
  normalizeForAlias,
  runCell,
  type LaunchServer,
  type RunObservation,
  type WorkTree,
} from './driver';

export const PINS_DIR = 'pins';

export interface InstalledServer {
  version: string;
  entry: string;
  provenance: Omit<ServerProvenance, 'serverInfoVersions'>;
}

/** Replaces every machine-specific spelling with a stable label. */
export class Redactor {
  private readonly pairs: Array<[string, string]> = [];

  add(value: string, label: string): void {
    if (!value || value.length < 2) return;
    const forms = new Set([value, value.replace(/\\/g, '/'), pathToFileURL(value).href]);
    for (const f of forms) this.pairs.push([f, label]);
    this.pairs.sort((a, b) => b[0].length - a[0].length);
  }

  redact = (text: string): string => {
    let out = text;
    for (const [value, label] of this.pairs) out = out.split(value).join(label);
    return out;
  };
}

function realpathOr(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return p;
  }
}

export function createWorkTree(redactor: Redactor): { tree: WorkTree; root: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ea-x1r-work-'));
  const dirs = {} as Record<DirLabel, string>;
  const aliases = new Map<string, DirLabel>();
  for (const label of DIR_LABELS) {
    const dir = path.join(root, ...label.split('/'));
    fs.mkdirSync(dir, { recursive: true });
    dirs[label] = dir;
  }
  // Longest labels first so `a/inner` is redacted before `a`.
  for (const label of [...DIR_LABELS].sort((x, y) => y.length - x.length)) {
    for (const spelling of new Set([dirs[label], realpathOr(dirs[label])])) {
      aliases.set(normalizeForAlias(spelling), label);
      redactor.add(spelling, `<work>/${label}`);
    }
  }
  redactor.add(realpathOr(root), '<work>');
  redactor.add(root, '<work>');
  const files: Record<string, string> = {};
  for (const [fileLabel, dirLabel] of Object.entries(PROBE_FILES)) {
    const file = path.join(dirs[dirLabel], path.basename(fileLabel));
    fs.writeFileSync(file, probeFileContent(fileLabel));
    files[fileLabel] = file;
  }
  return {
    root,
    tree: {
      dirs,
      files,
      aliases,
      rootUri: (label) => pathToFileURL(dirs[label]).href,
    },
  };
}

export async function installPinnedServers(
  repoRoot: string,
  pinsRoot: string,
  installRoot: string,
  log: (line: string) => void,
): Promise<InstalledServer[]> {
  const installed: InstalledServer[] = [];
  for (const pin of PINNED_SERVERS) {
    log(`npm ci ${SERVER_PACKAGE}@${pin.version}`);
    const { record, entryPath } = await installFromLock({
      repoRoot,
      lockDir: path.join(pinsRoot, `server-filesystem-${pin.version}`),
      packageName: SERVER_PACKAGE,
      expectedVersion: pin.version,
      expectedIntegrity: pin.integrity,
      installRoot,
    });
    installed.push({
      version: pin.version,
      entry: entryPath,
      provenance: {
        version: pin.version,
        integrity: pin.integrity,
        lockfileIntegrity: record.lockfileIntegrity,
        distIndexSha256: record.entrySha256,
        installedVersion: record.installedVersion,
      },
    });
  }
  return installed;
}

export function stdioLauncher(entry: string, cwd: string): LaunchServer {
  return async ({ confineRoots, commandLineDirs }) => {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [entry, ...(confineRoots ? ['--confine-roots'] : []), ...commandLineDirs],
      env: getDefaultEnvironment(),
      cwd,
      stderr: 'pipe',
    });
    const listeners: Array<(chunk: string) => void> = [];
    transport.stderr?.on('data', (d: Buffer) => {
      const text = d.toString('utf8');
      for (const l of listeners) l(text);
    });
    return { transport, onStderr: (l) => listeners.push(l) };
  };
}

/** Mulberry32: a small seeded PRNG so the run order is recorded and reproducible. */
function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export interface LiveRunOptions {
  repoRoot: string;
  outDir: string;
  repeats: number;
  seed: number;
  log: (line: string) => void;
}

export interface LiveHarnessError {
  cellId: string;
  repeat: number;
  error: string;
}

export async function runLive(
  opts: LiveRunOptions,
): Promise<{ written: string[]; harnessErrors: LiveHarnessError[] }> {
  const reportDir = opts.outDir;
  const pinsRoot = path.join(
    opts.repoRoot,
    'reports',
    'effective-access',
    'protocol-reference',
    PINS_DIR,
  );
  const redactor = new Redactor();
  const installRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ea-x1r-install-'));
  redactor.add(realpathOr(installRoot), '<install>');
  redactor.add(installRoot, '<install>');
  redactor.add(opts.repoRoot, '<repo>');
  redactor.add(os.homedir(), '<home>');
  redactor.add(realpathOr(os.tmpdir()), '<tmp>');
  redactor.add(os.tmpdir(), '<tmp>');

  const servers = await installPinnedServers(opts.repoRoot, pinsRoot, installRoot, opts.log);
  const byVersion = new Map(servers.map((s) => [s.version, s]));

  const units: Array<{ cell: ReturnType<typeof enumerateCells>[number]; repeat: number }> = [];
  for (let repeat = 1; repeat <= opts.repeats; repeat++) {
    for (const cell of enumerateCells()) units.push({ cell, repeat });
  }
  const rand = prng(opts.seed);
  for (let i = units.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [units[i], units[j]] = [units[j], units[i]];
  }

  const observations: RunObservation[] = [];
  let n = 0;
  for (const unit of units) {
    n += 1;
    const server = byVersion.get(unit.cell.serverVersion);
    if (!server) throw new Error(`no installed server ${unit.cell.serverVersion}`);
    const { tree, root } = createWorkTree(redactor);
    const obs = await runCell({
      factors: unit.cell,
      repeat: unit.repeat,
      tree,
      launch: stdioLauncher(server.entry, root),
      redact: redactor.redact,
    });
    observations.push(obs);
    fs.rmSync(root, { recursive: true, force: true });
    opts.log(
      `[${n}/${units.length}] ${obs.cellId} r${obs.repeat}: ${obs.harnessError ? `harness error: ${obs.harnessError}` : obs.phases.map((p) => `${p.phase}=[${(p.listed ?? []).join(',')}]`).join(' ')}`,
    );
  }

  observations.sort((a, b) =>
    a.cellId === b.cellId ? a.repeat - b.repeat : a.cellId.localeCompare(b.cellId),
  );
  const sdkPkg = path.join(
    opts.repoRoot,
    'node_modules',
    '@modelcontextprotocol',
    'sdk',
    'package.json',
  );
  const file: ObservationsFile = {
    schema: OBSERVATIONS_SCHEMA,
    workOrder: 'ea-x1r-protocol-reference',
    run: {
      track: 'deterministic_sdk_client_no_host',
      seed: opts.seed,
      repeats: opts.repeats,
      node: process.version,
      platform: `${process.platform}-${process.arch}`,
      sdkClientVersion: (JSON.parse(fs.readFileSync(sdkPkg, 'utf8')) as { version: string })
        .version,
      installMethod:
        'npm ci --ignore-scripts from the committed lockfile into a temp dir outside the repository',
    },
    servers: servers.map((s) => ({
      ...s.provenance,
      serverInfoVersions: [
        ...new Set(
          observations
            .filter((o) => o.factors.serverVersion === s.version)
            .map((o) => o.negotiated.serverVersion ?? 'unobserved'),
        ),
      ].sort(),
    })),
    observations,
  };
  const text = `${JSON.stringify(file, null, 2)}\n`;
  const leaks = findLeaks(text);
  if (leaks.length > 0) throw new Error(`observations not redacted: ${leaks.join(', ')}`);
  fs.mkdirSync(reportDir, { recursive: true });
  fs.writeFileSync(path.join(reportDir, OBSERVATIONS_FILE), text);
  fs.rmSync(installRoot, { recursive: true, force: true });
  const harnessErrors = observations.flatMap((o) =>
    o.harnessError ? [{ cellId: o.cellId, repeat: o.repeat, error: o.harnessError }] : [],
  );
  return { written: [OBSERVATIONS_FILE, ...writeContractTable(reportDir)], harnessErrors };
}
