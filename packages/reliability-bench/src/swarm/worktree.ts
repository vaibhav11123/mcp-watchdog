/**
 * Working-tree snapshots for the factory gate. Importable without the vscode module.
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/** Porcelain status plus a content hash of every dirty or untracked file. */
export type WorktreeSnapshot = Map<string, string>;

function git(repoRoot: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd: repoRoot,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    maxBuffer: 64 * 1024 * 1024,
    timeout: 60_000,
  });
}

/** Real path of the git top level above `repoRoot`, or undefined outside a work tree. */
export function gitToplevel(repoRoot: string): string | undefined {
  try {
    const top = git(repoRoot, ['rev-parse', '--show-toplevel']).trim();
    return top.length > 0 ? fs.realpathSync.native(top) : undefined;
  } catch {
    return undefined;
  }
}

function hashPath(abs: string): string {
  try {
    const stat = fs.lstatSync(abs);
    if (stat.isSymbolicLink()) {
      return `link:${fs.readlinkSync(abs)}`;
    }
    if (!stat.isFile()) {
      return 'non-file';
    }
    return createHash('sha256').update(fs.readFileSync(abs)).digest('hex');
  } catch {
    return 'absent';
  }
}

/**
 * Returns undefined outside a git work tree. Paths are relative to the git
 * top level with `/`. Paths under any of `excludePrefixes` (relative to
 * `repoRoot`) are left out. Pass `top` from `gitToplevel` to skip resolving it again.
 */
export function snapshotWorktree(
  repoRoot: string,
  excludePrefixes: string[] = [],
  top: string | undefined = gitToplevel(repoRoot),
): WorktreeSnapshot | undefined {
  if (!top) {
    return undefined;
  }
  const base = path.relative(top, fs.realpathSync.native(repoRoot)).split(path.sep).join('/');
  const excluded = excludePrefixes.map((prefix) =>
    [base, prefix.split(path.sep).join('/')].filter((part) => part.length > 0).join('/'),
  );
  const raw = git(top, ['status', '--porcelain=v1', '-z', '--untracked-files=all']);
  const tokens = raw.split('\0').filter((token) => token.length > 0);
  const snapshot: WorktreeSnapshot = new Map();
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]!;
    const code = token.slice(0, 2);
    const rel = token.slice(3);
    if (code.includes('R') || code.includes('C')) {
      i += 1;
    }
    if (excluded.some((prefix) => rel === prefix || rel.startsWith(`${prefix}/`))) {
      continue;
    }
    snapshot.set(rel, `${code}:${hashPath(path.join(top, rel))}`);
  }
  return snapshot;
}

/** Paths whose status or content differs between two snapshots, sorted. */
export function diffSnapshots(before: WorktreeSnapshot, after: WorktreeSnapshot): string[] {
  const changed = new Set<string>();
  for (const [rel, value] of before) {
    if (after.get(rel) !== value) {
      changed.add(rel);
    }
  }
  for (const [rel, value] of after) {
    if (before.get(rel) !== value) {
      changed.add(rel);
    }
  }
  return [...changed].sort();
}
