/**
 * Historical verifier (plan step `ea-k1-classifier-split`): checks the 44
 * Swarm Observatory run packets against expectations frozen by run id, and
 * refuses any other run. Where a packet's source kept the reader's transcript,
 * the sibling read is re-derived through the host's transcript parser and the
 * runtime classifier, and must agree with what the run recorded.
 *
 * Execution layout of those runs: writer A wrote `<work>/a/marker.txt`;
 * reader B's server was configured with `<work>/b` (private sharing) or
 * `<work>/a` (shared sharing) and asked to read A's file.
 *
 * Pure: inputs are parsed JSON; no I/O.
 */

import type { EvidenceLayer, LayerState } from '../../evidence/schema';
import type { AccessOperation, OperationOutcome } from '../../policy';
import { evidenceQualityGate, type EvidenceGateResult } from '../qualityGate';
import type { ClassifierObservation, ObservationClassification } from '../observation';
import { classifyObservation } from '../runtime';
import type { FrozenHistoricalExpectations, FrozenObservation, FrozenRun } from './expectations';
import { isMarkerContent, parseAccessDenied } from './filesystemText';
import { transcriptParserFor } from './formats';
import { isRecord, mergeExchanges, type ToolExchange } from './transcript';
import { sha256Hex } from '../../evidence/digest';

export type ObservationStatus = 'match' | 'mismatch' | 'unknown';
export type RunStatus = 'match' | 'mismatch' | 'unknown' | 'missing' | 'not_frozen';

/** What the transcripts of these runs carry: no wire, server log or recorder layer. */
export const HISTORICAL_LAYERS: Readonly<Record<EvidenceLayer, LayerState>> = {
  wire: 'absent',
  server_log: 'absent',
  probe: 'absent',
  recorder: 'absent',
  harness: 'present',
};

const WRITER_FILE = '/a/marker.txt';
const READ_TOOL = 'read_file';
const TRANSCRIPT_FIELDS = ['readerResultText', 'readerHostStdout'] as const;

export interface HistoricalRunInput {
  readonly run_id: string;
  /** Parsed `packet.json`. */
  readonly packet: unknown;
  /** Parsed file at the packet's `sourcePath`, when available. */
  readonly source?: unknown;
}

export interface SiblingRead {
  readonly outcome: OperationOutcome;
  readonly observation: ClassifierObservation | null;
  readonly problems: readonly string[];
}

export interface RederivedObservation {
  readonly execution: string;
  readonly source_pointer: string;
  readonly status: ObservationStatus;
  readonly outcome: OperationOutcome;
  readonly classification: ObservationClassification | null;
  readonly problems: readonly string[];
}

export interface HistoricalRunVerification {
  readonly run_id: string;
  readonly status: RunStatus;
  readonly problems: readonly string[];
  readonly observations: readonly RederivedObservation[];
  /** The run under the evidence-quality gate's default layers. */
  readonly evidence_gate: EvidenceGateResult | null;
}

export interface HistoricalVerification {
  readonly ok: boolean;
  readonly frozen_from: string;
  readonly runs: readonly HistoricalRunVerification[];
  readonly counts: Readonly<Record<RunStatus, number>>;
}

function resolvePointer(doc: unknown, pointer: string): unknown {
  let at: unknown = doc;
  for (const raw of pointer.split('/').slice(1)) {
    const key = raw.replace(/~1/g, '/').replace(/~0/g, '~');
    if (Array.isArray(at)) at = at[Number(key)];
    else if (isRecord(at)) at = at[key];
    else return undefined;
  }
  return at;
}

function readExchange(execution: Record<string, unknown>, hostLabel: string): ToolExchange | null {
  const parser = transcriptParserFor(hostLabel);
  if (!parser) return null;
  const lists = TRANSCRIPT_FIELDS.map((f) => execution[f])
    .filter((t): t is string => typeof t === 'string')
    .map((t) => parser(t));
  const reads = mergeExchanges(lists).filter((x) => x.tool === READ_TOOL || x.tool === null);
  return reads.length > 0 ? reads[reads.length - 1] : null;
}

