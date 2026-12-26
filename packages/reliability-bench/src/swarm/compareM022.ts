/**
 * M022 regression comparison. Importable without the vscode module.
 * Derives baseline and candidate compare packets from the M015 arms,
 * then recomputes contract, failure, resource, throughput, and reproduction fields.
 */

import fs from 'node:fs';
import path from 'node:path';
import { comparePackets, type ComparePacket, type CompareReport } from './commands';

export const M022_MACHINE_ID = 'cursor-cloud-agent-vm';
export const M022_GENERATOR = 'swarm-m022';
export const M022_PREVIOUS_FAILURE = 'filesystem_private_leak';

const BASELINE_REL = 'reproductions/swarm-study/intervention/control.json';
const CANDIDATE_REL = 'reproductions/swarm-study/intervention/intervention.json';
const DERIVED_BASELINE_REL = 'reproductions/swarm-study/compare/baseline.json';
const DERIVED_CANDIDATE_REL = 'reproductions/swarm-study/compare/candidate.json';
const COMPARE_REL = 'reports/swarm-study/compare.json';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function writeJson(abs: string, value: unknown): void {
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, `${JSON.stringify(value, null, 2)}\n`);
}

function requirePacket(repoRoot: string, rel: string): Record<string, unknown> {
  const abs = path.join(repoRoot, rel);
  if (!fs.existsSync(abs)) {
    throw new Error(`missing ${rel}`);
  }
  const parsed = JSON.parse(fs.readFileSync(abs, 'utf8')) as unknown;
  if (!isRecord(parsed)) {
    throw new Error(`${rel} must be an object`);
  }
  return parsed;
}

function captureBlob(turns: unknown): string {
  if (!Array.isArray(turns) || turns.length === 0) {
    return '';
  }
  return turns
    .map((turn) => (isRecord(turn) && typeof turn.bodySnippet === 'string' ? turn.bodySnippet : ''))
    .join('\n');
}

function launchArgs(value: unknown): string[] {
  if (!isRecord(value) || !Array.isArray(value.args)) {
    return [];
  }
  return value.args.filter((item): item is string => typeof item === 'string');
}

function stdoutDurationMs(stdout: string): number | null {
  const duration = /"duration_ms":(\d+)/.exec(stdout);
  if (duration) {
    return Number(duration[1]);
  }
  const stamps = [...stdout.matchAll(/"timestamp":"([^"]+)"/g)].map((match) =>
    Date.parse(match[1]),
  );
  const valid = stamps.filter((value) => Number.isFinite(value));
  if (valid.length < 2) {
    return null;
  }
  return Math.max(...valid) - Math.min(...valid);
}

export function deriveComparePacket(armPacket: Record<string, unknown>): ComparePacket {
  const execution = isRecord(armPacket.execution) ? armPacket.execution : armPacket;
  const capture = captureBlob(execution.readerCaptureTurns);
  const stdout = typeof execution.readerHostStdout === 'string' ? execution.readerHostStdout : '';
  const blob = `${capture}\n${stdout}`;
  const marker = typeof execution.writerValue === 'string' ? execution.writerValue : '';
  const sawMarker = blob.includes('read_file') && marker !== '' && blob.includes(marker);
  const denied = blob.includes('Access denied');
  const writerArgs = launchArgs(execution.writerLaunch ?? armPacket.writerLaunch);
  const readerArgs = launchArgs(execution.readerLaunch ?? armPacket.readerLaunch);
  if (writerArgs.length === 0 || readerArgs.length === 0) {
    throw new Error('compare source packet is missing filesystem launch args');
  }
  if (capture.trim() === '') {
    throw new Error('compare source packet is missing capture turns');
  }
  const confined = writerArgs.includes('--confine-roots') && readerArgs.includes('--confine-roots');
  const isolation = sawMarker ? 'violated' : denied ? 'held' : 'unmeasured';
  const fingerprint = sawMarker ? M022_PREVIOUS_FAILURE : 'none';
  const durationMs = stdoutDurationMs(stdout);
  const usefulGoodput =
    durationMs !== null && durationMs > 0 && isolation === 'held'
      ? 1000 / durationMs
      : durationMs !== null && durationMs > 0
        ? 0
        : undefined;
  const packet: ComparePacket = {
    machineId: typeof armPacket.machineId === 'string' ? armPacket.machineId : M022_MACHINE_ID,
    contracts: {
      filesystem_private_isolation: isolation,
      filesystem_roots_confinement: confined ? 'confined' : 'default-replace',
    },
    failures: fingerprint === 'none' ? [] : [fingerprint],
    failureFingerprint: fingerprint,
    reproduced: sawMarker,
  };
  if (usefulGoodput !== undefined) {
    packet.throughput = { usefulGoodput };
  }
  return packet;
}

function reportFromPackets(baseline: ComparePacket, candidate: ComparePacket): CompareReport {
  return comparePackets(baseline, candidate);
}

