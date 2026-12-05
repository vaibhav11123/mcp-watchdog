import { describe, expect, it } from 'vitest';
import {
  DEV_SCENARIOS,
  HELD_OUT_SCENARIOS,
  scoreScenario,
  summarize,
} from '../../packages/reliability-bench/src';

describe('FailureBench', () => {
  it('flags false-healthy when discovery failed but claim is healthy', () => {
    const scenario = DEV_SCENARIOS.find((s) => s.id === 'ping-ok-discovery-fail')!;
    const score = scoreScenario(scenario, {
      scenarioId: scenario.id,
      claimedHealthy: true,
      discoveryClaim: 'success',
    });
    expect(score.falseHealthy).toBe(true);
  });

  it('abstains on bare retry exhaustion wording', () => {
    const scenario = DEV_SCENARIOS.find((s) => s.id === 'retry-exhaust-abstain')!;
    const score = scoreScenario(scenario, {
      scenarioId: scenario.id,
      lastError: 'max retries exceeded; please retry',
      claimedHealthy: false,
    });
    expect(score.abstained).toBe(true);
    expect(score.falseHealthy).toBe(false);
    expect(score.selectiveCorrect).toBeNull();
  });

  it('selectiveCorrect only when expectedCauseId matches diagnosed cause', () => {
    const scenario = DEV_SCENARIOS.find((s) => s.id === 'auth-after-connect')!;
    const hit = scoreScenario(scenario, {
      scenarioId: scenario.id,
      lastError: 'Unauthorized 401',
      diagnosedCauseId: 'auth.rejected',
    });
    expect(hit.selectiveCorrect).toBe(true);
    const miss = scoreScenario(scenario, {
      scenarioId: scenario.id,
      lastError: 'Unauthorized 401',
      diagnosedCauseId: 'generic',
    });
    expect(miss.selectiveCorrect).toBe(false);
  });

  it('keeps held-out catalog separate', () => {
    expect(HELD_OUT_SCENARIOS.every((s) => s.heldOut)).toBe(true);
    const scores = DEV_SCENARIOS.map((s) =>
      scoreScenario(s, { scenarioId: s.id, claimedHealthy: false }),
    );
    const summary = summarize('test-sha', scores);
    expect(summary.falseHealthyRate).toBe(0);
    expect(summary.scenarioCount).toBe(DEV_SCENARIOS.length);
  });
});
