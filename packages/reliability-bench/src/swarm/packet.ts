/**
 * Swarm run-packet and claim-ledger schema. Importable without the vscode module.
 * Fail closed: a missing transcript, a supported claim without run ids, a
 * hand-typed metric, a mixed-machine series, or a witness missing evidence
 * is rejected.
 */

export const REQUIRED_PACKET_FILES = [
  'manifest.json',
  'environment.json',
  'events.jsonl',
  'process-samples.jsonl',
  'mcp-transcript.jsonl',
  'model-metadata.json',
  'schedule.json',
  'metrics.json',
  'verdict.json',
  'trace.json',
  'provenance.json',
  'gates.json',
] as const;

export const REQUIRED_WITNESS_FIELDS = [
  'runtime',
  'pinnedVersions',
  'intendedContract',
  'initialConfiguration',
  'minimumRequiredWorkers',
  'minimumSequence',
  'observedViolation',
  'evidence',
  'replayCommand',
  'reproductionRate',
  'interventionResult',
  'machineId',
] as const;

export const REQUIRED_WITNESS_EVIDENCE_FIELDS = ['mcpTranscript', 'processTrace'] as const;

const PACKET_KINDS = new Set(['runtime', 'simulation', 'fixture', 'calibration']);

export class PacketSchemaError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PacketSchemaError';
  }
}

function fail(message: string): never {
  throw new PacketSchemaError(message);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function requireRecord(value: unknown, label: string): Record<string, unknown> {
  if (!isRecord(value)) {
    fail(`${label} must be an object`);
  }
  return value;
}

function requireNonEmptyString(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    fail(`${label} must be a non-empty string`);
  }
  return value;
}

function requireTranscript(value: unknown, label: string): unknown[] {
  if (!Array.isArray(value) || value.length === 0) {
    fail(`${label} is missing a transcript`);
  }
  return value;
}

function assertGeneratedMetric(metric: unknown, label: string): void {
  const record = requireRecord(metric, label);
  if (record.metricSource === 'hand_typed' || record.metricSource === 'hand-typed') {
    fail(`${label} uses a hand-typed metric`);
  }
  if (record.metricSource !== 'generated') {
    fail(`${label} metricSource must be generated`);
  }
  requireNonEmptyString(record.generator, `${label} generator`);
  requireNonEmptyString(record.formula, `${label} formula`);
  requireNonEmptyString(record.observationBoundary, `${label} observation boundary`);
  requireNonEmptyString(record.missingDataRule, `${label} missing-data rule`);
}

function collectMachineIds(series: unknown, label: string): string[] {
  if (series === undefined) {
    return [];
  }
  if (!Array.isArray(series)) {
    fail(`${label} series must be an array`);
  }
  const ids: string[] = [];
  for (const [index, row] of series.entries()) {
    const record = requireRecord(row, `${label} series[${index}]`);
    if (Array.isArray(record.machineIds)) {
      for (const id of record.machineIds) {
        ids.push(requireNonEmptyString(id, `${label} series machine id`));
      }
      continue;
    }
    ids.push(requireNonEmptyString(record.machineId, `${label} series machineId`));
  }
  return ids;
}

function assertSingleMachine(ids: string[], label: string): void {
  const unique = new Set(ids.filter((id) => id.length > 0));
  if (unique.size > 1) {
    fail(`${label} rejects a mixed-machine series`);
  }
}

export function assertWitness(witness: unknown, label: string): void {
  if (witness === undefined || witness === null) {
    return;
  }
  const record = requireRecord(witness, `${label} witness`);
  for (const field of REQUIRED_WITNESS_FIELDS) {
    if (!(field in record) || record[field] === undefined || record[field] === null) {
      fail(`${label} witness missing required field ${field}`);
    }
  }
  const evidence = requireRecord(record.evidence, `${label} witness evidence`);
  for (const field of REQUIRED_WITNESS_EVIDENCE_FIELDS) {
    if (!(field in evidence) || evidence[field] === undefined || evidence[field] === null) {
      fail(`${label} witness missing a required evidence field: ${field}`);
    }
  }
  requireTranscript(evidence.mcpTranscript, `${label} witness evidence mcpTranscript`);
  if (!Array.isArray(evidence.processTrace) || evidence.processTrace.length === 0) {
    fail(`${label} witness missing a required evidence field: processTrace`);
  }
  requireNonEmptyString(record.machineId, `${label} witness machineId`);
}

