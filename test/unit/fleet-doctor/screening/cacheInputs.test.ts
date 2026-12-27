import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildSync } from 'esbuild';
import { afterAll, describe, expect, it } from 'vitest';
import {
  REPO_ROOT,
  TIER1_SOURCES,
  reusableMeasurement,
} from '../../../../packages/reliability-bench/src/fleetDoctor/screening/main';

describe('screening cache keys cover what each result depends on', () => {
  it('the tier-1 implementation digest covers its whole import graph, and no scenario code', () => {
    const entries = ['simTier.ts', 'candidate.ts', 'design.ts'].map((n) =>
      path.join(REPO_ROOT, 'packages/reliability-bench/src/fleetDoctor/screening', n),
    );
    const { metafile } = buildSync({
      entryPoints: entries,
      bundle: true,
      platform: 'node',
      write: false,
      metafile: true,
      outdir: os.tmpdir(),
      logLevel: 'silent',
    });
    const inputs = Object.keys(metafile.inputs)
      .map((f) => path.relative(REPO_ROOT, path.resolve(f)).split(path.sep).join('/'))
      .filter((f) => !f.includes('node_modules'));
    const covered = (f: string) => TIER1_SOURCES.some((r) => f === r || f.startsWith(`${r}/`));
    expect(inputs.filter((f) => !covered(f))).toEqual([]);
    expect(inputs.some((f) => f.includes('/fleetDoctor/scenario/'))).toBe(false);
  });

  describe('stored real-process measurements', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-real-'));
    afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));
    const file = path.join(dir, 'fleet-dev-S2-01.json');
    fs.writeFileSync(
      file,
      JSON.stringify({
        episode_id: 'fleet-dev-S2-01',
        manifest_digest: 'm1',
        implementation: 'i1',
        calls: [],
      }),
    );

    it('are reused for the same manifest digest and measuring code', () => {
      expect(reusableMeasurement(file, 'm1', 'i1')).toMatchObject({
        episode_id: 'fleet-dev-S2-01',
      });
    });

    it('are measured again when the manifest or the code changed, or the file is missing or corrupt', () => {
      expect(reusableMeasurement(file, 'm2', 'i1')).toBeNull();
      expect(reusableMeasurement(file, 'm1', 'i2')).toBeNull();
      expect(reusableMeasurement(path.join(dir, 'missing.json'), 'm1', 'i1')).toBeNull();
      const bad = path.join(dir, 'bad.json');
      fs.writeFileSync(bad, '{');
      expect(reusableMeasurement(bad, 'm1', 'i1')).toBeNull();
    });
  });
});
