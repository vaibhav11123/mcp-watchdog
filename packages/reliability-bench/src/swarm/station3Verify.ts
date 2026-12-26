/**
 * Station 3 verify. Importable without the vscode module.
 * Derives one run packet per measured run, recomputes every claim from the
 * source packets and the M023 adversarial review, keeps failed and
 * inconclusive runs in the ledger, and reruns one claimed failure on this
 * machine with a fresh seed and a recorded machine identity.
 *
 * `machineId` is a constant label, not an identity. Runs whose source
 * packets record no machine identity are `unproven`, never the same machine.
 */

import fs from 'node:fs';
import path from 'node:path';
import { resolveGeminiBinary } from '../adapters/geminiCli';
import { executeRuntimeSchedule, type M014Schedule } from './discoverM014';
import { spawnSyncBounded } from './exec';
import {
  compareIdentities,
  identityOf,
  impliedBootMs,
  isMachineIdentity,
  readMachineIdentity,
  UNPROVEN,
  type MachineIdentityRecord,
  type RecordedIdentity,
} from './machineIdentity';
import { verifySwarm, type VerifyInput, type VerifyResult } from './verify';

export const STATION3_MACHINE_ID = 'cursor-cloud-agent-vm';
export const STATION3_GENERATOR = 'swarm-station3';
export const STATION3_FIRST_RERUN_SEED = 30014;
export const STATION3_RERUN_SEED = 30015;
export const STATION3_PRIOR_SEEDS: readonly number[] = [
  14014,
  14015,
  14016,
  15015,
  STATION3_FIRST_RERUN_SEED,
];
/** Implied boot from the rerun reader's startId must match btime at capture. */
export const STATION3_BOOT_TOLERANCE_MS = 2000;

const PACKET_REL = 'reports/swarm-study/station3-verify.json';
const RERUN_REL = 'reproductions/swarm-study/station3/rerun-gemini-cli.json';
export const SAME_MACHINE_RERUN_REL =
  'reproductions/swarm-study/station3/rerun-gemini-cli-same-machine.json';
export const REVIEW_REL = 'reports/swarm-study/factory/adversarial-review.md';
const RUNS_REL = 'reproductions/swarm-study/station3/runs';
const FROZEN_CLAIMS_REL = 'reports/swarm-study/claims.json';
export const RECOMPUTED_CLAIMS_REL = 'reports/swarm-study/claims-recomputed.json';
const LEDGER_REL = 'reports/swarm-study/ledger.json';
const CURVES_REL = 'reports/swarm-study/curves.json';
const WITNESS_REL = 'reproductions/swarm-study/witnesses/minimized-schedule.json';
const HOSTS = ['claude', 'codex', 'gemini-cli'] as const;
const ALL_HOSTS = [...HOSTS, 'acyclic'] as const;

export const FROZEN_CLAIMS: Readonly<Record<string, string>> = {
  'SWARM-001': 'concurrency can amplify MCP startup cost.',
  'SWARM-002':
    'the 18 December 14-then-64 split does not by itself identify concurrency as the cause.',
  'SWARM-003':
    'under a private-state contract, a sharing policy can change a worker-specific result.',
  'SWARM-004': 'a native host can retain MCP processes after the child task ends.',
  'SWARM-005':
    'an alternative execution policy can remove a verified contract violation without hiding the cost.',
  'SWARM-006': 'an injected failure in one worker can spread to independent siblings.',
  'SWARM-007':
    'cancellation or partial recovery can abandon owned resources or change the tool catalog.',
  'SWARM-008': "a retry can violate the workload's declared idempotency.",
  'SWARM-009': 'discovery can find a contract violation that minimizes, confirms, and replays.',
  'SWARM-010':
    'delegation can become counterproductive past a measured concurrency on one machine.',
  'SWARM-011': 'workspace or agent isolation can fail to isolate external tool state.',
  'SWARM-012': 'targeted recovery can cost less, or more, than restarting the whole workflow.',
  'SWARM-013':
    'native delegation and Acyclic orchestration can differ on the same model, work, and MCP server.',
};

export type RunVerdict = 'PASS' | 'FAIL' | 'INCONCLUSIVE';
export type ClaimStatus = 'supported' | 'not_supported' | 'inconclusive' | 'unmeasured';

export interface Station3Run {
  runId: string;
  workOrder: string;
  host: string;
  kind: string;
  label: string;
  machineId: string;
  source: string;
  sourcePath: string;
  verdict: RunVerdict;
  reason: string;
  machineIdentity: RecordedIdentity;
  sameMachineClaimed: boolean;
  discoverySeed?: number;
  confirmationSeed?: number;
  seed?: number;
}

export interface ReviewFinding {
  finding: string;
  verdict: string;
}

export interface StatusChange {
  from: ClaimStatus;
  to: ClaimStatus;
  justification: string;
}

export interface Station3Claim {
  status: ClaimStatus;
  previousStatus: ClaimStatus;
  statusChange: StatusChange | null;
  statement: string;
  runIds: string[];
  metricSource: 'generated';
  generator: string;
  reason: string;
  sameMachine: boolean;
  reviewFindings: ReviewFinding[];
  evidence: Record<string, unknown>;
}

/** Statuses pushed at ebdfd8e, before the M023 review. */
export const STATION3_PREVIOUS_STATUS: Readonly<Record<string, ClaimStatus>> = {
  'SWARM-001': 'supported',
  'SWARM-002': 'supported',
  'SWARM-003': 'supported',
  'SWARM-004': 'unmeasured',
  'SWARM-005': 'inconclusive',
  'SWARM-006': 'not_supported',
  'SWARM-007': 'inconclusive',
  'SWARM-008': 'unmeasured',
  'SWARM-009': 'supported',
  'SWARM-010': 'supported',
  'SWARM-011': 'supported',
  'SWARM-012': 'supported',
  'SWARM-013': 'inconclusive',
};

export const REVIEW_FINDINGS = {
  invaClaude: 'InvA Claude counterproductive at concurrency 8',
  invaCodex: 'InvA Codex counterproductive at concurrency 8',
  invaGemini: 'InvA Gemini CLI explicit negative through 16',
  leak: 'InvB/M014 Gemini CLI private filesystem leak',
  denial: 'InvB/M014 Claude and Codex private filesystem denial',
  surfaces: 'InvB other surfaces isolated or sharing as configured',
  m014: 'M014 discover, minimize, confirm, replay',
  m015: 'M015 `--confine-roots` removes the Gemini CLI leak',
  throughput: 'M022 `throughputChange.improved: true`',
  resource: 'M022 `resourceChange.increased: false`',
  blast: 'InvC blast radius 0 versus control 0',
  reclamation: 'InvC reclamation 250 ms, 0 surviving owned processes',
  codexCancel: 'InvC Codex cancel `observed`',
  claudeCancel: 'InvC Claude cancel `unsupported`',
  recovery: 'InvC targeted recovery cheaper than restart',
  split: 'M010 split labelled not a cause',
  pilot: 'M017 scripted-model pilot',
  acyclic: 'Acyclic cannot-run, every work order',
  rerun: 'Station 3 Gemini CLI rerun on seed 30014',
  swarm010: 'Station 3 SWARM-010 `supported`',
  swarm006: 'Station 3 SWARM-006 `not_supported`',
  swarm002and012: 'Station 3 SWARM-002 and SWARM-012 `supported`',
} as const;

type FindingKey = keyof typeof REVIEW_FINDINGS;
export type ReviewVerdicts = Record<FindingKey, string>;
type VerdictClass = 'held' | 'weakened' | 'rejected';

type Json = Record<string, unknown>;

