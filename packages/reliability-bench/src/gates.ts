/**
 * Magma-style reach → trigger → detect (+ replay / minimize) gates per seed.
 * Defaults are unknown until the runner fills them from evidence.
 */

export type ReachGate = 'reached' | 'not_reached' | 'unknown';
export type TriggerGate = 'triggered' | 'not_triggered' | 'unknown';
export type DetectGate = 'detected' | 'missed' | 'oracle_error' | 'unknown';
export type ReplayGate = 'replayed' | 'flaky' | 'not_attempted' | 'unknown';
export type MinimizeGate = 'preserved' | 'drifted' | 'not_attempted' | 'unknown';

export type Roadblock =
  | 'unmet_precondition'
  | 'unsupported_host_signal'
  | 'barrier_timeout'
  | 'transport_error'
  | 'target_behaved_correctly'
  | 'oracle_error'
  | 'harness_error'
  | 'unknown';

export type BenchVerdict = 'PASS' | 'FAIL' | 'INCONCLUSIVE' | 'HARNESS_ERROR';

export interface SeedGates {
  reach: ReachGate;
  trigger: TriggerGate;
  detect: DetectGate;
  replay: ReplayGate;
  minimize: MinimizeGate;
  roadblock: Roadblock;
  failure_fingerprint?: string;
  first_divergent_event?: string;
  blocking_precondition?: string;
  diagnostic_evidence?: string;
}

export function unknownGates(roadblock: Roadblock = 'unknown'): SeedGates {
  return {
    reach: 'unknown',
    trigger: 'unknown',
    detect: 'unknown',
    replay: 'not_attempted',
    minimize: 'not_attempted',
    roadblock,
  };
}

/** Score fixture Scenario B observation into Magma-style gates. */
export function scoreCatalogRaceGates(args: {
  staleOverwriteDetected: boolean | 'inconclusive';
  notificationReachedClient: boolean | 'inconclusive';
  hostRequestedUpdatedCatalog: boolean | 'inconclusive';
  barrierTimeout?: boolean;
  hostFacingAvailable: boolean;
}): SeedGates {
  if (args.barrierTimeout) {
    return {
      ...unknownGates('barrier_timeout'),
      reach: 'not_reached',
      replay: 'not_attempted',
      minimize: 'not_attempted',
    };
  }

  const notifyOk = args.notificationReachedClient === true;
  const refreshAttempted = args.hostRequestedUpdatedCatalog === true;
  const reach: ReachGate =
    notifyOk && refreshAttempted ? 'reached' : notifyOk ? 'reached' : 'not_reached';

  const triggered =
    args.staleOverwriteDetected === true
      ? 'triggered'
      : args.staleOverwriteDetected === false
        ? 'not_triggered'
        : 'unknown';

  if (!args.hostFacingAvailable) {
    return {
      reach,
      trigger: triggered,
      detect: 'unknown',
      replay: 'not_attempted',
      minimize: 'not_attempted',
      roadblock: 'unsupported_host_signal',
      blocking_precondition: 'host_facing_catalog',
    };
  }

  const detect: DetectGate =
    args.staleOverwriteDetected === true
      ? 'detected'
      : args.staleOverwriteDetected === false
        ? 'missed'
        : 'unknown';

  const roadblock: Roadblock =
    detect === 'detected'
      ? 'unknown'
      : triggered === 'not_triggered'
        ? 'target_behaved_correctly'
        : 'unknown';

  return {
    reach,
    trigger: triggered,
    detect,
    replay: 'not_attempted',
    minimize: 'not_attempted',
    roadblock,
    failure_fingerprint: detect === 'detected' ? 'stale_discovery_overwrite' : undefined,
  };
}

/**
 * Verdict for CAT-02-style claims.
 * Missing host-facing observation ⇒ INCONCLUSIVE (never a free FAIL).
 */
export function catalogRaceVerdict(args: {
  hostFacingAvailable: boolean;
  staleOverwriteDetected: boolean | 'inconclusive';
  expectFail: boolean;
}): BenchVerdict {
  if (!args.hostFacingAvailable) return 'INCONCLUSIVE';
  if (args.staleOverwriteDetected === 'inconclusive') return 'INCONCLUSIVE';
  if (args.expectFail) {
    return args.staleOverwriteDetected === true ? 'FAIL' : 'PASS';
  }
  return args.staleOverwriteDetected === true ? 'FAIL' : 'PASS';
}
