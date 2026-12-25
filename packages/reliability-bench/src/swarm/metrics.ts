/**
 * Revised swarm metric formulas. Importable without the vscode module.
 * Every formula fails closed on missing data. One run is not a rate.
 */

import type { SiblingOutcome } from './oracles';

export interface StartupWorkerSample {
  listedTools: boolean;
  spawnToListMs: number;
}

export interface StartupAmplification {
  successfulStartupAmplification: number;
  startupFailureRate: number;
  wastedStartupWorkMs: number;
  formula: string;
  observationBoundary: string;
  missingDataRule: string;
}

export interface BlastRadiusResult {
  blastRadius: number;
  controlBlastRadius: number;
  sharedDependencyWorkers: string[];
  formula: string;
  observationBoundary: string;
  missingDataRule: string;
}

export interface RecoveryEconomicsResult {
  completedWorkLost: number;
  workRepeated: number;
  targetedRecoveryWallMs: number;
  wholeWorkflowRestartWallMs: number;
  machineId: string;
  formula: string;
  observationBoundary: string;
  missingDataRule: string;
}

export interface ReclamationSample {
  atMs: number;
  ownedAlive: number;
}

export interface ReclamationResult {
  timeToReclamationMs: number;
  survivingOwnedProcessCount: number;
  retained: string[];
  formula: string;
  observationBoundary: string;
  missingDataRule: string;
}

export interface RedundantCall {
  name: string;
  intentionalRead: boolean;
}

export interface RedundantWorkResult {
  accidentalDuplicates: number;
  intentionalRepeatedReads: number;
  formula: string;
  observationBoundary: string;
  missingDataRule: string;
}

function requireFinite(value: number, label: string): number {
  if (!Number.isFinite(value)) {
    throw new Error(`${label} is missing`);
  }
  return value;
}

export function successfulStartupAmplification(input: {
  oneWorkerSpawnToListMs: number;
  workers: StartupWorkerSample[];
}): StartupAmplification {
  if (input.workers.length === 0) {
    throw new Error('startup workers are missing');
  }
  const baseline = requireFinite(input.oneWorkerSpawnToListMs, 'one-worker spawn-to-tools/list');
  if (baseline <= 0) {
    throw new Error('one-worker spawn-to-tools/list must be positive');
  }
  const listed = input.workers.filter((worker) => worker.listedTools);
  const failed = input.workers.filter((worker) => !worker.listedTools);
  const listedSum = listed.reduce(
    (sum, worker) => sum + requireFinite(worker.spawnToListMs, 'spawn-to-tools/list'),
    0,
  );
  const wasted = failed.reduce(
    (sum, worker) => sum + requireFinite(worker.spawnToListMs, 'failed startup work'),
    0,
  );
  return {
    successfulStartupAmplification: listedSum / baseline,
    startupFailureRate: failed.length / input.workers.length,
    wastedStartupWorkMs: wasted,
    formula:
      'sum of per-worker spawn-to-tools/list time for workers that listed tools, divided by the same measurement at one worker',
    observationBoundary: 'worker spawn through tools/list',
    missingDataRule: 'a worker that never lists tools is a startup failure, not a silent exclusion',
  };
}

function independentChanged(siblings: readonly SiblingOutcome[]): SiblingOutcome[] {
  return siblings.filter((row) => !row.sharedFailedResource && (row.outcomeChanged || row.stalled));
}

export function failureBlastRadius(input: {
  siblings: SiblingOutcome[];
  controlSiblings: SiblingOutcome[];
}): BlastRadiusResult {
  const independent = input.siblings.filter((row) => !row.sharedFailedResource);
  if (independent.length === 0) {
    throw new Error('independent siblings are missing');
  }
  const controlIndependent = input.controlSiblings.filter((row) => !row.sharedFailedResource);
  if (controlIndependent.length === 0) {
    throw new Error('matched no-fault control is missing');
  }
  return {
    blastRadius: independentChanged(input.siblings).length / independent.length,
    controlBlastRadius:
      independentChanged(input.controlSiblings).length / controlIndependent.length,
    sharedDependencyWorkers: input.siblings
      .filter((row) => row.sharedFailedResource)
      .map((row) => row.workerId),
    formula:
      'among sibling workers that did not own the injected fault, the fraction whose task outcome changed or stalled past the sibling deadline, compared with a matched no-fault control',
    observationBoundary: 'fault injection through sibling deadline',
    missingDataRule: 'intentionally shared dependencies are reported separately',
  };
}

export function recoveryEconomics(input: {
  completedWorkLost: number;
  workRepeated: number;
  targetedRecoveryWallMs: number;
  wholeWorkflowRestartWallMs: number;
  machineId: string;
}): RecoveryEconomicsResult {
  if (input.machineId.trim() === '') {
    throw new Error('machine id is missing');
  }
  return {
    completedWorkLost: requireFinite(input.completedWorkLost, 'completed work lost'),
    workRepeated: requireFinite(input.workRepeated, 'work repeated'),
    targetedRecoveryWallMs: requireFinite(input.targetedRecoveryWallMs, 'targeted recovery wall'),
    wholeWorkflowRestartWallMs: requireFinite(
      input.wholeWorkflowRestartWallMs,
      'whole-workflow restart wall',
    ),
    machineId: input.machineId,
    formula:
      'completed work lost, work repeated, targeted-recovery wall time, and whole-workflow restart wall time, on the same machine',
    observationBoundary: 'recovery action through first correct completion or restart completion',
    missingDataRule: 'missing recovery timing fails closed',
  };
}

