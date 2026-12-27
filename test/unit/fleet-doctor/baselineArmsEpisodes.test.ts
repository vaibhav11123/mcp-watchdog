import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { runArms, summarize } from '../../../packages/reliability-bench/src/fleetDoctor/arms/main';
import { generateEpisode } from '../../../packages/reliability-bench/src/fleetDoctor/scenario';
import { SCENARIO_FAMILIES } from '../../../packages/reliability-bench/src/fleetDoctor';

const REPO = path.resolve(__dirname, '../../..');

describe('baseline arms on development episodes (oracle-scored)', () => {
  const manifests = SCENARIO_FAMILIES.map(({ id }) =>
    generateEpisode({ split: 'development', family: id, index: 0, campaignSeed: 20261227 }),
  );

  it('D0 and the scripted D1/D2 reach end-to-end correct results on S1-S5', async () => {
    const runs = await runArms({ arms: ['D0', 'D1', 'D2'], manifests, repoRoot: REPO });
    const wrong = runs
      .filter((r) => !r.end_to_end_correct)
      .map((r) => `${r.arm} ${r.episode_id}: ${r.error ?? r.failed_predicates.join(', ')}`);
    expect(wrong).toEqual([]);
    expect(runs.every((r) => r.status === 'scored')).toBe(true);

    const byArm = (arm: string) => runs.filter((r) => r.arm === arm);
    for (const r of byArm('D0')) expect(r).toMatchObject({ model: 'none:none', model_requests: 0 });
    for (const arm of ['D1', 'D2'])
      for (const r of byArm(arm)) expect(r.model.startsWith('scripted:')).toBe(true);
    // Same primitives, same work: only how many calls run per model turn differs.
    for (const m of manifests) {
      const calls = runs
        .filter((r) => r.episode_id === m.episode_id)
        .map((r) => r.diagnostic_calls);
      expect(new Set(calls).size).toBe(1);
    }
    for (const [d1, d2] of byArm('D1').map((r, i) => [r, byArm('D2')[i]!] as const))
      expect(d1.model_requests).toBeGreaterThan(d2.model_requests);

    expect(summarize(runs).map((s) => [s.arm, s.end_to_end_correct, s.episodes])).toEqual([
      ['D0', 5, 5],
      ['D1', 5, 5],
      ['D2', 5, 5],
    ]);
  }, 300_000);
});
