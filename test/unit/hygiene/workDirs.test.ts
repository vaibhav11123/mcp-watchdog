import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  assertOutsideRepo,
  createWorkUnit,
  CWD_PLACEMENTS,
  isInside,
  syntheticWorkRoot,
} from '../../../packages/reliability-bench/src/hygiene/workDirs';
import { INVB_CWD_PLACEMENT } from '../../../packages/reliability-bench/src/swarm/investigateB';
import { INVC_CWD_PLACEMENT } from '../../../packages/reliability-bench/src/swarm/investigateC';
import { M014_CWD_PLACEMENT } from '../../../packages/reliability-bench/src/swarm/discoverM014';
import { M015_CWD_PLACEMENT } from '../../../packages/reliability-bench/src/swarm/interveneM015';

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const temps: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of temps.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function track(dir: string): string {
  temps.push(dir);
  return dir;
}

describe('synthetic work dirs', () => {
  it('creates work roots under the OS temp dir, outside the repository', () => {
    const root = track(syntheticWorkRoot('hygiene-unit-', REPO_ROOT));
    expect(isInside(root, os.tmpdir())).toBe(true);
    expect(isInside(root, REPO_ROOT)).toBe(false);
    expect(() => assertOutsideRepo(root, REPO_ROOT)).not.toThrow();
  });

  it('refuses a temp dir inside the repository and leaves nothing behind', () => {
    const fakeRepo = track(fs.mkdtempSync(path.join(os.tmpdir(), 'hygiene-repo-')));
    const inside = path.join(fakeRepo, '.tmp');
    fs.mkdirSync(inside);
    vi.spyOn(os, 'tmpdir').mockReturnValue(inside);
    expect(() => syntheticWorkRoot('wd-', fakeRepo)).toThrow(/inside the repository/);
    expect(fs.readdirSync(inside)).toEqual([]);
  });

  it('treats the repository itself and its children as inside', () => {
    expect(isInside(REPO_ROOT, REPO_ROOT)).toBe(true);
    expect(isInside(path.join(REPO_ROOT, 'packages'), REPO_ROOT)).toBe(true);
    expect(isInside(path.dirname(REPO_ROOT), REPO_ROOT)).toBe(false);
  });
});

describe('cwd placement', () => {
  it('places the cwd at the unit root when it must contain the work dirs', () => {
    const unit = createWorkUnit('hygiene-contain-', 'containing-unit', REPO_ROOT);
    track(unit.root);
    const a = path.join(unit.root, 'a');
    fs.mkdirSync(a);
    expect(unit.cwd).toBe(unit.root);
    expect(isInside(a, unit.cwd)).toBe(true);
  });

  it('places the cwd in a fresh dir that contains no work dir', () => {
    const unit = createWorkUnit('hygiene-outside-', 'outside-unit', REPO_ROOT);
    track(unit.root);
    track(unit.cwd);
    expect(isInside(unit.root, unit.cwd)).toBe(false);
    expect(isInside(unit.cwd, unit.root)).toBe(false);
    expect(isInside(unit.cwd, REPO_ROOT)).toBe(false);
    expect(fs.readdirSync(unit.cwd)).toEqual([]);
  });

  it('uses the checkout only when declared', () => {
    const unit = createWorkUnit('hygiene-repo-', 'repo-root', REPO_ROOT);
    track(unit.root);
    expect(unit.cwd).toBe(REPO_ROOT);
  });

  it('declares a placement for every recorded runner', () => {
    for (const placement of [
      M014_CWD_PLACEMENT,
      M015_CWD_PLACEMENT,
      INVB_CWD_PLACEMENT,
      INVC_CWD_PLACEMENT,
    ]) {
      expect(CWD_PLACEMENTS).toContain(placement);
    }
    expect(M014_CWD_PLACEMENT).toBe('containing-unit');
    expect(M015_CWD_PLACEMENT).toBe('containing-unit');
  });
});
