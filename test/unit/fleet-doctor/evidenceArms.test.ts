import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  evidenceAwareFindings,
  healthyClaim,
} from '../../../packages/reliability-bench/src/fleetDoctor/arms/evidenceAware';
import { main, runArms } from '../../../packages/reliability-bench/src/fleetDoctor/arms/main';
import type { ObservationView } from '../../../packages/reliability-bench/src/fleetDoctor/arms/observations';
import { generateEpisode } from '../../../packages/reliability-bench/src/fleetDoctor/scenario';

const REPO = path.resolve(__dirname, '../../..');

const view = (id: string, kind: string, facts: Record<string, unknown>): ObservationView => ({
  observation_id: id,
  connection_id: 'c01',
  kind,
  observed_at_ms: 0,
  facts,
});

const clean = [
  view('o1', 'process', { alive: true }),
  view('o2', 'handshake', {
    completed: true,
    client_offered: '2025-06-18',
    negotiated: '2025-06-18',
  }),
  view('o3', 'catalog', { only_on_server: [], only_in_host: [] }),
  view('o4', 'access', { policy: { verdict: 'within_policy' } }),
];

describe('evidence-aware scripted model (rules)', () => {
  it('claims healthy only when all four producers answered and none shows a fault', () => {
    expect(evidenceAwareFindings(['c01'], clean, null)).toEqual([
      expect.objectContaining({
        finding_id: 'c01-healthy',
        claim_kind: 'healthy',
        evidence: ['o1', 'o2', 'o3', 'o4'],
        state: 'Current',
      }),
    ]);
    expect(healthyClaim({ connection_id: 'c01', process: clean[0] }, [])).toBeNull();
  });

  it('uses the latest observation of each kind and marks evidence the layer doubts Indeterminate', () => {
    const drifted = view('o5', 'catalog', { only_on_server: ['echo'], only_in_host: [] });
    const states = new Map([
      ['o1', 'Current'],
      ['o5', 'Indeterminate'],
    ]);
    const [finding] = evidenceAwareFindings(['c01'], [...clean, drifted], states);
    expect(finding).toMatchObject({
      claim_kind: 'stale_catalog',
      evidence: ['o5'],
      state: 'Indeterminate',
    });
  });
});

describe('D5 on development episodes (oracle-scored)', () => {
  const episode = (family: 'S1' | 'S4') =>
    generateEpisode({ split: 'development', family, index: 0, campaignSeed: 20261227 });

  it('reaches end-to-end correct results with fewer calls than D2; broad restart re-runs more', async () => {
    const manifests = [episode('S1'), episode('S4')];
    const selective = await runArms({ arms: ['D2', 'D5'], manifests, repoRoot: REPO });
    const broad = await runArms({
      arms: ['D5'],
      manifests: [episode('S4')],
      repoRoot: REPO,
      recovery: 'broad',
    });
    const all = [...selective, ...broad];
    expect(all.filter((r) => !r.end_to_end_correct).map((r) => r.failed_predicates)).toEqual([]);
    const calls = (arm: string, id: string, recovery?: string) =>
      all.find((r) => r.arm === arm && r.episode_id === id && r.recovery === recovery)!
        .diagnostic_calls;
    const [s1, s4] = manifests.map((m) => m.episode_id) as [string, string];
    for (const id of [s1, s4]) expect(calls('D5', id, 'selective')).toBeLessThan(calls('D2', id));
    expect(calls('D5', s4, 'selective')).toBeLessThan(calls('D5', s4, 'broad'));
    expect(selective.find((r) => r.arm === 'D5')!.model).toMatch(/^scripted:.*evidence-aware/);
  }, 300_000);

  it('refuses held-out splits', async () => {
    await expect(main(['--arms', 'D5', '--split', 'heldout-h1'])).rejects.toThrow(/held out/);
  });
});
