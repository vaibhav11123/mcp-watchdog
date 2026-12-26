#!/usr/bin/env node
/**
 * Swarm verify CLI.
 *
 *   npm run swarm:verify
 *
 * Loads claims, packets, ledger, curves, and study texts from disk.
 * Missing required inputs fail closed. Once any Station 3 artifact exists,
 * verify also runs the full Station 3 recompute, so a deleted or edited
 * Station 3 file cannot fall back to the frozen ledger.
 */
import fs from 'node:fs';
import path from 'node:path';
import { REQUIRED_PACKET_FILES } from '../packages/reliability-bench/src/swarm/packet';
import { checkStation3 } from '../packages/reliability-bench/src/swarm/station3Verify';
import {
  verifySwarm,
  type VerifyClaim,
  type VerifyCurve,
  type VerifyInput,
  type VerifyPacket,
} from '../packages/reliability-bench/src/swarm/verify';

function readJson(filePath: string): unknown {
  return JSON.parse(fs.readFileSync(filePath, 'utf8')) as unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function failLoad(message: string): never {
  throw new Error(message);
}

function requireFile(filePath: string, rel: string): void {
  if (!fs.existsSync(filePath)) {
    failLoad(`missing required input: ${rel}`);
  }
}

function readClaimMap(filePath: string, rel: string): Record<string, unknown> {
  requireFile(filePath, rel);
  const parsed = readJson(filePath);
  if (!isRecord(parsed) || !isRecord(parsed.claims)) {
    failLoad(`${path.basename(rel)} is missing a claims object`);
  }
  return parsed.claims;
}

/**
 * claims.json is the frozen M002 pre-registration. Once Station 3 writes
 * claims-recomputed.json, verify judges the recomputed statuses, and the two
 * ledgers must hold the same claim ids and statements.
 */
function loadClaimMap(repoRoot: string): Record<string, unknown> {
  const frozen = readClaimMap(
    path.join(repoRoot, 'reports', 'swarm-study', 'claims.json'),
    'reports/swarm-study/claims.json',
  );
  const recomputedPath = path.join(repoRoot, 'reports', 'swarm-study', 'claims-recomputed.json');
  if (!fs.existsSync(recomputedPath)) {
    return frozen;
  }
  const recomputed = readClaimMap(recomputedPath, 'reports/swarm-study/claims-recomputed.json');
  const frozenIds = Object.keys(frozen).sort();
  const recomputedIds = Object.keys(recomputed).sort();
  if (JSON.stringify(frozenIds) !== JSON.stringify(recomputedIds)) {
    failLoad('claims-recomputed.json does not hold the frozen claim ids');
  }
  for (const id of frozenIds) {
    const before = frozen[id];
    const after = recomputed[id];
    if (!isRecord(before) || !isRecord(after) || before.statement !== after.statement) {
      failLoad(`claim ${id} statement changed after the M002 freeze`);
    }
  }
  return recomputed;
}

function loadClaims(repoRoot: string): VerifyClaim[] {
  return Object.entries(loadClaimMap(repoRoot)).map(([id, row]) => {
    if (!isRecord(row)) {
      failLoad(`claim ${id} is not an object`);
    }
    return {
      id,
      status: typeof row.status === 'string' ? row.status : 'unmeasured',
      statement: typeof row.statement === 'string' ? row.statement : undefined,
      runIds: Array.isArray(row.runIds)
        ? row.runIds.filter((item): item is string => typeof item === 'string')
        : undefined,
      metricSource: typeof row.metricSource === 'string' ? row.metricSource : undefined,
      generator: typeof row.generator === 'string' ? row.generator : undefined,
      sameMachine: row.sameMachine === true,
    };
  });
}

function optionalNumber(value: unknown): number | undefined {
  return typeof value === 'number' ? value : undefined;
}

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined;
}

function readRecordIfPresent(filePath: string): Record<string, unknown> | undefined {
  if (!fs.existsSync(filePath)) {
    return undefined;
  }
  const parsed = readJson(filePath);
  if (!isRecord(parsed)) {
    failLoad(`${path.basename(filePath)} is not an object`);
  }
  return parsed;
}

