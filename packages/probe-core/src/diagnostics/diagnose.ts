import { classifyCause, type ClassifyCauseInput } from './classify';
import { recommendActions } from './recommend';
import { inferRecoveryRequirements, type RecoveryRequirement } from './evidence';
import type { Diagnosis, RuntimeObservation, VerifiedOutcome } from './types';

export interface DiagnoseInput extends ClassifyCauseInput {
  observation?: Partial<RuntimeObservation>;
  awsProfileId?: string;
  loginUrl?: string;
  stdioCommand?: string;
  wave2Actions?: boolean;
}

export function diagnose(input: DiagnoseInput): Diagnosis {
  const classified = classifyCause(input);
  const actions = recommendActions({
    causeId: classified.causeId,
    awsProfileId: input.awsProfileId,
    loginUrl: input.loginUrl,
    stdioCommand: input.stdioCommand,
    wave2Actions: input.wave2Actions,
  });

  const unknowns: string[] = [];
  const missingEvidence: string[] = [];
  const host = input.observation?.hostConnection ?? 'unknown';
  if (host === 'unknown') {
    unknowns.push('hostConnection unobserved — editor session health Unknown');
  }
  if (classified.causeId === 'generic') {
    unknowns.push('no narrower cause matched error text');
  }

  // Symptom ≠ cause: retry exhaustion alone does not establish spawn.closed.
  const abstained =
    classified.retryExhausted &&
    classified.causeId === 'generic' &&
    classified.confidence === 'low';
  if (abstained) {
    missingEvidence.push(
      'deeper probe error line (timeout, auth, spawn, transport) before asserting root cause',
    );
    unknowns.push('retry exhausted without establishing root cause — diagnosis abstained');
  }

  return {
    causeId: classified.causeId,
    confidence: classified.confidence,
    evidence: classified.evidence,
    unknowns,
    actions,
    retryExhausted: classified.retryExhausted,
    abstained: abstained || undefined,
    missingEvidence: missingEvidence.length ? missingEvidence : undefined,
    symptom: abstained ? 'retry_exhausted' : undefined,
  };
}

export function emptyObservation(partial?: Partial<RuntimeObservation>): RuntimeObservation {
  return {
    configuration: 'unknown',
    process: 'unknown',
    transport: 'unknown',
    protocol: 'unknown',
    discovery: 'unknown',
    auth: 'unknown',
    hostConnection: 'unknown',
    execution: 'not_tested',
    retryExhausted: false,
    observedAt: new Date().toISOString(),
    ...partial,
  };
}

function requirementMet(req: RecoveryRequirement, after: RuntimeObservation): boolean {
  switch (req) {
    case 'transport':
      return after.transport === 'connected';
    case 'discovery':
      return after.discovery === 'success';
    case 'auth':
      return after.auth === 'ok' || after.auth === 'not_required';
    case 'execution':
      // not_tested must NOT count as execution recovery
      return after.execution === 'successful';
    case 'hostConnection':
      return after.hostConnection === 'connected';
    default:
      return false;
  }
}

function beforeWasBad(before: RuntimeObservation): boolean {
  return (
    before.discovery === 'failed' ||
    before.auth === 'missing' ||
    before.auth === 'rejected' ||
    before.auth === 'expired' ||
    before.transport === 'disconnected' ||
    before.execution === 'failed' ||
    before.hostConnection === 'disconnected'
  );
}

/**
 * After Fix: recovery is bound to the original failure's postconditions.
 * Ping-after-tool-fail does not verify tool recovery.
 */
export function verifyRecovery(args: {
  before: RuntimeObservation;
  after: RuntimeObservation;
  /** Override inferred requirements from `before`. */
  require?: RecoveryRequirement[];
}): VerifiedOutcome {
  const beforeBad = beforeWasBad(args.before);
  const require = args.require ?? inferRecoveryRequirements(args.before);

  const afterWorse =
    (args.after.discovery === 'failed' && args.before.discovery !== 'failed') ||
    (args.after.auth === 'rejected' && args.before.auth === 'missing');
  if (afterWorse) return 'worsened';

  if (
    args.after.discovery === 'unknown' &&
    args.after.transport === 'unknown' &&
    args.after.auth === 'unknown'
  ) {
    return 'unknown';
  }

  // Do not claim resolved when there was no prior failure evidence.
  if (!beforeBad) return 'unresolved';

  if (require.length === 0) return 'unresolved';

  // Honesty: degraded (execution failed) must never count as resolved.
  if (args.after.execution === 'failed') {
    return 'unresolved';
  }
  if (
    args.after.auth === 'missing' ||
    args.after.auth === 'rejected' ||
    args.after.auth === 'expired' ||
    args.after.configuration === 'invalid'
  ) {
    if (require.includes('auth') || require.includes('discovery')) {
      return 'unresolved';
    }
  }

  const allMet = require.every((r) => requirementMet(r, args.after));
  return allMet ? 'resolved' : 'unresolved';
}