function assertClaimRow(id: string, claim: unknown, packetIds: Set<string>): void {
  const record = requireRecord(claim, `claim ${id}`);
  const status = requireNonEmptyString(record.status, `claim ${id} status`);
  if (status !== 'supported') {
    return;
  }
  const runIds = record.runIds;
  if (!Array.isArray(runIds) || runIds.length === 0) {
    fail(`supported claim ${id} is missing run ids`);
  }
  for (const runId of runIds) {
    const value = requireNonEmptyString(runId, `supported claim ${id} run id`);
    if (packetIds.size > 0 && !packetIds.has(value)) {
      fail(`supported claim ${id} references unknown run id ${value}`);
    }
  }
  if (record.metricSource === 'hand_typed' || record.metricSource === 'hand-typed') {
    fail(`supported claim ${id} uses a hand-typed metric`);
  }
  if (record.metricSource !== 'generated') {
    fail(`supported claim ${id} metricSource must be generated`);
  }
  requireNonEmptyString(record.generator, `supported claim ${id} generator`);
}

export function assertRunPacket(packet: unknown): void {
  const record = requireRecord(packet, 'run packet');
  requireNonEmptyString(record.runId, 'run packet runId');
  const machineId = requireNonEmptyString(record.machineId, 'run packet machineId');
  const kind = requireNonEmptyString(record.kind, 'run packet kind');
  if (!PACKET_KINDS.has(kind)) {
    fail(`run packet kind ${kind} is not allowed`);
  }

  const files = requireRecord(record.files, 'run packet files');
  for (const name of REQUIRED_PACKET_FILES) {
    if (files[name] !== true) {
      fail(`run packet missing required file ${name}`);
    }
  }

  requireTranscript(record.mcpTranscript, 'run packet');
  assertGeneratedMetric(record.metrics, 'run packet metrics');

  const provenance = requireRecord(record.provenance, 'run packet provenance');
  const provenanceMachine = requireNonEmptyString(
    provenance.machineId,
    'run packet provenance machineId',
  );
  if (provenanceMachine !== machineId) {
    fail('run packet rejects a mixed-machine series');
  }

  const seriesIds = collectMachineIds(record.series, 'run packet');
  assertSingleMachine([machineId, ...seriesIds], 'run packet');
  assertWitness(record.witness, 'run packet');

  if (record.claims !== undefined) {
    const claims = requireRecord(record.claims, 'run packet claims');
    const packetIds = new Set([requireNonEmptyString(record.runId, 'run packet runId')]);
    for (const [id, claim] of Object.entries(claims)) {
      assertClaimRow(id, claim, packetIds);
    }
  }
}

export function assertClaimLedger(ledger: unknown): void {
  const record = requireRecord(ledger, 'claim ledger');
  const claims = requireRecord(record.claims, 'claim ledger claims');

  const packetIds = new Set<string>();
  const packetMachines = new Map<string, string>();
  if (record.packets !== undefined) {
    const packets = requireRecord(record.packets, 'claim ledger packets');
    for (const [runId, packet] of Object.entries(packets)) {
      packetIds.add(runId);
      const row = requireRecord(packet, `claim ledger packet ${runId}`);
      packetMachines.set(runId, requireNonEmptyString(row.machineId, `packet ${runId} machineId`));
      if ('mcpTranscript' in row) {
        requireTranscript(row.mcpTranscript, `claim ledger packet ${runId}`);
      }
      if (row.metrics !== undefined) {
        assertGeneratedMetric(row.metrics, `claim ledger packet ${runId} metrics`);
      }
      if (row.witness !== undefined) {
        assertWitness(row.witness, `claim ledger packet ${runId}`);
      }
    }
  }

  for (const [id, claim] of Object.entries(claims)) {
    assertClaimRow(id, claim, packetIds);
    if (isRecord(claim) && claim.status === 'supported' && Array.isArray(claim.runIds)) {
      const machines = claim.runIds
        .filter((runId): runId is string => typeof runId === 'string')
        .map((runId) => packetMachines.get(runId))
        .filter((machineId): machineId is string => typeof machineId === 'string');
      assertSingleMachine(machines, `supported claim ${id}`);
    }
  }

  if (record.series !== undefined) {
    if (!Array.isArray(record.series)) {
      fail('claim ledger series must be an array');
    }
    for (const [index, series] of record.series.entries()) {
      const row = requireRecord(series, `claim ledger series[${index}]`);
      const ids = collectMachineIds([row], 'claim ledger');
      if (Array.isArray(row.runIds)) {
        for (const runId of row.runIds) {
          const machineId = packetMachines.get(requireNonEmptyString(runId, 'series run id'));
          if (machineId !== undefined) {
            ids.push(machineId);
          }
        }
      }
      assertSingleMachine(ids, 'claim ledger');
    }
  }

  if (record.witness !== undefined) {
    assertWitness(record.witness, 'claim ledger');
  }
}
