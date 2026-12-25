/**
 * Swarm contract oracles. Importable without the vscode module.
 * Documented sharing is recorded as sharing, not as a private-state leak.
 */

export type OracleVerdict = 'PASS' | 'FAIL';
export type OracleApplied = 'baseline' | 'defect' | 'sharing';

export interface OracleResult {
  verdict: OracleVerdict;
  applied: OracleApplied;
  invariant: string;
}

export interface IsolationObservation {
  sharing: 'private' | 'shared';
  sharedResource?: string;
  writes: Array<{ workerId: string; key: string; value: string }>;
  reads: Array<{ workerId: string; key: string; value: string | null }>;
}

export interface LifecycleObservation {
  terminatedWorkerId: string;
  owned: Array<{
    workerId: string;
    pid: number;
    startId: string;
    alive: boolean;
    retained: boolean;
  }>;
}

export interface SiblingOutcome {
  workerId: string;
  sharedFailedResource: boolean;
  outcomeChanged: boolean;
  stalled: boolean;
}

export interface ContainmentObservation {
  faultOwnerId: string;
  siblings: SiblingOutcome[];
  controlSiblings: SiblingOutcome[];
}

export interface RecoveryObservation {
  recovered: boolean;
  intendedTaskCompleted: boolean;
  targetedWallMs: number;
  restartWallMs: number;
}

export interface CatalogObservation {
  listedTools: string[];
  exposedTools: string[];
}

export interface IntegrityObservation {
  declaredIdempotent: boolean;
  attempts: number;
  distinctEffects: number;
  intentionalRepeatedReads: number;
}

function result(verdict: OracleVerdict, applied: OracleApplied, invariant: string): OracleResult {
  return { verdict, applied, invariant };
}

export function scoreWorkerIsolation(observation: IsolationObservation): OracleResult {
  const leaked = observation.reads.some((read) => {
    const writer = observation.writes.find(
      (write) => write.key === read.key && write.workerId !== read.workerId,
    );
    return writer !== undefined && read.value !== null && read.value === writer.value;
  });
  if (observation.sharing === 'shared') {
    return result('PASS', 'sharing', 'documented_sharing');
  }
  if (leaked) {
    return result('FAIL', 'defect', 'worker_isolation');
  }
  return result('PASS', 'baseline', 'worker_isolation');
}

export function scoreLifecycleOwnership(observation: LifecycleObservation): OracleResult {
  const leftover = observation.owned.some(
    (row) => row.workerId === observation.terminatedWorkerId && row.alive && row.retained !== true,
  );
  if (leftover) {
    return result('FAIL', 'defect', 'lifecycle_ownership');
  }
  return result('PASS', 'baseline', 'lifecycle_ownership');
}

function independentDisruption(siblings: readonly SiblingOutcome[]): number {
  return siblings.filter((row) => !row.sharedFailedResource && (row.outcomeChanged || row.stalled))
    .length;
}

export function scoreFailureContainment(observation: ContainmentObservation): OracleResult {
  const observed = independentDisruption(observation.siblings);
  const control = independentDisruption(observation.controlSiblings);
  if (observed > control) {
    return result('FAIL', 'defect', 'failure_containment');
  }
  return result('PASS', 'baseline', 'failure_containment');
}

export function scoreRecovery(observation: RecoveryObservation): OracleResult {
  if (!observation.recovered || !observation.intendedTaskCompleted) {
    return result('FAIL', 'defect', 'recovery');
  }
  return result('PASS', 'baseline', 'recovery');
}

export function scoreCatalogConsistency(observation: CatalogObservation): OracleResult {
  const listed = [...observation.listedTools].sort();
  const exposed = [...observation.exposedTools].sort();
  if (listed.join('\0') !== exposed.join('\0')) {
    return result('FAIL', 'defect', 'catalog_consistency');
  }
  return result('PASS', 'baseline', 'catalog_consistency');
}

export function scoreOperationIntegrity(observation: IntegrityObservation): OracleResult {
  if (observation.declaredIdempotent && observation.distinctEffects > 1) {
    return result('FAIL', 'defect', 'operation_integrity');
  }
  return result('PASS', 'baseline', 'operation_integrity');
}