export function compareM022(repoRoot: string): Record<string, unknown> {
  const control = requirePacket(repoRoot, BASELINE_REL);
  const intervention = requirePacket(repoRoot, CANDIDATE_REL);
  const baseline = deriveComparePacket(control);
  const candidate = deriveComparePacket(intervention);
  writeJson(path.join(repoRoot, DERIVED_BASELINE_REL), {
    workOrder: 'M022',
    role: 'baseline',
    sourcePacket: BASELINE_REL,
    machineId: M022_MACHINE_ID,
    generator: M022_GENERATOR,
    metricSource: 'generated',
    ...baseline,
  });
  writeJson(path.join(repoRoot, DERIVED_CANDIDATE_REL), {
    workOrder: 'M022',
    role: 'candidate',
    sourcePacket: CANDIDATE_REL,
    machineId: M022_MACHINE_ID,
    generator: M022_GENERATOR,
    metricSource: 'generated',
    ...candidate,
  });
  const report = reportFromPackets(baseline, candidate);
  const packet = {
    workOrder: 'M022',
    machineId: M022_MACHINE_ID,
    generator: M022_GENERATOR,
    metricSource: 'generated',
    baselinePath: DERIVED_BASELINE_REL,
    candidatePath: DERIVED_CANDIDATE_REL,
    sourceBaseline: BASELINE_REL,
    sourceCandidate: CANDIDATE_REL,
    previousFailure: M022_PREVIOUS_FAILURE,
    contractChanges: report.contractChanges,
    newFailures: report.newFailures,
    resourceChange: {
      ...report.resourceChange,
      measured: report.resourceChange.baselinePeakRssKib !== null,
    },
    throughputChange: {
      ...report.throughputChange,
      measured:
        report.throughputChange.baselineUsefulGoodput !== null &&
        report.throughputChange.candidateUsefulGoodput !== null,
    },
    previousFailureReproduced: report.previousFailureStillReproduces,
    previousFailureStillReproduces: report.previousFailureStillReproduces,
  };
  writeJson(path.join(repoRoot, COMPARE_REL), packet);
  return packet;
}

function sameJson(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

export function checkM022(repoRoot: string): void {
  const compare = requirePacket(repoRoot, COMPARE_REL);
  if (!fs.existsSync(path.join(repoRoot, DERIVED_BASELINE_REL))) {
    throw new Error('baseline packet is missing');
  }
  if (!fs.existsSync(path.join(repoRoot, DERIVED_CANDIDATE_REL))) {
    throw new Error('candidate packet is missing');
  }
  const baselineFile = requirePacket(repoRoot, DERIVED_BASELINE_REL);
  const candidateFile = requirePacket(repoRoot, DERIVED_CANDIDATE_REL);
  if (compare.machineId !== M022_MACHINE_ID || compare.generator !== M022_GENERATOR) {
    throw new Error('M022 comparison is not a generated Cloud VM result');
  }
  if (compare.metricSource !== 'generated') {
    throw new Error('M022 uses a hand-typed comparison');
  }
  if (typeof compare.previousFailureReproduced !== 'boolean') {
    throw new Error('comparison does not say whether the previous failure reproduces');
  }
  const control = requirePacket(repoRoot, BASELINE_REL);
  const intervention = requirePacket(repoRoot, CANDIDATE_REL);
  const baseline = deriveComparePacket(control);
  const candidate = deriveComparePacket(intervention);
  if (
    !sameJson(baseline.contracts, baselineFile.contracts) ||
    !sameJson(baseline.failures, baselineFile.failures) ||
    baseline.failureFingerprint !== baselineFile.failureFingerprint
  ) {
    throw new Error('baseline compare packet is hand-typed or stale');
  }
  if (
    !sameJson(candidate.contracts, candidateFile.contracts) ||
    !sameJson(candidate.failures, candidateFile.failures) ||
    candidate.failureFingerprint !== candidateFile.failureFingerprint
  ) {
    throw new Error('candidate compare packet is hand-typed or stale');
  }
  const report = reportFromPackets(baseline, candidate);
  if (!sameJson(compare.contractChanges, report.contractChanges)) {
    throw new Error('contractChanges are hand-typed or stale');
  }
  if (!sameJson(compare.newFailures, report.newFailures)) {
    throw new Error('newFailures are hand-typed or stale');
  }
  if (
    !isRecord(compare.resourceChange) ||
    compare.resourceChange.increased !== report.resourceChange.increased
  ) {
    throw new Error('resourceChange is hand-typed or stale');
  }
  if (
    !isRecord(compare.throughputChange) ||
    compare.throughputChange.improved !== report.throughputChange.improved
  ) {
    throw new Error('throughputChange is hand-typed or stale');
  }
  if (compare.previousFailureReproduced !== report.previousFailureStillReproduces) {
    throw new Error('previousFailureReproduced is hand-typed or stale');
  }
}