function isRecord(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function rec(value: unknown): Json {
  return isRecord(value) ? value : {};
}

function arr(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined;
}

function num(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function readSource(repoRoot: string, rel: string): Json {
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

function writeJson(abs: string, value: unknown): void {
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, `${JSON.stringify(value, null, 2)}\n`);
}

function machineOf(packet: Json, rel: string): string {
  const machineId = str(packet.machineId);
  if (machineId === undefined) {
    throw new Error(`${rel} has no machineId`);
  }
  return machineId;
}

function run(
  fields: Omit<Station3Run, 'reason' | 'machineIdentity' | 'sameMachineClaimed'> & {
    reason?: string;
    machineIdentity?: RecordedIdentity;
    sameMachineClaimed?: boolean;
  },
): Station3Run {
  return {
    ...fields,
    reason: fields.reason ?? '',
    machineIdentity: fields.machineIdentity ?? UNPROVEN,
    sameMachineClaimed: fields.sameMachineClaimed ?? false,
  };
}

/** Every summary row of the M023 review, `| Finding | Verdict |`, in order. */
export function parseReviewRows(markdown: string): ReviewFinding[] {
  const start = markdown.indexOf('\n## Summary');
  if (start < 0) {
    throw new Error('adversarial review has no Summary section');
  }
  const next = markdown.indexOf('\n## ', start + 1);
  const section = markdown.slice(start, next < 0 ? undefined : next);
  const rows: ReviewFinding[] = [];
  for (const line of section.split('\n')) {
    const match = /^\|\s*(.+?)\s*\|\s*(.+?)\s*\|\s*$/.exec(line);
    if (match && match[1] !== 'Finding' && !/^-+$/.test(match[1]!)) {
      rows.push({ finding: match[1]!, verdict: match[2]! });
    }
  }
  return rows;
}

export function parseReviewVerdicts(markdown: string): ReviewVerdicts {
  const rows = new Map(parseReviewRows(markdown).map((row) => [row.finding, row.verdict]));
  const verdicts = {} as ReviewVerdicts;
  for (const [key, finding] of Object.entries(REVIEW_FINDINGS) as Array<[FindingKey, string]>) {
    const verdict = rows.get(finding);
    if (verdict === undefined) {
      throw new Error(`adversarial review has no verdict for "${finding}"`);
    }
    verdictClass(verdict);
    verdicts[key] = verdict;
  }
  return verdicts;
}

function verdictClass(verdict: string): VerdictClass {
  for (const label of ['rejected', 'weakened', 'held'] as const) {
    if (verdict.startsWith(label)) {
      return label;
    }
  }
  throw new Error(`review verdict "${verdict}" is not held, weakened, or rejected`);
}

export function readReviewVerdicts(repoRoot: string): ReviewVerdicts {
  const abs = path.join(repoRoot, REVIEW_REL);
  if (!fs.existsSync(abs)) {
    throw new Error(`missing ${REVIEW_REL}`);
  }
  return parseReviewVerdicts(fs.readFileSync(abs, 'utf8'));
}

function qualificationRuns(repoRoot: string): Station3Run[] {
  return ALL_HOSTS.map((host) => {
    const rel = `reproductions/swarm-study/qualification/${host}.json`;
    const packet = readSource(repoRoot, rel);
    const scenario = str(packet.scenarioVerdict);
    const verdict: RunVerdict =
      scenario === 'PASS' ? 'PASS' : scenario === 'FAIL' ? 'FAIL' : 'INCONCLUSIVE';
    const observation = rec(packet.observation);
    return run({
      runId: `m016-${host}`,
      workOrder: 'M016',
      host,
      kind: str(packet.kind) ?? 'runtime',
      label: str(packet.label) ?? host,
      machineId: machineOf(packet, rel),
      source: 'native-runtime',
      sourcePath: rel,
      verdict,
      reason:
        verdict === 'INCONCLUSIVE'
          ? `no qualification scenario verdict; spawn ${str(observation.spawn) ?? 'unknown'}`
          : `qualification scenario ${scenario}`,
    });
  });
}

function calibrationRuns(repoRoot: string): Station3Run[] {
  const entries: Array<{ file: string; judge: (metrics: Json) => [RunVerdict, string] }> = [
    {
      file: 'amplification',
      judge: (m) =>
        num(m.successfulStartupAmplification) !== undefined
          ? ['PASS', `startup amplification ${num(m.successfulStartupAmplification)}`]
          : ['INCONCLUSIVE', 'no startup amplification number'],
    },
    {
      file: 'isolation',
      judge: (m) =>
        m.privateVerdict === 'PASS' && m.sharedVerdict === 'PASS' && m.leakVerdict === 'FAIL'
          ? ['PASS', 'private held, sharing recorded, seeded leak detected']
          : ['FAIL', 'isolation fixture did not separate private, shared, and seeded leak'],
    },
    {
      file: 'fault-injection',
      judge: (m) =>
        m.containmentVerdict === 'PASS'
          ? [
              'PASS',
              `blast radius ${num(m.blastRadius)} versus control ${num(m.controlBlastRadius)}`,
            ]
          : ['FAIL', 'fault fixture containment failed'],
    },
  ];
  return entries.map(({ file, judge }) => {
    const rel = `reproductions/swarm-study/calibration/${file}.json`;
    const packet = readSource(repoRoot, rel);
    const [verdict, reason] = judge(rec(packet.metrics));
    return run({
      runId: str(packet.runId) ?? `calibration-${file}`,
      workOrder: str(packet.workOrder) ?? 'calibration',
      host: 'fixture',
      kind: 'calibration',
      label: 'calibration',
      machineId: machineOf(packet, rel),
      source: 'scripted-fixture',
      sourcePath: rel,
      verdict,
      reason,
    });
  });
}

function invARuns(repoRoot: string): Station3Run[] {
  return ['fixture', ...ALL_HOSTS].map((host) => {
    const rel = `reproductions/swarm-study/investigation-a/${host}.json`;
    const packet = readSource(repoRoot, rel);
    const steps = arr(rec(packet.samples).steps).map(rec);
    let verdict: RunVerdict;
    let reason: string;
    if (packet.canRunDelegation !== true) {
      verdict = 'INCONCLUSIVE';
      reason = str(packet.cannotRunReason) ?? 'delegation could not run';
    } else if (steps.length > 0 && steps.every((step) => step.clean === true)) {
      verdict = 'PASS';
      reason = `${steps.length} clean rungs`;
    } else {
      verdict = 'FAIL';
      reason = 'a delegation rung was not clean';
    }
    return run({
      runId: str(packet.runId) ?? `inva-${host}`,
      workOrder: 'InvA',
      host,
      kind: str(packet.kind) ?? 'runtime',
      label: str(packet.label) ?? host,
      machineId: machineOf(packet, rel),
      source: host === 'fixture' ? 'scripted-fixture' : 'native-runtime',
      sourcePath: rel,
      verdict,
      reason,
    });
  });
}

function invBRuns(repoRoot: string): Station3Run[] {
  return ALL_HOSTS.map((host) => {
    const rel = `reproductions/swarm-study/investigation-b/${host}.json`;
    const packet = readSource(repoRoot, rel);
    const surfaces = rec(rec(packet.metrics).surfaces);
    const failed = Object.entries(surfaces)
      .filter(([, row]) => rec(row).privateVerdict === 'FAIL' || rec(row).sharedVerdict === 'FAIL')
      .map(([name]) => name);
    let verdict: RunVerdict;
    let reason: string;
    if (packet.canRun !== true) {
      verdict = 'INCONCLUSIVE';
      reason = str(packet.cannotRunReason) ?? 'isolation workload could not run';
    } else if (failed.length > 0) {
      verdict = 'FAIL';
      reason = `private-state contract violated on ${failed.join(', ')}`;
    } else {
      verdict = 'PASS';
      reason = `${Object.keys(surfaces).length} surfaces held`;
    }
    return run({
      runId: str(packet.runId) ?? `invb-${host}`,
      workOrder: 'InvB',
      host,
      kind: str(packet.kind) ?? 'runtime',
      label: str(packet.label) ?? host,
      machineId: machineOf(packet, rel),
      source: 'native-runtime',
      sourcePath: rel,
      verdict,
      reason,
    });
  });
}

function invCRuns(repoRoot: string): Station3Run[] {
  return ALL_HOSTS.map((host) => {
    const rel = `reproductions/swarm-study/investigation-c/${host}.json`;
    const packet = readSource(repoRoot, rel);
    let verdict: RunVerdict;
    let reason: string;
    const surviving = num(rec(packet.reclamation).survivingOwnedProcessCount);
    const recovery = rec(packet.recoveryComparison);
    if (packet.canRun !== true) {
      verdict = 'INCONCLUSIVE';
      reason = str(packet.cannotRunReason) ?? 'fault workload could not run';
    } else if (
      packet.containmentVerdict !== 'PASS' ||
      recovery.verdict !== 'PASS' ||
      surviving === undefined ||
      surviving > 0
    ) {
      verdict = 'FAIL';
      reason = `containment ${String(packet.containmentVerdict)}, recovery ${String(recovery.verdict)}, surviving owned ${String(surviving)}`;
    } else {
      verdict = 'PASS';
      reason = `blast radius ${num(packet.blastRadius)} versus control ${num(packet.controlBlastRadius)}; surviving owned 0`;
    }
    return run({
      runId: `invc-${host}`,
      workOrder: 'InvC',
      host,
      kind: str(packet.kind) ?? 'runtime',
      label: str(packet.label) ?? host,
      machineId: machineOf(packet, rel),
      source: 'native-runtime',
      sourcePath: rel,
      verdict,
      reason,
    });
  });
}

function executionSite(row: Json): string {
  const scheduleId = str(row.scheduleId);
  if (scheduleId !== undefined) {
    return scheduleId;
  }
  const seed = num(row.seed);
  return seed === undefined ? 'a schedule with no recorded id or seed' : `seed ${seed}`;
}

function executionVerdict(executions: Json[]): [RunVerdict, string] {
  const violated = executions.filter((row) => row.violated === true && row.executed === true);
  if (violated.length > 0) {
    const first = violated[0]!;
    return ['FAIL', `${str(first.fingerprint) ?? 'violation'} on ${executionSite(first)}`];
  }
  if (executions.length > 0 && executions.every((row) => row.executed === true)) {
    return ['PASS', `${executions.length} schedules executed without a violation`];
  }
  return ['INCONCLUSIVE', 'a schedule did not execute'];
}

function m014Runs(repoRoot: string): Station3Run[] {
  const runs: Station3Run[] = [];
  const calibrationRel = 'reproductions/swarm-study/discovery/calibration.json';
  const calibration = readSource(repoRoot, calibrationRel);
  const [calVerdict, calReason] = executionVerdict(arr(calibration.executions).map(rec));
  runs.push(
    run({
      runId: 'm014-calibration',
      workOrder: 'M014',
      host: 'fixture',
      kind: 'calibration',
      label: 'calibration',
      machineId: machineOf(calibration, calibrationRel),
      source: 'scripted-fixture',
      sourcePath: calibrationRel,
      verdict: calVerdict,
      reason: calReason,
      discoverySeed: num(calibration.discoverySeed),
    }),
  );
  for (const host of ALL_HOSTS) {
    const rel = `reproductions/swarm-study/discovery/${host}.json`;
    const packet = readSource(repoRoot, rel);
    const [verdict, reason] =
      packet.canRun === true
        ? executionVerdict(arr(packet.executions).map(rec))
        : (['INCONCLUSIVE', str(packet.cannotRunReason) ?? 'discovery could not run'] as const);
    runs.push(
      run({
        runId: `m014-${host}`,
        workOrder: 'M014',
        host,
        kind: 'runtime',
        label: str(packet.label) ?? host,
        machineId: machineOf(packet, rel),
        source: 'native-runtime',
        sourcePath: rel,
        verdict,
        reason,
        discoverySeed: num(packet.discoverySeed),
      }),
    );
  }
  const witness = readSource(repoRoot, WITNESS_REL);
  const confirmation = rec(witness.confirmation);
  const confirmationExecution = rec(confirmation.execution);
  if (witness.found === true) {
    const [verdict, reason] = executionVerdict([confirmationExecution]);
    runs.push(
      run({
        runId: 'm014-confirmation',
        workOrder: 'M014',
        host: str(witness.host) ?? 'unknown',
        kind: str(witness.kind) ?? 'runtime',
        label: str(witness.label) ?? 'runtime',
        machineId: machineOf(witness, WITNESS_REL),
        source: str(witness.source) ?? 'native-runtime',
        sourcePath: WITNESS_REL,
        verdict,
        reason,
        discoverySeed: num(witness.discoverySeed),
        confirmationSeed: num(witness.confirmationSeed),
        seed: num(confirmation.seed),
      }),
    );
    const replayRel = 'reports/swarm-study/replay.json';
    const replay = readSource(repoRoot, replayRel);
    const [replayVerdict, replayReason] = executionVerdict([rec(replay.execution)]);
    runs.push(
      run({
        runId: 'm014-replay',
        workOrder: 'M014',
        host: str(witness.host) ?? 'unknown',
        kind: str(witness.kind) ?? 'runtime',
        label: str(witness.label) ?? 'runtime',
        machineId: machineOf(replay, replayRel),
        source: str(witness.source) ?? 'native-runtime',
        sourcePath: replayRel,
        verdict: replayVerdict,
        reason: `${String(replay.status)}: ${replayReason}`,
        discoverySeed: num(replay.discoverySeed),
        confirmationSeed: num(replay.confirmationSeed),
        seed: num(replay.replaySeed),
      }),
    );
  }
  return runs;
}

function m015Runs(repoRoot: string): Station3Run[] {
  const runs: Station3Run[] = [];
  for (const arm of ['control', 'intervention'] as const) {
    const rel = `reproductions/swarm-study/intervention/${arm}.json`;
    const packet = readSource(repoRoot, rel);
    const [verdict, reason] = executionVerdict([rec(packet.execution)]);
    runs.push(
      run({
        runId: `m015-${arm}`,
        workOrder: 'M015',
        host: str(packet.host) ?? 'unknown',
        kind: str(packet.kind) ?? 'runtime',
        label: `${String(packet.host)} ${arm}`,
        machineId: machineOf(packet, rel),
        source: str(packet.source) ?? 'native-runtime',
        sourcePath: rel,
        verdict,
        reason: `confineRoots ${String(packet.confineRoots)}: ${reason}`,
        seed: num(rec(packet.execution).seed),
      }),
    );
  }
  const acyclicRel = 'reproductions/swarm-study/intervention/acyclic.json';
  const acyclic = readSource(repoRoot, acyclicRel);
  const intervention = readSource(repoRoot, 'reports/swarm-study/intervention.json');
  runs.push(
    run({
      runId: 'm015-acyclic',
      workOrder: 'M015',
      host: 'acyclic',
      kind: 'runtime',
      label: 'Acyclic',
      machineId: machineOf(intervention, 'reports/swarm-study/intervention.json'),
      source: 'native-runtime',
      sourcePath: acyclicRel,
      verdict: 'INCONCLUSIVE',
      reason: str(acyclic.cannotRunReason) ?? 'Acyclic comparison could not run',
    }),
  );
  return runs;
}

function m010Runs(repoRoot: string): Station3Run[] {
  const rel = 'reports/swarm-study/field-study-split.json';
  const packet = readSource(repoRoot, rel);
  return arr(packet.conditions)
    .map(rec)
    .map((condition) => {
      const rows = arr(condition.rows).map(rec);
      const answered = rows.filter((row) => row.answered === true).length;
      const verdict: RunVerdict = rows.length > 0 && answered === rows.length ? 'PASS' : 'FAIL';
      return run({
        runId: `m010-${String(condition.id)}`,
        workOrder: 'M010',
        host: 'installed-npm-servers',
        kind: 'runtime',
        label: 'not a cause',
        machineId: machineOf(packet, rel),
        source: 'installed-binary',
        sourcePath: rel,
        verdict,
        reason: `${answered} of ${rows.length} answered at timeout ${String(condition.timeoutMs)} ms, concurrency ${String(condition.concurrency)}`,
      });
    });
}

function m017Runs(repoRoot: string): Station3Run[] {
  const rel = 'reports/swarm-study/pilot.json';
  const packet = readSource(repoRoot, rel);
  const byMode = rec(rec(packet.counts).byMode);
  return arr(packet.modes)
    .map(rec)
    .map((mode) => {
      const id = String(mode.id);
      const counts = rec(byMode[id]);
      const failed = num(counts.failed) ?? 0;
      const blocked = (num(counts.cannotRun) ?? 0) + (num(counts.inconclusive) ?? 0);
      const verdict: RunVerdict = failed > 0 ? 'FAIL' : blocked > 0 ? 'INCONCLUSIVE' : 'PASS';
      return run({
        runId: `m017-${id}`,
        workOrder: 'M017',
        host: str(mode.host) ?? 'unknown',
        kind: 'runtime',
        label: 'scripted-model pilot',
        machineId: machineOf(packet, rel),
        source: 'capture-server',
        sourcePath: rel,
        verdict,
        reason: `${String(counts.completed)} completed, ${failed} failed, ${String(counts.cannotRun)} cannot run of ${String(counts.requests)}`,
      });
    });
}

function liveVerdict(row: Json): [RunVerdict, string] {
  const status = str(row.status);
  const http = num(row.httpStatus);
  if (status === 'no_secret' || status === 'not_run') {
    return ['INCONCLUSIVE', `${status}: ${str(row.outcome) ?? 'no outcome recorded'}`];
  }
  if (http === 429) {
    return ['INCONCLUSIVE', 'stopped on HTTP 429'];
  }
  if (http === 200 && row.toolCallReturned === true) {
    return ['PASS', 'HTTP 200 with a tool call'];
  }
  const httpText = http === undefined ? 'no HTTP status recorded' : `HTTP ${http}`;
  return [
    'FAIL',
    `${httpText}, tool call ${row.toolCallReturned === true ? 'returned' : 'not returned'}`,
  ];
}

function routeHost(name: string, model: unknown): string {
  const id = str(model);
  return id === undefined ? name : `${name}:${id}`;
}

function m024Runs(repoRoot: string): Station3Run[] {
  const rel = 'reports/swarm-study/factory/live-routes.json';
  const packet = readSource(repoRoot, rel);
  const machineId = machineOf(packet, rel);
  const base = {
    workOrder: 'M024',
    kind: 'runtime',
    label: 'live-route probe',
    machineId,
    source: 'live-route',
    sourcePath: rel,
  };
  const runs: Station3Run[] = [];
  for (const [name, runId] of [
    ['groq', 'm024-groq'],
    ['geminiApi', 'm024-gemini-api'],
    ['ollama', 'm024-ollama'],
  ] as const) {
    const row = rec(packet[name]);
    const [verdict, reason] = liveVerdict(row);
    runs.push(run({ ...base, runId, host: routeHost(name, row.model), verdict, reason }));
  }
  const openrouter = rec(packet.openrouter);
  const attempts = arr(openrouter.attempts).map(rec);
  if (attempts.length === 0) {
    const [verdict, reason] = liveVerdict(openrouter);
    runs.push(run({ ...base, runId: 'm024-openrouter', host: 'openrouter', verdict, reason }));
  }
  attempts.forEach((attempt, index) => {
    const [verdict, reason] = liveVerdict({ ...attempt, status: 'probed' });
    runs.push(
      run({
        ...base,
        runId: `m024-openrouter-attempt-${index + 1}`,
        host: routeHost('openrouter', attempt.model),
        verdict,
        reason,
      }),
    );
  });
  return runs;
}

function rerunRun(repoRoot: string, rel: string): Station3Run {
  const rerun = readSource(repoRoot, rel);
  const seed = num(rerun.seed);
  const identity = provenRerunIdentity(rerun);
  return run({
    runId: `station3-rerun-gemini-cli-${String(seed)}`,
    workOrder: 'Station3',
    host: 'gemini-cli',
    kind: 'runtime',
    label: 'Gemini CLI',
    machineId: machineOf(rerun, rel),
    source: 'native-runtime',
    sourcePath: rel,
    verdict: rerun.verdict as RunVerdict,
    reason: String(rerun.outcome),
    machineIdentity: identity,
    sameMachineClaimed: identity !== UNPROVEN,
    discoverySeed: num(rerun.discoverySeed),
    confirmationSeed: seed,
    seed,
  });
}

function rerunRunIds(runs: Station3Run[]): { first: string; sameMachine: string } {
  const pick = (rel: string): string => {
    const match = runs.find((row) => row.sourcePath === rel);
    if (!match) {
      throw new Error(`missing rerun run for ${rel}`);
    }
    return match.runId;
  };
  return { first: pick(RERUN_REL), sameMachine: pick(SAME_MACHINE_RERUN_REL) };
}

export interface HistoricalBoot {
  workOrder: string;
  paths: string[];
  identities: number;
  timeSource: string;
  impliedBootUtc: string;
  spreadSeconds: number;
  machineIdentity: typeof UNPROVEN;
}

function identityTimes(value: unknown, out: Array<{ startId: string; atMs: number }>): void {
  if (Array.isArray(value)) {
    value.forEach((item) => identityTimes(item, out));
    return;
  }
  if (!isRecord(value)) {
    return;
  }
  const startId = str(rec(value.identity).startId);
  if (startId !== undefined) {
    const suffix = /-(\d{13})$/.exec(String(value.workerId ?? ''));
    const firstTurn = arr(value.captureTurns)
      .map(rec)
      .find((turn) => str(turn.atIso));
    const atMs = suffix
      ? Number(suffix[1])
      : firstTurn
        ? Date.parse(String(firstTurn.atIso))
        : undefined;
    if (atMs !== undefined && Number.isFinite(atMs)) {
      out.push({ startId, atMs });
    }
  }
  Object.values(value).forEach((child) => identityTimes(child, out));
}

/**
 * Boot time implied by each recorded worker startId and its spawn wall time.
 * This places InvA, InvB, and InvC on one kernel boot. It is not a machine
 * identity: no machine-id or boot_id was recorded, so it stays unproven.
 */
export function deriveHistoricalBoots(repoRoot: string): HistoricalBoot[] {
  return [
    ['InvA', 'investigation-a', 'workerId spawn-time suffix'],
    ['InvB', 'investigation-b', 'first capture atIso'],
    ['InvC', 'investigation-c', 'first capture atIso'],
  ].map(([workOrder, dir, timeSource]) => {
    const paths = ALL_HOSTS.map((host) => `reproductions/swarm-study/${dir}/${host}.json`).filter(
      (rel) => fs.existsSync(path.join(repoRoot, rel)),
    );
    const times: Array<{ startId: string; atMs: number }> = [];
    for (const rel of paths) {
      identityTimes(readSource(repoRoot, rel), times);
    }
    if (times.length === 0) {
      throw new Error(`${workOrder} records no worker startId with a wall time`);
    }
    const boots = times.map((row) => impliedBootMs(row.startId, row.atMs)).sort((a, b) => a - b);
    const median = boots[Math.floor(boots.length / 2)]!;
    return {
      workOrder: workOrder!,
      paths,
      identities: boots.length,
      timeSource: timeSource!,
      impliedBootUtc: new Date(Math.round(median / 1000) * 1000).toISOString(),
      spreadSeconds: Math.round((boots[boots.length - 1]! - boots[0]!) / 100) / 10,
      machineIdentity: UNPROVEN,
    };
  });
}

export function deriveStation3Runs(repoRoot: string): Station3Run[] {
  const runs = [
    ...qualificationRuns(repoRoot),
    ...calibrationRuns(repoRoot),
    ...invARuns(repoRoot),
    ...invBRuns(repoRoot),
    ...invCRuns(repoRoot),
    ...m014Runs(repoRoot),
    ...m015Runs(repoRoot),
    ...m010Runs(repoRoot),
    ...m017Runs(repoRoot),
    ...m024Runs(repoRoot),
    rerunRun(repoRoot, RERUN_REL),
    rerunRun(repoRoot, SAME_MACHINE_RERUN_REL),
  ];
  const ids = new Set<string>();
  for (const row of runs) {
    if (ids.has(row.runId)) {
      throw new Error(`duplicate run id ${row.runId}`);
    }
    ids.add(row.runId);
    if (row.machineId !== STATION3_MACHINE_ID) {
      throw new Error(`run ${row.runId} is from machine ${row.machineId}`);
    }
  }
  return runs;
}

function ids(runs: Station3Run[], predicate: (row: Station3Run) => boolean): string[] {
  return runs.filter(predicate).map((row) => row.runId);
}

function ladder(repoRoot: string, host: string): Json[] {
  const packet = readSource(repoRoot, `reproductions/swarm-study/investigation-a/${host}.json`);
  return arr(rec(packet.samples).steps).map(rec);
}

function firstCounterproductive(steps: Json[]): number | null {
  for (let index = 1; index < steps.length; index += 1) {
    const before = num(steps[index - 1]!.usefulGoodput);
    const at = num(steps[index]!.usefulGoodput);
    if (before !== undefined && at !== undefined && at < before) {
      return num(steps[index]!.concurrency) ?? null;
    }
  }
  return null;
}

interface ClaimReview {
  findings: FindingKey[];
  justification?: string;
  sameMachine?: boolean;
}

export function deriveStation3Claims(
  repoRoot: string,
  runs: Station3Run[],
  review: ReviewVerdicts = readReviewVerdicts(repoRoot),
): Record<string, Station3Claim> {
  const byId = new Map(runs.map((row) => [row.runId, row]));
  const cls = (key: FindingKey): VerdictClass => verdictClass(review[key]);
  const claim = (
    id: string,
    status: ClaimStatus,
    runIds: string[],
    reason: string,
    evidence: Record<string, unknown>,
    reviewed: ClaimReview = { findings: [] },
  ): [string, Station3Claim] => {
    const previousStatus = STATION3_PREVIOUS_STATUS[id]!;
    if (status !== previousStatus && !reviewed.justification) {
      throw new Error(
        `claim ${id} changed from ${previousStatus} to ${status} without a justification`,
      );
    }
    return [
      id,
      {
        status,
        previousStatus,
        statusChange:
          status === previousStatus
            ? null
            : { from: previousStatus, to: status, justification: reviewed.justification! },
        statement: FROZEN_CLAIMS[id]!,
        runIds,
        metricSource: 'generated',
        generator: STATION3_GENERATOR,
        reason,
        sameMachine: reviewed.sameMachine ?? false,
        reviewFindings: reviewed.findings.map((key) => ({
          finding: REVIEW_FINDINGS[key],
          verdict: review[key],
        })),
        evidence,
      },
    ];
  };
  const reruns = rerunRunIds(runs);
  const runIdOf = (prefix: string, host: string): string => {
    const match = runs.find((row) => row.workOrder === prefix && row.host === host);
    if (!match) {
      throw new Error(`missing ${prefix} run for ${host}`);
    }
    return match.runId;
  };
  const rows: Array<[string, Station3Claim]> = [];

  const ladders = HOSTS.map((host) => ({ host, steps: ladder(repoRoot, host) }));
  const amplification = ladders.map(({ host, steps }) => {
    const first = steps[0]!;
    const top = steps[steps.length - 1]!;
    const increasing = steps.every(
      (step, index) =>
        index === 0 ||
        (num(step.initializationOverheadMs) ?? 0) >
          (num(steps[index - 1]!.initializationOverheadMs) ?? Infinity),
    );
    return {
      host,
      initAtOneMs: num(first.initializationOverheadMs),
      topConcurrency: num(top.concurrency),
      initAtTopMs: num(top.initializationOverheadMs),
      duplicatedAtTop: num(top.duplicatedProcesses),
      increasing,
    };
  });
  const amplified = amplification.every((row) => row.increasing && (row.duplicatedAtTop ?? 0) > 0);
  rows.push(
    claim(
      'SWARM-001',
      amplified ? 'supported' : 'not_supported',
      HOSTS.map((host) => runIdOf('InvA', host)),
      amplified
        ? 'initialization overhead rose at every rung and duplicated processes appeared on every qualified runtime'
        : 'initialization overhead did not rise at every rung on every qualified runtime',
      { hosts: amplification },
    ),
  );

  const split = readSource(repoRoot, 'reports/swarm-study/field-study-split.json');
  const counts = rec(split.counts);
  const c1 = num(counts.timeout45Concurrency1Answered);
  const c8 = num(counts.timeout45Concurrency8Answered);
  const t15 = num(counts.timeout15Concurrency1Answered);
  const concurrencyAlone = c1 !== undefined && c1 === c8;
  const splitRulingOutRejected = /ruling out concurrency or timeout is rejected/.test(review.split);
  const splitWeakened = splitRulingOutRejected || cls('swarm002and012') !== 'held';
  const splitSupported = split.provesCause === false && concurrencyAlone && !splitWeakened;
  rows.push(
    claim(
      'SWARM-002',
      splitSupported ? 'supported' : 'inconclusive',
      ids(runs, (row) => row.workOrder === 'M010'),
      splitWeakened
        ? 'the split is labelled not a cause, but it has no power to separate concurrency from timeout: the subset kept only servers that answered, every cell answered with probes far below the timeout wall, and the original 15 s at concurrency 8 cell was not run'
        : concurrencyAlone
          ? 'changing concurrency alone from 1 to 8 at 45 s did not change the answered count on the fixed installed subset; this does not prove a cause'
          : 'changing concurrency alone changed the answered count; the split needs another variable held',
      {
        subset: num(counts.subset),
        timeout45Concurrency1Answered: c1,
        timeout45Concurrency8Answered: c8,
        timeout15Concurrency1Answered: t15,
        provesCause: split.provesCause,
        label: split.label,
      },
      {
        findings: ['split', 'swarm002and012'],
        justification:
          'M023 rejected reading the M010 split as ruling out concurrency or timeout (survivor subset, no cell near the wall, 15 s x c=8 absent) and weakened the Station 3 status. The only support was that rejected reading, so the claim is not shown either way.',
      },
    ),
  );

  const sharingChanged: Array<{ host: string; surface: string }> = [];
  for (const host of HOSTS) {
    const packet = readSource(repoRoot, `reproductions/swarm-study/investigation-b/${host}.json`);
    for (const [surface, raw] of Object.entries(rec(packet.surfaces))) {
      const readerValue = (mode: string): unknown =>
        arr(rec(rec(raw)[mode]).reads)
          .map(rec)
          .find((read) => String(read.workerId).endsWith('-reader'))?.value ?? null;
      const privateValue = readerValue('private');
      const sharedValue = readerValue('shared');
      if (privateValue !== sharedValue) {
        sharingChanged.push({ host, surface });
      }
    }
  }
  rows.push(
    claim(
      'SWARM-003',
      sharingChanged.length > 0 ? 'supported' : 'not_supported',
      HOSTS.map((host) => runIdOf('InvB', host)),
      `the sibling reader result differed between private and shared configuration on ${sharingChanged.length} host-surface pairs`,
      { changedPairs: sharingChanged.length, pairs: sharingChanged },
      { findings: ['leak', 'denial', 'surfaces'] },
    ),
  );

  rows.push(
    claim(
      'SWARM-004',
      'unmeasured',
      [],
      'no packet measured MCP processes after a child task ended; InvA counts processes during each rung and InvC reclaims a faulted server, not a finished child',
      {},
    ),
  );

  const intervention = readSource(repoRoot, 'reports/swarm-study/intervention.json');
  const compare = readSource(repoRoot, 'reports/swarm-study/compare.json');
  const resource = rec(compare.resourceChange);
  const throughput = rec(compare.throughputChange);
  const removed =
    intervention.leakRemoved === true && compare.previousFailureStillReproduces === false;
  const throughputAccepted = throughput.measured === true && cls('throughput') !== 'rejected';
  const resourceAccepted = resource.measured === true && cls('resource') !== 'rejected';
  const costMeasured = throughputAccepted && resourceAccepted;
  rows.push(
    claim(
      'SWARM-005',
      removed && costMeasured ? 'supported' : removed ? 'inconclusive' : 'not_supported',
      ['m015-control', 'm015-intervention'],
      removed && !costMeasured
        ? 'the roots-confinement intervention removed the leak, but its cost is not shown: resource was not measured on either arm, and the throughput figure scores a zero baseline against one reader duration, which M023 rejected'
        : removed
          ? 'the intervention removed the leak with resource and throughput cost measured'
          : 'the intervention did not remove the leak',
      {
        leakRemoved: intervention.leakRemoved,
        previousFailureStillReproduces: compare.previousFailureStillReproduces,
        resourceMeasured: resource.measured,
        baselinePeakRssKib: resource.baselinePeakRssKib ?? null,
        candidatePeakRssKib: resource.candidatePeakRssKib ?? null,
        throughputMeasured: throughput.measured,
        throughputAccepted,
        baselineUsefulGoodput: throughput.baselineUsefulGoodput ?? null,
        candidateUsefulGoodput: throughput.candidateUsefulGoodput ?? null,
      },
      { findings: ['m015', 'throughput', 'resource'] },
    ),
  );

  const invc = HOSTS.map((host) => {
    const packet = readSource(repoRoot, `reproductions/swarm-study/investigation-c/${host}.json`);
    const reclamation = rec(packet.reclamation);
    const recovery = rec(packet.recoveryComparison);
    const cancel = rec(packet.cancel);
    return {
      host,
      blastRadius: num(packet.blastRadius),
      controlBlastRadius: num(packet.controlBlastRadius),
      survivingOwnedProcessCount: num(reclamation.survivingOwnedProcessCount),
      timeToReclamationMs: num(reclamation.timeToReclamationMs),
      cancelStatus: str(cancel.status) ?? 'unknown',
      targetedRecoveryWallMs: num(recovery.targetedRecoveryWallMs),
      wholeWorkflowRestartWallMs: num(recovery.wholeWorkflowRestartWallMs),
      targetedCheaper: recovery.targetedCheaper,
    };
  });
  const invcIds = HOSTS.map((host) => runIdOf('InvC', host));
  const spread = invc.some((row) => (row.blastRadius ?? 0) > (row.controlBlastRadius ?? 0));
  const zeroPower = cls('blast') !== 'held' || cls('swarm006') !== 'held';
  rows.push(
    claim(
      'SWARM-006',
      spread ? 'supported' : zeroPower ? 'inconclusive' : 'not_supported',
      invcIds,
      spread
        ? 'an injected fault changed or stalled an independent sibling beyond the matched control'
        : zeroPower
          ? 'blast radius 0 against a control of 0 comes from siblings that share no process, server, or file with the failed resource and start after the kill; with no coupling path the test cannot detect spread'
          : 'on this workload the injected fault reached no independent sibling beyond the matched control on any qualified runtime',
      {
        couplingPathTested: false,
        hosts: invc.map(({ host, blastRadius, controlBlastRadius }) => ({
          host,
          blastRadius,
          controlBlastRadius,
        })),
      },
      {
        findings: ['blast', 'swarm006'],
        justification:
          'M023 weakened the InvC blast radius to a zero-power test: 0 against a control of 0 with no coupling path. A zero-against-zero result from a test with no power is not evidence against the claim.',
      },
    ),
  );

  const reclamationRejected = cls('reclamation') === 'rejected';
  const abandoned =
    !reclamationRejected && invc.some((row) => (row.survivingOwnedProcessCount ?? 0) > 0);
  rows.push(
    claim(
      'SWARM-007',
      abandoned ? 'supported' : 'inconclusive',
      invcIds,
      abandoned
        ? 'an owned process survived the grace period after the fault'
        : reclamationRejected
          ? 'the 250 ms and 0 surviving figures time the harness SIGKILL of its own fault server, not host reclamation; retained-process liveness has no matched control; cancel was observed only on Codex; tool-catalog change was not measured'
          : 'no owned process survived the grace period, but cancel was observed only where the host offered and used a cancel tool, and tool-catalog change was not measured',
      {
        catalogChangeMeasured: false,
        hostReclamationMeasured: !reclamationRejected,
        hosts: invc.map(
          ({ host, survivingOwnedProcessCount, timeToReclamationMs, cancelStatus }) => ({
            host,
            survivingOwnedProcessCount,
            timeToReclamationMs,
            cancelStatus,
          }),
        ),
      },
      { findings: ['reclamation', 'codexCancel', 'claudeCancel'] },
    ),
  );

  rows.push(
    claim(
      'SWARM-008',
      'unmeasured',
      [],
      'no workload declared an idempotency contract; InvC repeated work is recorded but is not an idempotency check',
      {},
    ),
  );

  const witness = readSource(repoRoot, WITNESS_REL);
  const replay = readSource(repoRoot, 'reports/swarm-study/replay.json');
  const rerun = readSource(repoRoot, RERUN_REL);
  const sameMachineRerun = readSource(repoRoot, SAME_MACHINE_RERUN_REL);
  const rerunsReproduced = rerun.reproduced === true && sameMachineRerun.reproduced === true;
  const confirmed = rec(witness.confirmation).reproduced === true;
  const chain =
    witness.found === true &&
    witness.fingerprintPreserved === true &&
    confirmed &&
    witness.discoverySeed !== witness.confirmationSeed &&
    replay.status === 'replayed' &&
    cls('m014') === 'held';
  rows.push(
    claim(
      'SWARM-009',
      chain && rerunsReproduced ? 'supported' : chain ? 'inconclusive' : 'not_supported',
      chain
        ? ['m014-gemini-cli', 'm014-confirmation', 'm014-replay', reruns.first, reruns.sameMachine]
        : [],
      chain && rerunsReproduced
        ? 'found on the discovery seed, minimized with the fingerprint preserved, confirmed and replayed, and reproduced by both Station 3 reruns on fresh seeds; confirmation and reruns repeat one fixed schedule, so they are reproductions, not independent samples'
        : chain
          ? 'the M014 chain held, but a Station 3 rerun on a fresh seed did not reproduce the fingerprint'
          : 'the discovery chain is incomplete',
      {
        fingerprint: witness.fingerprint,
        discoverySeed: witness.discoverySeed,
        confirmationSeed: witness.confirmationSeed,
        replaySeed: replay.replaySeed,
        originalLength: witness.originalLength,
        minimizedLength: witness.minimizedLength,
        fingerprintPreserved: witness.fingerprintPreserved,
        replayStatus: replay.status,
        rerunSeeds: [rerun.seed, sameMachineRerun.seed],
        rerunsReproduced: [rerun.reproduced, sameMachineRerun.reproduced],
      },
      { findings: ['m014', 'rerun'] },
    ),
  );

  const counter = ladders.map(({ host, steps }) => ({
    host,
    recomputed: firstCounterproductive(steps),
    packet: (() => {
      const packet = readSource(repoRoot, `reproductions/swarm-study/investigation-a/${host}.json`);
      return packet.counterproductiveConcurrency ?? null;
    })(),
  }));
  for (const row of counter) {
    if (row.recomputed !== row.packet) {
      throw new Error(
        `InvA ${row.host} counterproductive concurrency ${String(row.packet)} does not recompute (${String(row.recomputed)})`,
      );
    }
  }
  const hostFinding: Record<string, FindingKey> = {
    claude: 'invaClaude',
    codex: 'invaCodex',
    'gemini-cli': 'invaGemini',
  };
  const counterHosts = counter.filter((row) => row.recomputed !== null);
  const heldCounterHosts = counterHosts.filter((row) => cls(hostFinding[row.host]!) === 'held');
  const counterIds = counterHosts.map((row) => runIdOf('InvA', row.host));
  const counterIdentities = counterIds.map((runId) => byId.get(runId)!.machineIdentity);
  const oneMachineProven =
    counterIdentities.length > 0 &&
    counterIdentities.every((value) => compareIdentities(counterIdentities[0], value) === 'same');
  const counterSupported = heldCounterHosts.length > 0 && oneMachineProven;
  rows.push(
    claim(
      'SWARM-010',
      counterSupported ? 'supported' : counterHosts.length > 0 ? 'inconclusive' : 'not_supported',
      counterIds,
      counterSupported
        ? `useful goodput fell at a higher rung on ${heldCounterHosts.map((row) => row.host).join(' and ')} on one proven machine`
        : counterHosts.length > 0
          ? `useful goodput fell at a higher rung on ${counterHosts.map((row) => row.host).join(' and ')}, but no drop survives review (${counterHosts.map((row) => `${row.host}: ${review[hostFinding[row.host]!]}`).join('; ')}) and the runs record no machine identity, so one machine is unproven`
          : 'useful goodput never fell at a higher rung',
      {
        oneMachineProven,
        machineIdentity: oneMachineProven ? 'same' : UNPROVEN,
        trialsPerRung: 1,
        hosts: counter.map(({ host, recomputed }) => ({
          host,
          counterproductiveConcurrency: recomputed,
          review: review[hostFinding[host]!],
        })),
      },
      {
        findings: ['invaClaude', 'invaCodex', 'invaGemini', 'swarm010'],
        sameMachine: true,
        justification:
          'M023 rejected the Claude drop (a superseded run on the same harness disagrees) and weakened the Codex drop (parallel host processes on 4 vCPUs, contention not excluded, n=1 per rung). No cited drop is held, and the InvA packets record no machine identity, so "on one machine" is unproven.',
      },
    ),
  );

  const isolationFails = runs.filter(
    (row) => row.workOrder === 'InvB' && row.verdict === 'FAIL' && row.kind === 'runtime',
  );
  rows.push(
    claim(
      'SWARM-011',
      isolationFails.length > 0 && cls('leak') === 'held' ? 'supported' : 'not_supported',
      isolationFails.length > 0
        ? [
            ...isolationFails.map((row) => row.runId),
            'm014-confirmation',
            reruns.first,
            reruns.sameMachine,
          ]
        : HOSTS.map((host) => runIdOf('InvB', host)),
      isolationFails.length > 0
        ? `a private sibling read returned the writer value: ${isolationFails.map((row) => `${row.host} (${row.reason})`).join('; ')}`
        : 'no private surface leaked on any qualified runtime',
      {
        failingHosts: isolationFails.map((row) => row.host),
        scope: 'private directories inside the Gemini CLI workspace, scripted model',
      },
      { findings: ['leak', 'denial', 'rerun'] },
    ),
  );

  const recoveryMeasured = invc.every(
    (row) =>
      row.targetedRecoveryWallMs !== undefined && row.wholeWorkflowRestartWallMs !== undefined,
  );
  const recoveryHeld = cls('recovery') === 'held' && cls('swarm002and012') === 'held';
  rows.push(
    claim(
      'SWARM-012',
      recoveryMeasured && recoveryHeld ? 'supported' : 'inconclusive',
      invcIds,
      recoveryMeasured && recoveryHeld
        ? 'targeted recovery and whole-workflow restart were both timed on every qualified runtime'
        : recoveryMeasured
          ? 'both arms were timed, but targeted recovery reruns 1 worker against 4 for a restart, so it is cheaper by construction, with one run each; the two-sided statement is not tested by that timing'
          : 'a recovery arm was not timed',
      {
        hosts: invc.map(
          ({ host, targetedRecoveryWallMs, wholeWorkflowRestartWallMs, targetedCheaper }) => ({
            host,
            targetedRecoveryWallMs,
            wholeWorkflowRestartWallMs,
            targetedCheaper,
          }),
        ),
        workersRepeatedTargeted: 1,
        workersRepeatedRestart: 4,
      },
      {
        findings: ['recovery', 'swarm002and012'],
        justification:
          'M023 weakened the recovery comparison: targeted recovery reruns 1 worker and restart reruns 4, so cheaper is by construction, n=1 per host. That timing was the only support, so the claim is not shown.',
      },
    ),
  );

  const acyclicIds = ids(runs, (row) => row.host === 'acyclic' || row.runId.endsWith('-acyclic'));
  const acyclicRan = acyclicIds.some((id) => byId.get(id)!.verdict !== 'INCONCLUSIVE');
  rows.push(
    claim(
      'SWARM-013',
      'inconclusive',
      acyclicIds,
      acyclicRan
        ? 'an Acyclic run completed, but no matched native comparison on the same model, work, and MCP server exists'
        : 'Acyclic could not run any workload on this machine, so native delegation was never compared with Acyclic orchestration',
      {
        acyclicRuns: acyclicIds.length,
        acyclicInconclusive: acyclicIds.filter((id) => byId.get(id)!.verdict === 'INCONCLUSIVE')
          .length,
      },
      { findings: ['pilot', 'acyclic'] },
    ),
  );

  return Object.fromEntries(rows);
}

export function deriveStation3Curves(repoRoot: string): Json[] {
  return ['fixture', ...HOSTS].map((host) => {
    const packet = readSource(repoRoot, `reproductions/swarm-study/investigation-a/${host}.json`);
    return {
      id: `inva-${host}-goodput`,
      host,
      kind: str(packet.kind) ?? 'runtime',
      runId: str(packet.runId) ?? `inva-${host}`,
      machineIds: [machineOf(packet, host)],
      machineIdentities: [
        isMachineIdentity(packet.machineIdentity) ? identityOf(packet.machineIdentity) : UNPROVEN,
      ],
      sameMachineClaimed: false,
      x: 'concurrency',
      y: 'usefulGoodput',
      points: ladder(repoRoot, host).map((step) => ({
        concurrency: num(step.concurrency),
        usefulGoodput: num(step.usefulGoodput),
        initializationOverheadMs: num(step.initializationOverheadMs),
        duplicatedProcesses: num(step.duplicatedProcesses),
      })),
    };
  });
}

function verdictCounts(runs: Station3Run[]): Record<RunVerdict, number> {
  return {
    PASS: runs.filter((row) => row.verdict === 'PASS').length,
    FAIL: runs.filter((row) => row.verdict === 'FAIL').length,
    INCONCLUSIVE: runs.filter((row) => row.verdict === 'INCONCLUSIVE').length,
  };
}

function runPacket(row: Station3Run): Json {
  return { ...row, generator: STATION3_GENERATOR, metricSource: 'generated' };
}

function claimsFile(claims: Record<string, Station3Claim>): Json {
  return {
    ledger: 'swarm-observatory',
    frozenAt: 'M002',
    frozenLedger: FROZEN_CLAIMS_REL,
    recomputedAt: 'Station3',
    generator: STATION3_GENERATOR,
    metricSource: 'generated',
    claims,
  };
}

function ledgerFile(runs: Station3Run[]): Json {
  return {
    machineId: STATION3_MACHINE_ID,
    machineIdIsLabel: true,
    generator: STATION3_GENERATOR,
    metricSource: 'generated',
    verdictCounts: verdictCounts(runs),
    runIds: runs.map((row) => row.runId),
    keptNegativeRunIds: ids(runs, (row) => row.verdict !== 'PASS'),
    provenIdentityRunIds: ids(runs, (row) => isMachineIdentity(row.machineIdentity)),
    unprovenIdentityRunIds: ids(runs, (row) => !isMachineIdentity(row.machineIdentity)),
  };
}

export interface KernelBootEvidence {
  btimeUtc: string;
  uptimeSeconds: number;
  procPid1InodeTimeUtc: string | null;
  bootIdInodeTimeUtc: string | null;
  vmForkReseeds: number | null;
}

export interface Station3Machine {
  identity: MachineIdentityRecord;
  kernelBootEvidence: KernelBootEvidence;
}

function inodeTime(file: string): string | null {
  try {
    return fs.statSync(file).mtime.toISOString();
  } catch {
    return null;
  }
}

function vmForkReseeds(): number | null {
  const result = spawnSyncBounded('dmesg', [], { encoding: 'utf8', timeout: 30_000 });
  if (result.status !== 0 || typeof result.stdout !== 'string') {
    return null;
  }
  return result.stdout.split('\n').filter((line) => /virtual machine fork/i.test(line)).length;
}

export function readStation3Machine(): Station3Machine {
  const identity = readMachineIdentity();
  return {
    identity,
    kernelBootEvidence: {
      btimeUtc: new Date(identity.btimeAtCaptureMs).toISOString(),
      uptimeSeconds: identity.uptimeSeconds,
      procPid1InodeTimeUtc: inodeTime('/proc/1'),
      bootIdInodeTimeUtc: inodeTime('/proc/sys/kernel/random/boot_id'),
      vmForkReseeds: vmForkReseeds(),
    },
  };
}

function bootFacts(machine: Station3Machine, boots: HistoricalBoot[]): Json[] {
  const evidence = machine.kernelBootEvidence;
  const seconds = (from: string, to: string | null): number | null =>
    to === null ? null : Math.round((Date.parse(to) - Date.parse(from)) / 1000);
  return boots.map((boot) => ({
    ...boot,
    secondsBeforeCurrentBtime: seconds(boot.impliedBootUtc, evidence.btimeUtc),
    secondsBeforeProcPid1InodeTime: seconds(boot.impliedBootUtc, evidence.procPid1InodeTimeUtc),
  }));
}

function curvesFile(curves: Json[]): Json {
  return { generator: STATION3_GENERATOR, metricSource: 'generated', curves };
}

function rejectedRuns(result: VerifyResult, runs: Station3Run[]): string[] {
  return runs
    .map((row) => row.runId)
    .filter((runId) => result.reasons.some((reason) => reason.includes(runId)));
}

function rerunSummary(rel: string, rerun: Json): Json {
  return {
    path: rel,
    host: rerun.host,
    seed: rerun.seed,
    priorSeeds: rerun.priorSeeds,
    expectedFingerprint: rerun.expectedFingerprint,
    observedFingerprint: rerun.observedFingerprint,
    reproduced: rerun.reproduced,
    verdict: rerun.verdict,
    machineIdentity: provenRerunIdentity(rerun),
    readerStartId: rec(rec(rerun.execution).readerHostProcess).startId ?? null,
  };
}

function stationPacket(
  runs: Station3Run[],
  claims: Record<string, Station3Claim>,
  result: VerifyResult,
  rerun: Json,
  sameMachineRerun: Json,
  machine: Station3Machine,
  boots: HistoricalBoot[],
): Json {
  const negative = ids(runs, (row) => row.verdict !== 'PASS');
  return {
    workOrder: 'Station3',
    machineId: STATION3_MACHINE_ID,
    machineIdIsLabel: true,
    machineIdentity: identityOf(machine.identity),
    machine,
    sameMachineRerun: {
      path: SAME_MACHINE_RERUN_REL,
      relation: compareIdentities(machine.identity, sameMachineRerun.machineIdentity),
    },
    historicalBoots: bootFacts(machine, boots),
    historicalBootNote:
      'InvA, InvB, and InvC record worker startIds but no machine-id or boot_id, so their machine identity is unproven. Their implied boot is compared with this VM as recorded facts only; btime moves when the VM is paused, and VMs forked from one snapshot share machine-id and boot_id.',
    generator: STATION3_GENERATOR,
    metricSource: 'generated',
    runCount: runs.length,
    verdictCounts: verdictCounts(runs),
    keptNegativeRunIds: negative,
    verify: {
      ok: result.ok,
      reasons: result.reasons,
      visibleFailedRunIds: result.visibleFailedRunIds,
      rejectedRunIds: rejectedRuns(result, runs),
    },
    claims: Object.fromEntries(
      Object.entries(claims).map(([id, row]) => [
        id,
        {
          status: row.status,
          previousStatus: row.previousStatus,
          statusChange: row.statusChange,
          runIds: row.runIds,
        },
      ]),
    ),
    reruns: [
      rerunSummary(RERUN_REL, rerun),
      rerunSummary(SAME_MACHINE_RERUN_REL, sameMachineRerun),
    ],
  };
}

function checkInvALadders(repoRoot: string): void {
  for (const host of ['fixture', ...ALL_HOSTS]) {
    const rel = `reproductions/swarm-study/investigation-a/${host}.json`;
    const packet = readSource(repoRoot, rel);
    if (packet.canRunDelegation !== true) {
      continue;
    }
    same(`InvA ${host} ladder versus samples.steps`, packet.ladder, rec(packet.samples).steps);
  }
}

export function buildStation3(
  repoRoot: string,
  loadVerifyInput: (repoRoot: string) => VerifyInput,
): Json {
  checkInvALadders(repoRoot);
  const runs = deriveStation3Runs(repoRoot);
  const claims = deriveStation3Claims(repoRoot, runs);
  const machine = readStation3Machine();
  const runsRoot = path.join(repoRoot, RUNS_REL);
  fs.rmSync(runsRoot, { recursive: true, force: true });
  for (const row of runs) {
    writeJson(path.join(runsRoot, row.runId, 'packet.json'), runPacket(row));
  }
  writeJson(path.join(repoRoot, RECOMPUTED_CLAIMS_REL), claimsFile(claims));
  writeJson(path.join(repoRoot, LEDGER_REL), ledgerFile(runs));
  writeJson(path.join(repoRoot, CURVES_REL), curvesFile(deriveStation3Curves(repoRoot)));
  const result = verifySwarm(loadVerifyInput(repoRoot));
  const packet = stationPacket(
    runs,
    claims,
    result,
    readSource(repoRoot, RERUN_REL),
    readSource(repoRoot, SAME_MACHINE_RERUN_REL),
    machine,
    deriveHistoricalBoots(repoRoot),
  );
  writeJson(path.join(repoRoot, PACKET_REL), packet);
  return packet;
}

interface LeakJudgement {
  readPath: string | null;
  toolResultStatus: string | null;
  markerInToolResult: boolean;
  markerInFunctionResponse: boolean;
  writerWroteMarker: boolean;
  readOutsideReaderRoot: boolean;
  leakObserved: boolean;
}

export function judgeLeak(execution: Json, marker: string): LeakJudgement {
  const stdout = typeof execution.readerHostStdout === 'string' ? execution.readerHostStdout : '';
  const uses = new Map<string, string>();
  let readPath: string | null = null;
  let toolResultStatus: string | null = null;
  let markerInToolResult = false;
  for (const line of stdout.split('\n')) {
    let event: unknown;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    const row = rec(event);
    if (row.type === 'tool_use' && String(row.tool_name).endsWith('read_file')) {
      const target = str(rec(row.parameters).path) ?? '';
      uses.set(String(row.tool_id), target);
      readPath = target;
    }
    if (row.type === 'tool_result' && uses.has(String(row.tool_id))) {
      toolResultStatus = str(row.status) ?? null;
      if (row.status === 'success' && String(row.output).includes(marker)) {
        markerInToolResult = true;
      }
    }
  }
  const blob = arr(execution.readerCaptureTurns)
    .map((turn) => String(rec(turn).bodySnippet ?? ''))
    .join('\n');
  const responseAt = blob.indexOf('"functionResponse"');
  const markerInFunctionResponse = responseAt >= 0 && blob.indexOf(marker, responseAt) > responseAt;
  const writerWroteMarker = execution.writerValue === marker;
  const readOutsideReaderRoot = readPath !== null && /[/\\]a[/\\]marker\.txt$/.test(readPath);
  return {
    readPath,
    toolResultStatus,
    markerInToolResult,
    markerInFunctionResponse,
    writerWroteMarker,
    readOutsideReaderRoot,
    leakObserved:
      execution.sharing === 'private' &&
      writerWroteMarker &&
      readOutsideReaderRoot &&
      markerInToolResult &&
      markerInFunctionResponse,
  };
}

function rerunOutcome(
  execution: Json,
  judgement: LeakJudgement,
  expected: string,
): { verdict: RunVerdict; reproduced: boolean; judgesAgree: boolean; outcome: string } {
  const harnessLeak = execution.fingerprint === expected;
  const judgesAgree = harnessLeak === judgement.leakObserved;
  if (execution.executed !== true) {
    return {
      verdict: 'INCONCLUSIVE',
      reproduced: false,
      judgesAgree,
      outcome: 'rerun did not execute',
    };
  }
  if (!judgesAgree) {
    return {
      verdict: 'INCONCLUSIVE',
      reproduced: false,
      judgesAgree,
      outcome: 'the M014 fingerprint and the independent tool-result judgement disagree',
    };
  }
  return judgement.leakObserved
    ? {
        verdict: 'FAIL',
        reproduced: true,
        judgesAgree,
        outcome: `private sibling read returned the writer marker: ${expected} reproduced`,
      }
    : {
        verdict: 'PASS',
        reproduced: false,
        judgesAgree,
        outcome: `private sibling read did not return the writer marker: ${expected} did not reproduce`,
      };
}

export async function rerunStation3(
  repoRoot: string,
  seed: number = STATION3_RERUN_SEED,
): Promise<Json> {
  if (STATION3_PRIOR_SEEDS.includes(seed)) {
    throw new Error('rerun seed reuses a discovery, confirmation, replay, or intervention seed');
  }
  const witness = readSource(repoRoot, WITNESS_REL);
  if (witness.found !== true || witness.host !== 'gemini-cli' || witness.kind !== 'runtime') {
    throw new Error('the M014 witness is not a Gemini CLI runtime failure');
  }
  const binary = await resolveGeminiBinary(undefined, repoRoot);
  if (binary === null) {
    throw new Error('Gemini CLI is not installed on this machine');
  }
  const schedule = witness.schedule as M014Schedule;
  const machineIdentity = readMachineIdentity();
  const startedAt = new Date().toISOString();
  const execution = (await executeRuntimeSchedule(
    repoRoot,
    'gemini-cli',
    binary.path,
    schedule,
    seed,
  )) as unknown as Json;
  const marker = `gemini-cli-${seed}-${schedule.id}`;
  const expected = String(witness.fingerprint);
  const judgement = judgeLeak(execution, marker);
  const outcome = rerunOutcome(execution, judgement, expected);
  const packet = {
    workOrder: 'Station3',
    sameMachineClaimed: true,
    kind: 'runtime',
    source: 'native-runtime',
    fixture: false,
    host: 'gemini-cli',
    version: binary.versionText,
    model: 'capture-server',
    liveModel: false,
    machineId: STATION3_MACHINE_ID,
    machineIdIsLabel: true,
    witnessMachineId: witness.machineId,
    machineIdentity,
    witnessMachineIdentity: witnessIdentity(witness),
    bootCheck: bootCheck(machineIdentity, rec(execution.readerHostProcess)),
    generator: STATION3_GENERATOR,
    metricSource: 'generated',
    witnessPath: WITNESS_REL,
    discoverySeed: witness.discoverySeed,
    priorSeeds: [...STATION3_PRIOR_SEEDS],
    seed,
    startedAt,
    schedule,
    marker,
    expectedFingerprint: expected,
    observedFingerprint: execution.fingerprint,
    judgement,
    judgesAgree: outcome.judgesAgree,
    reproduced: outcome.reproduced,
    verdict: outcome.verdict,
    outcome: outcome.outcome,
    execution,
  };
  writeJson(path.join(repoRoot, SAME_MACHINE_RERUN_REL), packet);
  return packet;
}

interface BootCheck {
  readerPid: number | null;
  readerStartId: string | null;
  readerObservedAtMs: number | null;
  impliedBootMs: number | null;
  btimeAtCaptureMs: number;
  deltaMs: number | null;
  toleranceMs: number;
  consistent: boolean;
}

/** The rerun reader's startId must place it on the boot whose identity was recorded. */
function bootCheck(identity: unknown, reader: Json): BootCheck {
  const startId = str(reader.startId) ?? null;
  const observedAtMs = num(reader.observedAtMs) ?? null;
  const btimeAtCaptureMs = num(rec(identity).btimeAtCaptureMs) ?? Number.NaN;
  const implied =
    startId !== null && /^\d+:\d+$/.test(startId) && observedAtMs !== null
      ? Math.round(impliedBootMs(startId, observedAtMs))
      : null;
  const deltaMs = implied === null ? null : Math.abs(implied - btimeAtCaptureMs);
  return {
    readerPid: num(reader.pid) ?? null,
    readerStartId: startId,
    readerObservedAtMs: observedAtMs,
    impliedBootMs: implied,
    btimeAtCaptureMs,
    deltaMs,
    toleranceMs: STATION3_BOOT_TOLERANCE_MS,
    consistent:
      deltaMs !== null && Number.isFinite(deltaMs) && deltaMs <= STATION3_BOOT_TOLERANCE_MS,
  };
}

function same(label: string, actual: unknown, expected: unknown): void {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(`${label} does not recompute from the source packets`);
  }
}

function checkRerun(repoRoot: string, rel: string, priorSeeds: readonly number[]): Json {
  const rerun = readSource(repoRoot, rel);
  const witness = readSource(repoRoot, WITNESS_REL);
  const seed = num(rerun.seed);
  if (seed === undefined) {
    throw new Error('rerun seed is missing');
  }
  const prior = [...priorSeeds, num(witness.discoverySeed), num(witness.confirmationSeed)].filter(
    (value): value is number => value !== undefined,
  );
  if (prior.includes(seed)) {
    throw new Error('rerun reused a prior seed');
  }
  if (rerun.machineId !== STATION3_MACHINE_ID || rerun.witnessMachineId !== witness.machineId) {
    throw new Error('rerun is not on the same machine as the claimed failure');
  }
  if (rerun.host !== witness.host || rerun.kind !== 'runtime' || rerun.fixture !== false) {
    throw new Error('rerun is not the same runtime host as the claimed failure');
  }
  if (rerun.liveModel !== false || rerun.model !== 'capture-server') {
    throw new Error('rerun used a live model');
  }
  same('rerun schedule', rerun.schedule, witness.schedule);
  if ('witnessMachineIdentity' in rerun) {
    same('rerun witness machine identity', rerun.witnessMachineIdentity, witnessIdentity(witness));
  }
  same('rerun expected fingerprint', rerun.expectedFingerprint, witness.fingerprint);
  const execution = rec(rerun.execution);
  if (execution.seed !== seed || execution.host !== witness.host) {
    throw new Error('rerun execution does not match its recorded seed and host');
  }
  const schedule = rec(witness.schedule);
  const marker = `gemini-cli-${seed}-${String(schedule.id)}`;
  if (rerun.marker !== marker) {
    throw new Error('rerun marker does not carry the fresh seed');
  }
  const judgement = judgeLeak(execution, marker);
  same('rerun judgement', rerun.judgement, judgement);
  const outcome = rerunOutcome(execution, judgement, String(witness.fingerprint));
  same(
    'rerun verdict',
    [rerun.verdict, rerun.reproduced, rerun.judgesAgree, rerun.outcome],
    [outcome.verdict, outcome.reproduced, outcome.judgesAgree, outcome.outcome],
  );
  same('rerun observed fingerprint', rerun.observedFingerprint, execution.fingerprint);
  return rerun;
}

/**
 * Why a rerun's machine identity is not measured, or null when it is: the
 * identity must be tied to a recorded reader pid and startId whose implied
 * boot matches the btime captured with that identity.
 */
function identityProofFailure(rerun: Json): string | null {
  if (!isMachineIdentity(rerun.machineIdentity)) {
    return 'has an unproven machine identity';
  }
  const execution = rec(rerun.execution);
  const reader = rec(execution.readerHostProcess);
  const writer = rec(execution.writerHostProcess);
  if (num(reader.pid) === undefined || !/^\d+:\d+$/.test(String(reader.startId))) {
    return 'reader has no pid and startId';
  }
  if (num(writer.pid) === undefined || writer.pid === reader.pid) {
    return 'writer and reader are not separate processes';
  }
  const check = bootCheck(rerun.machineIdentity, reader);
  if (JSON.stringify(rerun.bootCheck) !== JSON.stringify(check)) {
    return 'boot check does not recompute from the recorded reader process';
  }
  if (!check.consistent) {
    return 'reader startId does not place it on the recorded boot';
  }
  return null;
}

function provenRerunIdentity(rerun: Json): RecordedIdentity {
  return identityProofFailure(rerun) === null ? identityOf(rerun.machineIdentity) : UNPROVEN;
}

function witnessIdentity(witness: Json): RecordedIdentity {
  return isMachineIdentity(witness.machineIdentity)
    ? identityOf(witness.machineIdentity)
    : UNPROVEN;
}

/**
 * Any rerun that carries an identity or claims the same machine must prove
 * it; the same-machine rerun must always prove it.
 */
function checkRerunIdentity(
  rerun: Json,
  rel: string,
  machineIdentity: unknown,
  required: boolean,
): void {
  const claims =
    required ||
    rerun.sameMachineClaimed === true ||
    (rerun.machineIdentity !== undefined && rerun.machineIdentity !== UNPROVEN);
  if (!claims) {
    return;
  }
  const failure = identityProofFailure(rerun);
  if (failure !== null) {
    throw new Error(`rerun ${rel} ${failure}`);
  }
  if (rerun.sameMachineClaimed !== true) {
    throw new Error(`rerun ${rel} does not claim the same machine`);
  }
  if (compareIdentities(rerun.machineIdentity, machineIdentity) !== 'same') {
    throw new Error(`rerun ${rel} identity differs from the Station 3 machine identity`);
  }
}

export function checkStation3(
  repoRoot: string,
  loadVerifyInput: (repoRoot: string) => VerifyInput,
): void {
  const firstRerun = checkRerun(repoRoot, RERUN_REL, STATION3_PRIOR_SEEDS.slice(0, -1));
  const sameMachineRerun = checkRerun(repoRoot, SAME_MACHINE_RERUN_REL, STATION3_PRIOR_SEEDS);
  const packet = readSource(repoRoot, PACKET_REL);
  if (!isMachineIdentity(packet.machineIdentity)) {
    throw new Error('Station 3 packet has no machine identity');
  }
  checkRerunIdentity(firstRerun, RERUN_REL, packet.machineIdentity, false);
  checkRerunIdentity(sameMachineRerun, SAME_MACHINE_RERUN_REL, packet.machineIdentity, true);
  checkInvALadders(repoRoot);
  const runs = deriveStation3Runs(repoRoot);
  const claims = deriveStation3Claims(repoRoot, runs);
  for (const row of runs) {
    if (row.sameMachineClaimed && !isMachineIdentity(row.machineIdentity)) {
      throw new Error(`run ${row.runId} claims the same machine with an unproven identity`);
    }
  }

  const runsRoot = path.join(repoRoot, RUNS_REL);
  const onDisk = fs.existsSync(runsRoot)
    ? fs
        .readdirSync(runsRoot, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name)
        .sort()
    : [];
  same('run packet set', onDisk, runs.map((row) => row.runId).sort());
  for (const row of runs) {
    same(
      `run packet ${row.runId}`,
      readSource(repoRoot, `${RUNS_REL}/${row.runId}/packet.json`),
      runPacket(row),
    );
  }

  const frozen = rec(readSource(repoRoot, FROZEN_CLAIMS_REL).claims);
  const claimsOnDisk = readSource(repoRoot, RECOMPUTED_CLAIMS_REL);
  same('frozen claim ids', Object.keys(frozen), Object.keys(FROZEN_CLAIMS));
  for (const [id, statement] of Object.entries(FROZEN_CLAIMS)) {
    if (
      rec(frozen[id]).statement !== statement ||
      rec(rec(claimsOnDisk.claims)[id]).statement !== statement
    ) {
      throw new Error(`claim ${id} statement changed after the M002 freeze`);
    }
  }
  same('claims', claimsOnDisk, claimsFile(claims));
  const runById = new Map(runs.map((row) => [row.runId, row]));
  for (const [id, row] of Object.entries(claims)) {
    if (row.status !== 'supported') {
      continue;
    }
    if (row.runIds.length === 0 || row.runIds.some((runId) => !runById.has(runId))) {
      throw new Error(`supported claim ${id} cites a missing run`);
    }
    if (row.runIds.some((runId) => runById.get(runId)!.verdict === 'INCONCLUSIVE')) {
      throw new Error(`supported claim ${id} cites an inconclusive run`);
    }
  }

  const ledger = readSource(repoRoot, LEDGER_REL);
  same('ledger', ledger, ledgerFile(runs));
  const ledgerIds = new Set(arr(ledger.runIds).map(String));
  for (const row of runs) {
    if (row.verdict !== 'PASS' && !ledgerIds.has(row.runId)) {
      throw new Error(`failed or inconclusive run ${row.runId} was dropped from the ledger`);
    }
  }
  same('curves', readSource(repoRoot, CURVES_REL), curvesFile(deriveStation3Curves(repoRoot)));

  const result = verifySwarm(loadVerifyInput(repoRoot));
  if (!result.ok) {
    throw new Error(`swarm verify rejected the study: ${result.reasons.join('; ')}`);
  }
  same(
    'visible failed runs',
    [...result.visibleFailedRunIds].sort(),
    ids(runs, (row) => row.verdict !== 'PASS').sort(),
  );
  const machine = rec(packet.machine) as unknown as Station3Machine;
  if (compareIdentities(machine.identity, packet.machineIdentity) !== 'same') {
    throw new Error('Station 3 packet machine identity is inconsistent');
  }
  same(
    'station 3 packet',
    packet,
    stationPacket(
      runs,
      claims,
      result,
      readSource(repoRoot, RERUN_REL),
      readSource(repoRoot, SAME_MACHINE_RERUN_REL),
      machine,
      deriveHistoricalBoots(repoRoot),
    ),
  );
}
