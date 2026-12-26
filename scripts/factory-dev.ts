#!/usr/bin/env node
/**
 * Fast dev checks for the edit loop.
 *
 *   npm run factory:dev [-- --since <ref>] [-- --full-unit]
 *
 * Runs compile, lint, format and the unit tests an edit can reach, in
 * parallel, with the tools' own caches under .factory-cache/dev/ (never
 * committed). Compile, lint and format use the same arguments as the
 * `compile`, `lint` and `format:check` scripts in package.json. Unit tests
 * run through `vitest related` on the files changed since <ref> (default
 * HEAD, so uncommitted edits), plus tests that name a changed file or one of
 * its directories in a string (tests that scan sources or spawn a script at
 * run time). Any other change (data, config, deletions) runs the whole suite.
 *
 * A dev aid only: CI, `npm run ci:local` and release validation stay fresh.
 *
 * Exit codes:
 *   0 every check passed
 *   1 a check failed
 *   2 the arguments were unusable or the checks could not start
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

import { execBounded, type ExecResult } from '../packages/reliability-bench/src/swarm/exec';
import { acquireShared } from '../packages/reliability-bench/src/swarm/measurementLock';

const USAGE = `MCP Watchdog fast dev checks

  npm run factory:dev [-- --since <ref>] [-- --full-unit]

  Compile, lint, format and related unit tests in parallel, with tool caches
  under .factory-cache/dev/. CI and npm run ci:local stay fresh.
  --since <ref>   unit tests for changes since the merge base with <ref> (default: uncommitted)
  --full-unit     run the whole unit suite
`;

export const DEV_CACHE_DIR = '.factory-cache/dev';
const TEST_ROOT = 'test/unit';
const MODULE = /\.(?:[cm]?[jt]s|[jt]sx)$/;
const FULL_SUITE_CONFIGS = new Set(['vitest.config.ts', 'package.json', 'package-lock.json']);
/** Above this many changed files the argument list gets long; run everything. */
const MAX_RELATED_FILES = 200;
const CHECK_TIMEOUT_MS = 10 * 60_000;

export interface DevCheck {
  name: string;
  argv: string[];
  /** Why the unit step runs the way it does. */
  note?: string;
}

