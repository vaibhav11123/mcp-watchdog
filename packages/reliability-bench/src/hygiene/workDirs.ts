/**
 * Synthetic work dirs and explicit host cwd placement. Importable without the
 * vscode module.
 *
 * Work dirs live under the OS temp dir, never inside the repository, so a run
 * cannot dirty the checkout and the checkout cannot leak into a run. Where a
 * host runs (its cwd) is a declared factor of every experiment:
 *
 * - `containing-unit`: the cwd is the unit root, so it contains every work dir
 *   of the unit (the relation the earlier in-repo work dirs had with a
 *   checkout cwd);
 * - `outside-unit`: the cwd is a fresh empty dir that contains no work dir;
 * - `repo-root`: the cwd is the checkout, kept only where a recorded runner
 *   already used it.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const CWD_PLACEMENTS = ['containing-unit', 'outside-unit', 'repo-root'] as const;

export type CwdPlacement = (typeof CWD_PLACEMENTS)[number];

export interface WorkUnit {
  /** Fresh dir under the OS temp dir that holds this unit's work dirs. */
  root: string;
  placement: CwdPlacement;
  /** Host cwd for this unit, derived from `placement`. */
  cwd: string;
}

function realpathOr(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

function comparable(p: string): string {
  const resolved = realpathOr(p);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/** True when `child` is `parent` or below it, after resolving symlinks. */
export function isInside(child: string, parent: string): boolean {
  const rel = path.relative(comparable(parent), comparable(child));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

export function assertOutsideRepo(dir: string, repoRoot: string): void {
  if (isInside(dir, repoRoot)) {
    throw new Error('work dir resolves inside the repository; set TMPDIR outside the checkout');
  }
}

/** A fresh `<tmp>/<prefix>XXXXXX` dir, checked to be outside the repository. */
export function syntheticWorkRoot(prefix: string, repoRoot: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try {
    assertOutsideRepo(dir, repoRoot);
  } catch (error) {
    fs.rmSync(dir, { recursive: true, force: true });
    throw error;
  }
  return dir;
}

export function placeCwd(placement: CwdPlacement, unitRoot: string, repoRoot: string): string {
  switch (placement) {
    case 'containing-unit':
      return unitRoot;
    case 'outside-unit':
      return syntheticWorkRoot(`${path.basename(unitRoot)}-cwd-`, repoRoot);
    case 'repo-root':
      return repoRoot;
    default: {
      const unknown: never = placement;
      throw new Error(`unknown cwd placement: ${String(unknown)}`);
    }
  }
}

/** One experimental unit: a fresh work root outside the repo and its declared host cwd. */
export function createWorkUnit(
  prefix: string,
  placement: CwdPlacement,
  repoRoot: string,
): WorkUnit {
  const root = syntheticWorkRoot(prefix, repoRoot);
  return { root, placement, cwd: placeCwd(placement, root, repoRoot) };
}
