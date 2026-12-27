import { describe, expect, it } from 'vitest';
import {
  checkEpisode,
  formatDifferences,
  type GoldenFile,
} from '../../../packages/reliability-bench/src/fleetDoctor/reproduction';

/**
 * Replays the golden episodes of `families` on this machine: each must match
 * the committed fingerprint, and a rerun with the recorder off must match the
 * recorded run.
 */
export function replayEpisodes(golden: GoldenFile, families: readonly string[]): void {
  const entries = golden.episodes.filter((e) => families.includes(e.family));
  describe(`FD-G02 replay ${families.join(', ')}`, () => {
    it.each(entries.map((e) => [e.fingerprint.episode_id, e] as const))(
      '%s matches the golden fingerprint, and recording has no observer effect',
      async (id, entry) => {
        const check = await checkEpisode(golden, entry);
        expect(check.golden, formatDifferences(id, check.golden)).toEqual([]);
        expect(check.observer_effect, formatDifferences(id, check.observer_effect)).toEqual([]);
        expect(entry.fingerprint.verdict?.status).toBe('scored');
      },
      90_000,
    );
  });
}