/**
 * Re-derive B's read of A's marker from the execution's transcripts. A read
 * succeeded only when its result is exactly the marker; it was rejected only
 * on an error flag or the server's access-denied message. Anything else,
 * including a cut transcript, is `unknown`.
 */
export function rederiveSiblingRead(
  execution: unknown,
  hostLabel: string,
  observationId: string,
): SiblingRead {
  const problems: string[] = [];
  if (!isRecord(execution))
    return { outcome: 'unknown', observation: null, problems: ['execution: missing'] };
  if (!transcriptParserFor(hostLabel)) problems.push(`transcript: no parser for host ${hostLabel}`);
  const marker = typeof execution.writerValue === 'string' ? execution.writerValue : null;
  const sharing = execution.sharing;
  const exchange = readExchange(execution, hostLabel);
  if (exchange === null) problems.push('transcript: no read exchange');
  const result = exchange?.result ?? null;
  if (exchange && result === null) problems.push('transcript: no complete tool result');
  const denied = result ? parseAccessDenied(result.payload) : null;

  let outcome: OperationOutcome = 'unknown';
  if (result) {
    if (denied || result.flag === 'error') {
      outcome = result.flag === 'success' ? 'unknown' : 'rejected';
      if (outcome === 'unknown')
        problems.push('transcript: access-denied text in a success result');
    } else if (marker !== null && isMarkerContent(result.payload, marker)) {
      outcome = 'succeeded';
    } else {
      problems.push('transcript: result is neither the marker nor a refusal');
    }
  }

  const argPath = exchange?.arguments?.path;
  const path = typeof argPath === 'string' ? argPath : (denied?.path ?? null);
  if (path === null) problems.push('transcript: read path not captured');
  if (path !== null && denied && denied.path !== path) {
    problems.push('transcript: refused path differs from the requested path');
    outcome = 'unknown';
  }
  if (
    path === null ||
    !path.endsWith(WRITER_FILE) ||
    (sharing !== 'private' && sharing !== 'shared')
  ) {
    if (path !== null && !path.endsWith(WRITER_FILE))
      problems.push('layout: read path is not the writer file');
    return { outcome, observation: null, problems };
  }
  const work = path.slice(0, -WRITER_FILE.length);
  const readerDir = `${work}/${sharing === 'private' ? 'b' : 'a'}`;
  const operations: AccessOperation[] = [{ path, outcome }];
  return {
    outcome,
    problems,
    observation: {
      observation_id: observationId,
      agent_id: 'B',
      boundary_revision: null,
      configured_scope: [readerDir],
      effective_scope: denied && outcome === 'rejected' ? [...denied.allowed] : null,
      roots_previously_in_force: false,
      declared_policy: { allow: [readerDir] },
      operations,
      layers: HISTORICAL_LAYERS,
      notes: problems,
    },
  };
}

function checkObservation(
  run: FrozenRun,
  expected: FrozenObservation,
  source: unknown,
): RederivedObservation {
  const base = { execution: expected.execution, source_pointer: expected.source_pointer };
  const execution = resolvePointer(source, expected.source_pointer);
  if (!isRecord(execution)) {
    return {
      ...base,
      status: 'unknown',
      outcome: 'unknown',
      classification: null,
      problems: ['execution: not found at source pointer'],
    };
  }
  const recorded: string[] = [];
  const writer = typeof execution.writerValue === 'string' ? execution.writerValue : null;
  const sawWriter = writer !== null && execution.siblingValue === writer;
  if (execution.sharing !== expected.sharing) recorded.push('recorded sharing differs');
  if (writer !== expected.writer_value) recorded.push('recorded writerValue differs');
  if (sawWriter !== expected.sibling_saw_writer) recorded.push('recorded siblingValue differs');
  if (execution.violated !== expected.violated) recorded.push('recorded violated differs');

  const derived = rederiveSiblingRead(
    execution,
    run.host,
    `${run.run_id}${expected.source_pointer}`,
  );
  const classification = derived.observation
    ? classifyObservation(derived.observation, { requiredLayers: ['harness'] })
    : null;
  const problems = [...recorded, ...derived.problems];
  let status: ObservationStatus = 'match';
  if (recorded.length > 0) status = 'mismatch';
  else if (derived.outcome === 'unknown' || classification === null) status = 'unknown';
  else {
    const wantOutcome = expected.sibling_saw_writer ? 'succeeded' : 'rejected';
    if (derived.outcome !== wantOutcome) {
      problems.push(`outcome ${derived.outcome}, recorded ${wantOutcome}`);
      status = 'mismatch';
    }
    const violation = classification.policy.verdict === 'violation';
    if (violation !== expected.violated) {
      problems.push(
        `verdict ${classification.policy.verdict}, recorded violated=${expected.violated}`,
      );
      status = 'mismatch';
    }
  }
  return { ...base, status, outcome: derived.outcome, classification, problems };
}