/** Splits a package.json script into words; refuses anything that needs a shell. */
export function scriptWords(script: string): string[] {
  const words: string[] = [];
  const pattern = /"([^"]*)"|'([^']*)'|(\S+)/g;
  for (const match of script.matchAll(pattern)) {
    const bare = match[3];
    if (bare !== undefined && /&&|\|\||[;|<>`]|\$\(/.test(bare)) {
      throw new Error(`script needs a shell: ${script}`);
    }
    words.push(match[1] ?? match[2] ?? bare!);
  }
  return words;
}

function toolArgs(scripts: Record<string, string>, name: string, tool: string): string[] {
  const script = scripts[name];
  if (script === undefined) {
    throw new Error(`package.json has no "${name}" script`);
  }
  const [head, ...rest] = scriptWords(script);
  if (head !== tool) {
    throw new Error(`"${name}" no longer starts with ${tool}: ${script}`);
  }
  return rest;
}

/** Node entry point of a package's bin, so no npx or .cmd shim sits in between. */
function binPath(repoRoot: string, pkg: string, bin: string): string {
  const require = createRequire(path.join(repoRoot, 'package.json'));
  const manifest = require.resolve(`${pkg}/package.json`);
  const field = (
    JSON.parse(fs.readFileSync(manifest, 'utf8')) as { bin?: string | Record<string, string> }
  ).bin;
  const rel = typeof field === 'string' ? field : field?.[bin];
  if (!rel) {
    throw new Error(`${pkg} has no ${bin} bin`);
  }
  return path.join(path.dirname(manifest), rel);
}

export interface Change {
  status: string;
  path: string;
}

/** Files changed since `base` (a commit), tracked or untracked, relative to the repo root. */
export function readChanges(repoRoot: string, base: string): Change[] {
  const git = (args: string[]): string =>
    execFileSync('git', args, { cwd: repoRoot, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  const fields = git(['diff', '--name-status', '--no-renames', '-z', base, '--']).split('\0');
  const changes: Change[] = [];
  for (let i = 0; i + 1 < fields.length; i += 2) {
    changes.push({ status: fields[i]!, path: fields[i + 1]! });
  }
  for (const file of git(['ls-files', '--others', '--exclude-standard', '-z']).split('\0')) {
    if (file) {
      changes.push({ status: 'A', path: file });
    }
  }
  return changes;
}

function testFiles(repoRoot: string): string[] {
  const out: string[] = [];
  const walk = (rel: string): void => {
    for (const entry of fs.readdirSync(path.join(repoRoot, rel), { withFileTypes: true })) {
      const child = `${rel}/${entry.name}`;
      if (entry.isDirectory()) {
        walk(child);
      } else if (entry.name.endsWith('.test.ts')) {
        out.push(child);
      }
    }
  };
  walk(TEST_ROOT);
  return out.sort();
}

/**
 * Tests that quote a changed file's path (with or without its extension) or
 * one of its directories: those read or spawn it at run time, outside the
 * import graph `vitest related` follows.
 */
export function namingTests(repoRoot: string, changed: string[]): string[] {
  const keys = new Set<string>();
  for (const file of changed) {
    keys.add(file);
    keys.add(file.replace(MODULE, ''));
    for (let dir = path.posix.dirname(file); dir !== '.'; dir = path.posix.dirname(dir)) {
      keys.add(dir);
    }
  }
  const quoted = /'([^'\n]*)'|"([^"\n]*)"|`([^`\n$]*)`/g;
  return testFiles(repoRoot).filter((test) => {
    const text = fs.readFileSync(path.join(repoRoot, test), 'utf8');
    for (const match of text.matchAll(quoted)) {
      if (keys.has(match[1] ?? match[2] ?? match[3]!)) {
        return true;
      }
    }
    return false;
  });
}

export type UnitPlan =
  | { mode: 'skip'; reason: string }
  | { mode: 'full'; reason: string }
  | { mode: 'related'; reason: string; files: string[] };

export function planUnit(repoRoot: string, changes: Change[]): UnitPlan {
  if (changes.length === 0) {
    return { mode: 'skip', reason: 'nothing changed' };
  }
  const full = (reason: string): UnitPlan => ({ mode: 'full', reason });
  const removed = changes.find((change) => change.status.startsWith('D'));
  if (removed) {
    return full(`${removed.path} was deleted`);
  }
  const config = changes.find((change) => FULL_SUITE_CONFIGS.has(change.path));
  if (config) {
    return full(`${config.path} changed`);
  }
  const data = changes.filter((change) => !MODULE.test(change.path));
  if (data.length > 0) {
    const more = data.length > 1 ? ` and ${data.length - 1} more non-module file(s)` : '';
    return full(`${data[0]!.path}${more} changed; tests may read it`);
  }
  if (changes.length > MAX_RELATED_FILES) {
    return full(`${changes.length} files changed`);
  }
  const changed = changes.map((change) => change.path);
  const naming = namingTests(repoRoot, changed).filter((test) => !changed.includes(test));
  const extra = naming.length > 0 ? ` plus ${naming.length} test(s) that name them` : '';
  return {
    mode: 'related',
    reason: `tests importing ${changed.length} changed file(s)${extra}`,
    files: [...changed, ...naming],
  };
}

export function planDevChecks(
  repoRoot: string,
  scripts: Record<string, string>,
  unit: UnitPlan,
): DevCheck[] {
  const node = process.execPath;
  const cache = DEV_CACHE_DIR;
  const checks: DevCheck[] = [
    {
      name: 'compile',
      argv: [
        node,
        binPath(repoRoot, 'typescript', 'tsc'),
        ...toolArgs(scripts, 'compile', 'tsc'),
        '--incremental',
        '--tsBuildInfoFile',
        `${cache}/tsc.tsbuildinfo`,
      ],
    },
    {
      name: 'lint',
      argv: [
        node,
        binPath(repoRoot, 'eslint', 'eslint'),
        ...toolArgs(scripts, 'lint', 'eslint'),
        '--cache',
        '--cache-strategy',
        'content',
        '--cache-location',
        `${cache}/eslint/`,
      ],
    },
    {
      name: 'format',
      argv: [
        node,
        binPath(repoRoot, 'prettier', 'prettier'),
        ...toolArgs(scripts, 'format:check', 'prettier'),
        '--cache',
        '--cache-location',
        `${cache}/prettier.json`,
      ],
    },
  ];
  if (unit.mode !== 'skip') {
    const vitest = binPath(repoRoot, 'vitest', 'vitest');
    checks.push({
      name: 'unit',
      argv:
        unit.mode === 'full'
          ? [node, vitest, 'run']
          : [node, vitest, 'related', '--run', '--passWithNoTests', ...unit.files],
      note: unit.reason,
    });
  }
  return checks;
}

interface Args {
  since?: string;
  fullUnit: boolean;
}

function parse(argv: string[]): Args | undefined {
  const args: Args = { fullUnit: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--since' && argv[i + 1] && !argv[i + 1]!.startsWith('--')) {
      args.since = argv[(i += 1)];
    } else if (arg === '--full-unit') {
      args.fullUnit = true;
    } else {
      return undefined;
    }
  }
  return args;
}

function seconds(ms: number): string {
  return `${(ms / 1000).toFixed(1)} s`;
}

function passed(result: ExecResult): boolean {
  return result.status === 0 && !result.timedOut && !result.aborted;
}

export async function main(
  argv: string[],
  repoRoot = process.cwd(),
  signal?: AbortSignal,
): Promise<number> {
  if (argv.includes('--help') || argv.includes('-h')) {
    process.stdout.write(USAGE);
    return 0;
  }
  const args = parse(argv);
  if (!args) {
    process.stderr.write(USAGE);
    return 2;
  }
  const started = Date.now();
  let checks: DevCheck[];
  try {
    const scripts = (
      JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8')) as {
        scripts: Record<string, string>;
      }
    ).scripts;
    const base = args.since
      ? execFileSync('git', ['merge-base', 'HEAD', args.since], {
          cwd: repoRoot,
          encoding: 'utf8',
        }).trim()
      : 'HEAD';
    const unit: UnitPlan = args.fullUnit
      ? { mode: 'full', reason: '--full-unit' }
      : planUnit(repoRoot, readChanges(repoRoot, base));
    checks = planDevChecks(repoRoot, scripts, unit);
    fs.mkdirSync(path.join(repoRoot, DEV_CACHE_DIR), { recursive: true });
    if (unit.mode === 'skip') {
      process.stderr.write(`factory:dev unit skipped: ${unit.reason}\n`);
    }
  } catch (err) {
    process.stderr.write(`factory:dev ${err instanceof Error ? err.message : 'could not plan'}\n`);
    return 2;
  }

  let lock: { release(): void };
  try {
    lock = await acquireShared({
      label: 'factory:dev',
      signal,
      onWait: (message) => process.stderr.write(`factory:dev ${message}\n`),
    });
  } catch (err) {
    process.stderr.write(
      `factory:dev ${err instanceof Error ? err.message : 'machine lock unavailable'}\n`,
    );
    return 2;
  }
  let results: ExecResult[];
  try {
    results = await Promise.all(
      checks.map((check) =>
        execBounded(check.argv, { cwd: repoRoot, timeoutMs: CHECK_TIMEOUT_MS, signal }),
      ),
    );
  } finally {
    lock.release();
  }

  checks.forEach((check, index) => {
    const result = results[index]!;
    const note = check.note ? ` (${check.note})` : '';
    const verdict = passed(result) ? 'passed' : result.timedOut ? 'timed out' : 'failed';
    process.stderr.write(
      `factory:dev ${check.name} ${verdict} in ${seconds(result.durationMs)}${note}\n`,
    );
    if (!passed(result)) {
      process.stderr.write(
        `${result.stdout}${result.stderr}${result.error ? `${result.error}\n` : ''}`,
      );
    }
  });
  const failed = checks.filter((_, index) => !passed(results[index]!)).map((check) => check.name);
  process.stdout.write(
    `${JSON.stringify({
      command: 'factory:dev',
      passed: failed.length === 0,
      failed,
      seconds: Number(((Date.now() - started) / 1000).toFixed(2)),
      checks: checks.map((check, index) => ({
        name: check.name,
        seconds: Number((results[index]!.durationMs / 1000).toFixed(2)),
        passed: passed(results[index]!),
        ...(check.note ? { note: check.note } : {}),
      })),
    })}\n`,
  );
  return failed.length === 0 ? 0 : 1;
}

if (require.main === module) {
  const controller = new AbortController();
  for (const sig of ['SIGINT', 'SIGTERM'] as const) {
    process.once(sig, () => controller.abort());
  }
  void main(process.argv.slice(2), process.cwd(), controller.signal).then((code) => {
    process.exitCode = code;
  });
}
