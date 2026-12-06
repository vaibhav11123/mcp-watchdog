/**
 * Evidence-first observation model (OBSERVE → PROVE → SHIP).
 * A dimension is only "success" when an operation was attempted and succeeded.
 */

export type EvidenceState =
  | 'observed_success'
  | 'observed_failure'
  | 'not_tested'
  | 'unsupported'
  | 'stale'
  | 'inferred'
  | 'unknown';

export type EvidenceSource =
  | 'ping'
  | 'listTools'
  | 'authProbe'
  | 'connect'
  | 'stderr'
  | 'passiveHttp'
  | 'host'
  | 'status_adapter';

export interface Evidence<T = unknown> {
  state: EvidenceState;
  value?: T;
  source: EvidenceSource;
  generation: number;
  observedAtMs: number;
  /** Human-readable note; never secret values. */
  note?: string;
}

export interface ProbeEvidenceBundle {
  generation: number;
  ping?: Evidence<'ok'>;
  listTools?: Evidence<{ toolCount: number }>;
  authProbe?: Evidence<'ok'>;
  connect?: Evidence<'ok'>;
}

export function isObservedSuccess(e: Evidence | undefined): boolean {
  return e?.state === 'observed_success';
}

export function isStale(e: Evidence | undefined, currentGeneration: number): boolean {
  return !!e && e.generation < currentGeneration;
}

export function evidenceSuccess<T>(
  source: EvidenceSource,
  generation: number,
  value?: T,
  observedAtMs = Date.now(),
): Evidence<T> {
  return { state: 'observed_success', value, source, generation, observedAtMs };
}

export function evidenceFailure<T = unknown>(
  source: EvidenceSource,
  generation: number,
  note?: string,
  observedAtMs = Date.now(),
): Evidence<T> {
  return { state: 'observed_failure', source, generation, observedAtMs, note };
}

export function evidenceNotTested<T = unknown>(
  source: EvidenceSource,
  generation: number,
  observedAtMs = Date.now(),
): Evidence<T> {
  return { state: 'not_tested', source, generation, observedAtMs };
}

/**
 * P0 invariants:
 * 1. No successful execution without execution evidence
 * 2. No stale observation overwrites a newer generation
 * 3. No unsupported capability classified as server failure
 * 4. No blocked-downstream op classified as independently observed failure
 * 5. No editor-session health claim without editor-session evidence
 * 6. No recovery claim without evidence satisfying the original failure's criteria
 */
export const EVIDENCE_INVARIANTS = [
  'no_execution_success_without_evidence',
  'no_stale_overwrite_newer_generation',
  'unsupported_not_server_failure',
  'blocked_downstream_not_independent_failure',
  'no_host_claim_without_host_evidence',
  'recovery_requires_matching_postcondition',
] as const;

export type EvidenceInvariantId = (typeof EVIDENCE_INVARIANTS)[number];

export type RecoveryRequirement =
  | 'transport'
  | 'discovery'
  | 'auth'
  | 'execution'
  | 'hostConnection';

/** Infer required postconditions from the pre-fix observation. */
export function inferRecoveryRequirements(
  before: import('./types').RuntimeObservation,
): RecoveryRequirement[] {
  const req: RecoveryRequirement[] = [];
  if (before.auth === 'missing' || before.auth === 'rejected' || before.auth === 'expired') {
    req.push('auth');
  }
  if (before.discovery === 'failed') req.push('discovery');
  if (before.transport === 'disconnected') req.push('transport');
  if (before.execution === 'failed') req.push('execution');
  if (before.hostConnection === 'disconnected') req.push('hostConnection');
  // If we only know something was bad via defaults, require transport recovery.
  if (req.length === 0) req.push('transport');
  return req;
}
