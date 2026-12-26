/**
 * Content-addressed memo of passing gate command predicates. Importable
 * without the vscode module.
 *
 * Only `command` / `commandJsonEquals` passes are stored; file predicates are
 * always re-read, failures are never stored, and commands that probe the
 * live machine (host binaries) are never cached. A key covers the argv, the
 * declared inputs (git blob ids of tracked files plus content hashes of dirty
 * and untracked ones), the gate runner's own sources, the toolchain, and an
 * allow-list of behaviour-relevant environment variables (presence only for
 * secrets). Nothing measured is ever cached: entries record pass/fail only.
 */

import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSyncBounded } from './exec';
import { gitToplevel, snapshotWorktree, type WorktreeSnapshot } from './worktree';

export const CACHE_SCHEMA = 1;
export const CACHE_DIR_REL = path.join('.factory-cache', 'gate-commands');

/**
 * Files that only the gate runner reads. Editing them never changes what a
 * command predicate computes, so they are left out of every command key.
 * `test/unit/swarm/gateCache.test.ts` fails if other code starts reading them.
 */
export const RUNNER_ONLY_PATHS = [
  'reports/swarm-study/factory/gates.json',
  'reports/swarm-study/factory/scoreboard.json',
  'reports/swarm-study/factory/CHECKPOINT.md',
  'reports/factory/',
  'reports/effective-access/factory/gates.json',
  'reports/effective-access/factory/gates/',
];

/** Launchers that run repo code. Anything else (claude, codex, ...) is volatile. */
const CACHEABLE_LAUNCHERS = new Set(['npm', 'npx', 'node', 'bash', 'tsx', 'xvfb-run']);

const ENV_ALLOW_LIST = ['CI', 'VSCODE_VERSION', 'LANG', 'LC_ALL', 'TZ', 'NODE_OPTIONS', 'PATH'];

const RUNNER_SOURCES = [
  'gate.ts',
  'gateCache.ts',
  'exec.ts',
  'measurementLock.ts',
  'scheduler.ts',
  'worktree.ts',
  'outcomes.ts',
];

export interface CommandInputs {
  /** Repo-relative paths; a trailing `/` excludes a whole directory. */
  exclude?: string[];
}

export interface CacheEntry {
  schema: number;
  key: string;
  argv: string[];
  passed: true;
  recordedAt: string;
  durationMs: number;
}

export interface CacheStats {
  hits: number;
  stored: number;
  ran: number;
  volatile: number;
}

function sha256(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}

/** The native realpath expands Windows 8.3 short names (RUNNER~1) that git never prints. */
function samePath(a: string, b: string): boolean {
  const [ra, rb] = [fs.realpathSync.native(a), fs.realpathSync.native(b)];
  return process.platform === 'win32' ? ra.toLowerCase() === rb.toLowerCase() : ra === rb;
}

function posix(rel: string): string {
  return rel.split(path.sep).join('/');
}

export function isCacheableArgv(argv: string[]): boolean {
  if (argv.length === 0) {
    return false;
  }
  const launcher = path.basename(argv[0]!).replace(/\.(cmd|exe)$/i, '');
  return CACHEABLE_LAUNCHERS.has(launcher);
}

function excluded(rel: string, prefixes: string[]): boolean {
  return prefixes.some((prefix) =>
    prefix.endsWith('/') ? rel.startsWith(prefix) : rel === prefix,
  );
}

function readToolchain(repoRoot: string): Record<string, unknown> {
  const probe = (cmd: string, args: string[]): string | null => {
    const result = spawnSyncBounded(cmd, args, { encoding: 'utf8', timeout: 30_000 });
    return result.status === 0 ? String(result.stdout).split('\n')[0]!.trim() : null;
  };
  const vscodeDir = path.join(repoRoot, '.vscode-test');
  const vscode = fs.existsSync(vscodeDir)
    ? fs
        .readdirSync(vscodeDir)
        .filter((name) => name.startsWith('vscode-'))
        .sort()
    : [];
  return {
    node: process.version,
    platform: process.platform,
    arch: process.arch,
    ffmpeg: probe('ffmpeg', ['-version']),
    rsvg: probe('rsvg-convert', ['--version']),
    fonts: probe('fc-match', ['-f', '%{file}', 'DejaVu Sans Mono']),
    vscode,
  };
}

function readEnv(secretNames: readonly string[]): Record<string, unknown> {
  const env: Record<string, unknown> = {};
  for (const name of ENV_ALLOW_LIST) {
    env[name] = process.env[name] ?? null;
  }
  env.secretsPresent = secretNames.map((name) => Boolean(process.env[name]));
  return env;
}

function runnerDigest(): string {
  const hash = createHash('sha256');
  for (const file of RUNNER_SOURCES) {
    const abs = path.join(__dirname, file);
    hash.update(file);
    hash.update(fs.existsSync(abs) ? fs.readFileSync(abs) : 'missing');
  }
  return hash.digest('hex');
}