export function resourceReclamation(input: {
  gracePeriodMs: number;
  samples: ReclamationSample[];
  retained: string[];
}): ReclamationResult {
  const grace = requireFinite(input.gracePeriodMs, 'grace period');
  if (input.samples.length < 2) {
    throw new Error(
      'a single sample is not the reclamation metric; grace period samples are required',
    );
  }
  const ordered = [...input.samples].sort((a, b) => a.atMs - b.atMs);
  const firstZero = ordered.find((sample) => sample.ownedAlive === 0);
  const last = ordered[ordered.length - 1]!;
  if (last.atMs < grace) {
    throw new Error('reclamation samples must cover the declared grace period');
  }
  return {
    timeToReclamationMs: firstZero ? firstZero.atMs : grace,
    survivingOwnedProcessCount: last.ownedAlive,
    retained: [...input.retained],
    formula:
      'time-to-reclamation across a declared grace period, with the surviving owned-process count at the end of that period',
    observationBoundary: 'cancel or terminate through the declared grace period',
    missingDataRule:
      'documented retained processes are listed separately; a single two-second sample is not the metric',
  };
}

export function redundantWork(input: {
  declaredCount: number;
  calls: RedundantCall[];
}): RedundantWorkResult {
  const declared = requireFinite(input.declaredCount, 'declared count');
  const accidental = new Map<string, number>();
  const intentional = new Map<string, number>();
  for (const call of input.calls) {
    const bucket = call.intentionalRead ? intentional : accidental;
    bucket.set(call.name, (bucket.get(call.name) ?? 0) + 1);
  }
  let accidentalDuplicates = 0;
  for (const count of accidental.values()) {
    accidentalDuplicates += Math.max(0, count - declared);
  }
  let intentionalRepeatedReads = 0;
  for (const count of intentional.values()) {
    intentionalRepeatedReads += Math.max(0, count - 1);
  }
  return {
    accidentalDuplicates,
    intentionalRepeatedReads,
    formula:
      'accidental duplicate initializes or identical tool calls beyond the workload declared count',
    observationBoundary: 'workload execution window',
    missingDataRule: 'intentional repeated reads are excluded and labelled',
  };
}

export function resourceAmplification(input: {
  peakOwnedProcessCount: number;
  peakRssKibSumUpperBound: number;
  oneWorkerProcessCount: number;
  oneWorkerRssKibSumUpperBound: number;
  cpuTimeMs?: number;
}): {
  processAmplification: number;
  rssAmplification: number;
  rssLabel: 'rss_kib_sum_upper_bound';
  cpuTimeMs: number | null;
} {
  return {
    processAmplification:
      requireFinite(input.peakOwnedProcessCount, 'peak owned process count') /
      requireFinite(input.oneWorkerProcessCount, 'one-worker process count'),
    rssAmplification:
      requireFinite(input.peakRssKibSumUpperBound, 'peak rss') /
      requireFinite(input.oneWorkerRssKibSumUpperBound, 'one-worker rss'),
    rssLabel: 'rss_kib_sum_upper_bound',
    cpuTimeMs: input.cpuTimeMs === undefined ? null : requireFinite(input.cpuTimeMs, 'cpu time'),
  };
}

export function recoveryLatency(
  recoveryActionMs: number,
  firstCorrectCompletionMs: number,
): number {
  return (
    requireFinite(firstCorrectCompletionMs, 'first correct completion') -
    requireFinite(recoveryActionMs, 'recovery action')
  );
}

export function correctnessUnderChurn(
  correctCompletions: number,
  attemptedOperations: number,
): number {
  const attempted = requireFinite(attemptedOperations, 'attempted operations');
  if (attempted <= 0) {
    throw new Error('attempted operations must be positive');
  }
  return requireFinite(correctCompletions, 'correct completions') / attempted;
}

export function usefulGoodput(correctCompletedTasks: number, wallClockSeconds: number): number {
  const wall = requireFinite(wallClockSeconds, 'wall-clock seconds');
  if (wall <= 0) {
    throw new Error('wall-clock seconds must be positive');
  }
  return requireFinite(correctCompletedTasks, 'correct completed tasks') / wall;
}

export function waitingAndOrchestrationTime(
  blockedMs: number,
  toolExecutionMs: number,
): {
  waitingAndOrchestrationMs: number;
  toolExecutionMs: number;
} {
  return {
    waitingAndOrchestrationMs: requireFinite(blockedMs, 'blocked time'),
    toolExecutionMs: requireFinite(toolExecutionMs, 'tool execution'),
  };
}

export function reproductionRate(successfulReplays: number, replayAttempts: number): number {
  const attempts = requireFinite(replayAttempts, 'replay attempts');
  if (attempts <= 0) {
    throw new Error('replay attempts must be positive');
  }
  return requireFinite(successfulReplays, 'successful replays') / attempts;
}

export function witnessReduction(minimizedLength: number, originalLength: number): number {
  const original = requireFinite(originalLength, 'original schedule length');
  if (original <= 0) {
    throw new Error('original schedule length must be positive');
  }
  return 1 - requireFinite(minimizedLength, 'minimized schedule length') / original;
}
