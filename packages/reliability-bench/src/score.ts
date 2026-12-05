import { diagnose } from '../../probe-core/src/diagnostics/diagnose';
import type { CauseId } from '../../probe-core/src/diagnostics/index';
import type { BenchScenario } from './scenarios';

export interface BenchPrediction {
  scenarioId: string;
  /** Watchdog-facing observation summary under test. */
  lastError?: string;
  lastProbeError?: string;
  claimedHealthy?: boolean;
  discoveryClaim?: 'success' | 'failed' | 'unknown';
  /** Diagnosed cause when the system under test emits one. */
  diagnosedCauseId?: CauseId;
}

export interface ScenarioScore {
  scenarioId: string;
  falseHealthy: boolean;
  abstained: boolean;
  /**
   * True/false only when the scenario declares `expectedCauseId` and the
   * prediction supplies a non-abstaining cause to compare. Otherwise null
   * (not scored — never invent selective accuracy).
   */
  selectiveCorrect: boolean | null;
}

/** Score one scenario against independent ground truth. */
export function scoreScenario(
  scenario: BenchScenario,
  prediction: BenchPrediction,
): ScenarioScore {
  const falseHealthy =
    !!prediction.claimedHealthy &&
    (scenario.groundTruth.discovery === 'failure' ||
      scenario.groundTruth.auth === 'rejected' ||
      scenario.groundTruth.ping === 'failure');

  const d = diagnose({
    serverName: scenario.id,
    lastError: prediction.lastError,
    lastProbeError: prediction.lastProbeError,
  });

  const abstained = !!d.abstained;

  let selectiveCorrect: boolean | null = null;
  const expected = scenario.expectedCauseId;
  const predicted = prediction.diagnosedCauseId ?? (!abstained && prediction.lastError ? d.causeId : undefined);
  if (expected && predicted && !abstained) {
    selectiveCorrect = predicted === expected;
  }

  return {
    scenarioId: scenario.id,
    falseHealthy,
    abstained,
    selectiveCorrect,
  };
}

export interface BenchSummary {
  baselineSha: string;
  scenarioCount: number;
  falseHealthyRate: number;
  abstentionRate: number;
  scores: ScenarioScore[];
}

export function summarize(
  baselineSha: string,
  scores: ScenarioScore[],
): BenchSummary {
  const n = scores.length || 1;
  return {
    baselineSha,
    scenarioCount: scores.length,
    falseHealthyRate: scores.filter((s) => s.falseHealthy).length / n,
    abstentionRate: scores.filter((s) => s.abstained).length / n,
    scores,
  };
}