/** One cache per gate invocation; tree state is read once, up front. */
export class GateCommandCache {
  readonly stats: CacheStats = { hits: 0, stored: 0, ran: 0, volatile: 0 };
  private readonly dir: string;
  private readonly tracked: Array<[string, string]>;
  private readonly dirty: Map<string, string>;
  private readonly base: string;
  private readonly digests = new Map<string, string>();

  private constructor(
    repoRoot: string,
    tracked: Array<[string, string]>,
    dirty: Map<string, string>,
    alwaysExcluded: string[],
    secretNames: readonly string[],
  ) {
    this.dir = path.join(repoRoot, CACHE_DIR_REL);
    this.tracked = tracked.filter(([rel]) => !excluded(rel, alwaysExcluded));
    this.dirty = new Map([...dirty].filter(([rel]) => !excluded(rel, alwaysExcluded)));
    this.base = sha256(
      JSON.stringify({
        schema: CACHE_SCHEMA,
        runner: runnerDigest(),
        toolchain: readToolchain(repoRoot),
        env: readEnv(secretNames),
      }),
    );
  }

  /**
   * Returns undefined when `repoRoot` is not the top of a git work tree; the
   * gate then runs every command. `known` lets a caller that already asked git
   * pass the top level and a snapshot of the tree. The snapshot may leave out
   * only paths the cache ignores anyway: the gate dir and the cache dir.
   */
  static open(
    repoRoot: string,
    gateDir: string,
    secretNames: readonly string[],
    known: { top?: string; snapshot?: WorktreeSnapshot } = {},
  ): GateCommandCache | undefined {
    const top = 'top' in known ? known.top : gitToplevel(repoRoot);
    if (top === undefined || !samePath(top, repoRoot)) {
      return undefined;
    }
    const raw = execFileSync('git', ['ls-files', '-s', '-z'], {
      cwd: repoRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      maxBuffer: 64 * 1024 * 1024,
      timeout: 60_000,
    });
    const tracked: Array<[string, string]> = [];
    for (const record of raw.split('\0')) {
      const tab = record.indexOf('\t');
      if (tab < 0) {
        continue;
      }
      const [, blob] = record.slice(0, tab).split(' ');
      tracked.push([record.slice(tab + 1), blob!]);
    }
    const dirty =
      known.snapshot ?? snapshotWorktree(repoRoot, [], top) ?? new Map<string, string>();
    const gateDirPrefix = `${posix(gateDir).replace(/\/$/, '')}/`;
    return new GateCommandCache(
      repoRoot,
      tracked,
      dirty,
      [...RUNNER_ONLY_PATHS, gateDirPrefix, `${posix(CACHE_DIR_REL)}/`],
      secretNames,
    );
  }

  private inputDigest(inputs?: CommandInputs): string {
    const exclude = [...(inputs?.exclude ?? [])].sort();
    const memo = JSON.stringify(exclude);
    const known = this.digests.get(memo);
    if (known) {
      return known;
    }
    const hash = createHash('sha256');
    for (const [rel, blob] of this.tracked) {
      if (!excluded(rel, exclude) && !this.dirty.has(rel)) {
        hash.update(`${rel}\0${blob}\n`);
      }
    }
    for (const [rel, state] of [...this.dirty].sort(([a], [b]) => (a < b ? -1 : 1))) {
      if (!excluded(rel, exclude)) {
        hash.update(`${rel}\0${state}\n`);
      }
    }
    const digest = hash.digest('hex');
    this.digests.set(memo, digest);
    return digest;
  }

  keyFor(predicate: {
    kind: string;
    argv: string[];
    timeoutMs?: number;
    field?: string;
    equals?: unknown;
    inputs?: CommandInputs;
  }): string {
    return sha256(
      JSON.stringify({
        base: this.base,
        kind: predicate.kind,
        argv: predicate.argv,
        timeoutMs: predicate.timeoutMs ?? null,
        field: predicate.field ?? null,
        equals: predicate.equals ?? null,
        inputs: this.inputDigest(predicate.inputs),
      }),
    );
  }

  lookup(key: string): CacheEntry | undefined {
    const abs = path.join(this.dir, `${key}.json`);
    try {
      const entry = JSON.parse(fs.readFileSync(abs, 'utf8')) as CacheEntry;
      return entry.schema === CACHE_SCHEMA && entry.key === key && entry.passed === true
        ? entry
        : undefined;
    } catch {
      return undefined;
    }
  }

  store(key: string, argv: string[], durationMs: number): void {
    fs.mkdirSync(this.dir, { recursive: true });
    const entry: CacheEntry = {
      schema: CACHE_SCHEMA,
      key,
      argv,
      passed: true,
      recordedAt: new Date().toISOString(),
      durationMs,
    };
    const tmp = path.join(this.dir, `.${key}.${randomBytes(4).toString('hex')}.tmp`);
    fs.writeFileSync(tmp, `${JSON.stringify(entry, null, 2)}\n`);
    fs.renameSync(tmp, path.join(this.dir, `${key}.json`));
    this.stats.stored += 1;
  }

  /** Removes every entry. The cache audit calls this on any mismatch. */
  clear(): void {
    fs.rmSync(this.dir, { recursive: true, force: true });
  }
}