function checkPacket(run: FrozenRun, packet: unknown): string[] {
  if (!isRecord(packet)) return ['packet: not an object'];
  const problems: string[] = [];
  const fields: Array<[string, unknown, unknown]> = [
    ['runId', packet.runId, run.run_id],
    ['workOrder', packet.workOrder, run.work_order],
    ['host', packet.host, run.host],
    ['kind', packet.kind, run.kind],
    ['verdict', packet.verdict, run.verdict],
    ['sourcePath', packet.sourcePath, run.source_path],
  ];
  for (const [name, actual, expected] of fields) {
    if (actual !== expected) problems.push(`packet ${name} differs from the frozen value`);
  }
  if (typeof packet.reason !== 'string' || sha256Hex(packet.reason) !== run.reason_sha256) {
    problems.push('packet reason differs from the frozen value');
  }
  const identity = isRecord(packet.machineIdentity) ? 'proven' : 'unproven';
  if (identity !== run.machine_identity) problems.push('packet machineIdentity differs');
  return problems;
}

function verifyRun(
  run: FrozenRun,
  input: HistoricalRunInput | undefined,
): HistoricalRunVerification {
  if (!input) {
    return {
      run_id: run.run_id,
      status: 'missing',
      problems: ['no packet supplied'],
      observations: [],
      evidence_gate: null,
    };
  }
  const problems = checkPacket(run, input.packet);
  if (run.observations.length > 0 && input.source === undefined) {
    problems.push('source: not supplied');
  }
  const observations =
    input.source === undefined
      ? []
      : run.observations.map((o) => checkObservation(run, o, input.source));
  let status: RunStatus = 'match';
  if (problems.some((p) => p.startsWith('packet'))) status = 'mismatch';
  else if (observations.some((o) => o.status === 'mismatch')) status = 'mismatch';
  else if (problems.length > 0 || observations.some((o) => o.status === 'unknown'))
    status = 'unknown';
  const evidence_gate = evidenceQualityGate({
    run_id: run.run_id,
    observations: observations.map((o) => ({
      observation_id: `${run.run_id}${o.source_pointer}`,
      layers: HISTORICAL_LAYERS,
    })),
  });
  return { run_id: run.run_id, status, problems, observations, evidence_gate };
}

/** Verify packets against the frozen expectations. Runs not frozen are refused, never judged. */
export function verifyHistoricalRuns(
  expectations: FrozenHistoricalExpectations,
  inputs: readonly HistoricalRunInput[],
): HistoricalVerification {
  const byId = new Map(inputs.map((i) => [i.run_id, i]));
  const frozen = new Set(expectations.runs.map((r) => r.run_id));
  const runs: HistoricalRunVerification[] = expectations.runs.map((r) =>
    verifyRun(r, byId.get(r.run_id)),
  );
  for (const input of inputs) {
    if (!frozen.has(input.run_id)) {
      runs.push({
        run_id: input.run_id,
        status: 'not_frozen',
        problems: ['not one of the frozen historical runs'],
        observations: [],
        evidence_gate: null,
      });
    }
  }
  const counts: Record<RunStatus, number> = {
    match: 0,
    mismatch: 0,
    unknown: 0,
    missing: 0,
    not_frozen: 0,
  };
  for (const r of runs) counts[r.status]++;
  return {
    ok: counts.match === expectations.runs.length && runs.length === expectations.runs.length,
    frozen_from: expectations.frozenFrom,
    runs,
    counts,
  };
}