function packetFromRecord(parsed: Record<string, unknown>, runId: string): VerifyPacket {
  const required = ['runId', 'machineId', 'kind', 'label', 'verdict'] as const;
  for (const field of required) {
    if (typeof parsed[field] !== 'string' || parsed[field] === '') {
      failLoad(`packet ${runId} missing ${field}`);
    }
  }
  return {
    runId: String(parsed.runId),
    machineId: String(parsed.machineId),
    kind: String(parsed.kind),
    label: String(parsed.label),
    verdict: String(parsed.verdict),
    discoverySeed: optionalNumber(parsed.discoverySeed),
    confirmationSeed: optionalNumber(parsed.confirmationSeed),
    source: optionalString(parsed.source),
    machineIdentity: parsed.machineIdentity,
    sameMachineClaimed: parsed.sameMachineClaimed === true,
  };
}

function firstString(
  records: Array<Record<string, unknown> | undefined>,
  keys: string[],
): string | undefined {
  for (const record of records) {
    if (!record) {
      continue;
    }
    for (const key of keys) {
      const value = optionalString(record[key]);
      if (value !== undefined) {
        return value;
      }
    }
  }
  return undefined;
}

function firstNumber(
  records: Array<Record<string, unknown> | undefined>,
  keys: string[],
): number | undefined {
  for (const record of records) {
    if (!record) {
      continue;
    }
    for (const key of keys) {
      const value = optionalNumber(record[key]);
      if (value !== undefined) {
        return value;
      }
    }
  }
  return undefined;
}

function loadSchemaPacket(runDir: string, runId: string): VerifyPacket {
  for (const name of REQUIRED_PACKET_FILES) {
    if (!fs.existsSync(path.join(runDir, name))) {
      failLoad(`missing required packet file ${name} for ${runId}`);
    }
  }
  const manifest = readRecordIfPresent(path.join(runDir, 'manifest.json'));
  const verdict = readRecordIfPresent(path.join(runDir, 'verdict.json'));
  const provenance = readRecordIfPresent(path.join(runDir, 'provenance.json'));
  const environment = readRecordIfPresent(path.join(runDir, 'environment.json'));
  const schedule = readRecordIfPresent(path.join(runDir, 'schedule.json'));
  const metrics = readRecordIfPresent(path.join(runDir, 'metrics.json'));
  const machineId = firstString([provenance, environment, manifest], ['machineId']);
  const kind = firstString([manifest, verdict], ['kind']);
  const label = firstString([manifest, verdict], ['label']);
  const verdictValue = firstString([verdict, manifest], ['verdict', 'status']);
  if (!machineId || !kind || !label || !verdictValue) {
    failLoad(`packet ${runId} is missing machineId, kind, label, or verdict`);
  }
  return {
    runId: firstString([manifest], ['runId']) ?? runId,
    machineId,
    kind,
    label,
    verdict: verdictValue,
    discoverySeed: firstNumber([schedule, manifest], ['discoverySeed']),
    confirmationSeed: firstNumber([schedule, manifest], ['confirmationSeed']),
    source: firstString([manifest, metrics, provenance], ['source']),
  };
}

function loadPacket(runDir: string, runId: string): VerifyPacket {
  const schemaComplete = REQUIRED_PACKET_FILES.every((name) =>
    fs.existsSync(path.join(runDir, name)),
  );
  if (schemaComplete) {
    return loadSchemaPacket(runDir, runId);
  }
  const packetPath = path.join(runDir, 'packet.json');
  if (!fs.existsSync(packetPath)) {
    failLoad(`missing required packet files for ${runId}`);
  }
  const parsed = readJson(packetPath);
  if (!isRecord(parsed)) {
    failLoad(`packet.json for ${runId} is not an object`);
  }
  return packetFromRecord(parsed, runId);
}

/**
 * runs/ must stay empty for the T000 pre-measurement gate, so Station 3
 * writes its derived run packets under station3/runs/. Both are loaded.
 */
const RUN_ROOTS = [
  ['reproductions', 'swarm-study', 'runs'],
  ['reproductions', 'swarm-study', 'station3', 'runs'],
] as const;

function loadPackets(repoRoot: string): VerifyPacket[] {
  const packets: VerifyPacket[] = [];
  for (const parts of RUN_ROOTS) {
    const runsRoot = path.join(repoRoot, ...parts);
    if (!fs.existsSync(runsRoot)) {
      continue;
    }
    for (const entry of fs.readdirSync(runsRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) {
        continue;
      }
      if (packets.some((packet) => packet.runId === entry.name)) {
        failLoad(`run ${entry.name} appears in more than one run directory`);
      }
      packets.push(loadPacket(path.join(runsRoot, entry.name), entry.name));
    }
  }
  return packets;
}

function loadLedger(repoRoot: string): string[] {
  const ledgerPath = path.join(repoRoot, 'reports', 'swarm-study', 'ledger.json');
  requireFile(ledgerPath, 'reports/swarm-study/ledger.json');
  const parsed = readJson(ledgerPath);
  if (!isRecord(parsed) || !Array.isArray(parsed.runIds)) {
    failLoad('ledger.json is missing runIds');
  }
  return parsed.runIds.filter((item): item is string => typeof item === 'string');
}

function loadCurves(repoRoot: string): VerifyCurve[] {
  const curvesPath = path.join(repoRoot, 'reports', 'swarm-study', 'curves.json');
  requireFile(curvesPath, 'reports/swarm-study/curves.json');
  const parsed = readJson(curvesPath);
  if (!isRecord(parsed) || !Array.isArray(parsed.curves)) {
    failLoad('curves.json is missing curves');
  }
  return parsed.curves.map((curve, index) => {
    if (!isRecord(curve) || !Array.isArray(curve.machineIds)) {
      failLoad(`curves[${index}] is missing machineIds`);
    }
    return {
      id: optionalString(curve.id),
      machineIds: curve.machineIds.filter((item): item is string => typeof item === 'string'),
      machineIdentities: Array.isArray(curve.machineIdentities) ? curve.machineIdentities : [],
      sameMachineClaimed: curve.sameMachineClaimed === true,
    };
  });
}

const STATION3_ARTIFACTS = [
  ['reports', 'swarm-study', 'station3-verify.json'],
  ['reports', 'swarm-study', 'claims-recomputed.json'],
  ['reproductions', 'swarm-study', 'station3'],
] as const;

export function station3Present(repoRoot: string): boolean {
  return STATION3_ARTIFACTS.some((parts) => fs.existsSync(path.join(repoRoot, ...parts)));
}

function loadTexts(repoRoot: string): string[] {
  const docsRoot = path.join(repoRoot, 'docs', 'engineering', 'swarm-study');
  requireFile(docsRoot, 'docs/engineering/swarm-study');
  const texts = fs
    .readdirSync(docsRoot)
    .filter((name) => name.endsWith('.md'))
    .map((name) => fs.readFileSync(path.join(docsRoot, name), 'utf8'));
  if (texts.length === 0) {
    failLoad('missing required study texts in docs/engineering/swarm-study');
  }
  return texts;
}

export function loadDefaultInput(repoRoot: string): VerifyInput {
  return {
    claims: loadClaims(repoRoot),
    packets: loadPackets(repoRoot),
    ledgerRunIds: loadLedger(repoRoot),
    curves: loadCurves(repoRoot),
    texts: loadTexts(repoRoot),
  };
}

export function main(argv: string[], repoRoot = process.cwd()): number {
  try {
    const inputFlag = argv.indexOf('--input');
    const input =
      inputFlag >= 0 && argv[inputFlag + 1]
        ? (readJson(path.resolve(repoRoot, argv[inputFlag + 1]!)) as VerifyInput)
        : loadDefaultInput(repoRoot);
    const result = verifySwarm(input);
    if (!result.ok) {
      for (const reason of result.reasons) {
        process.stderr.write(`${reason}\n`);
      }
      return 1;
    }
    if (inputFlag < 0 && station3Present(repoRoot)) {
      checkStation3(repoRoot, loadDefaultInput);
      process.stdout.write('station 3 recompute passed\n');
    }
    process.stdout.write('swarm verify passed\n');
    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : 'swarm verify failed closed';
    process.stderr.write(`${message}\n`);
    return 1;
  }
}

if (require.main === module) {
  process.exitCode = main(process.argv.slice(2));
}
