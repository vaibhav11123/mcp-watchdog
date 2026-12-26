/**
 * Station 3 verify. Importable without the vscode module.
 * Derives one run packet per measured run, recomputes every claim from the
 * source packets, keeps failed and inconclusive runs in the ledger, and
 * reruns one claimed failure on the same machine with a fresh seed.
 */

import fs from 'node:fs';
import path from 'node:path';
import { resolveGeminiBinary } from '../adapters/geminiCli';
import { executeRuntimeSchedule, type M014Schedule } from './discoverM014';
import { verifySwarm, type VerifyInput, type VerifyResult } from './verify';

export const STATION3_MACHINE_ID = 'cursor-cloud-agent-vm';
export const STATION3_GENERATOR = 'swarm-station3';
export const STATION3_RERUN_SEED = 30014;
export const STATION3_PRIOR_SEEDS: readonly number[] = [14014, 14015, 14016, 15015];

const PACKET_REL = 'reports/swarm-study/station3-verify.json';
const RERUN_REL = 'reproductions/swarm-study/station3/rerun-gemini-cli.json';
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
  discoverySeed?: number;
  confirmationSeed?: number;
  seed?: number;
}

export interface Station3Claim {
  status: ClaimStatus;
  statement: string;
  runIds: string[];
  metricSource: 'generated';
  generator: string;
  reason: string;
  evidence: Record<string, unknown>;
}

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

function run(fields: Omit<Station3Run, 'reason'> & { reason?: string }): Station3Run {
  return { ...fields, reason: fields.reason ?? '' };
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

function executionVerdict(executions: Json[]): [RunVerdict, string] {
  const violated = executions.filter((row) => row.violated === true && row.executed === true);
  if (violated.length > 0) {
    return ['FAIL', `${String(violated[0]!.fingerprint)} on ${String(violated[0]!.scheduleId)}`];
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
    return ['INCONCLUSIVE', `${status}: ${String(row.outcome)}`];
  }
  if (http === 429) {
    return ['INCONCLUSIVE', 'stopped on HTTP 429'];
  }
  if (http === 200 && row.toolCallReturned === true) {
    return ['PASS', 'HTTP 200 with a tool call'];
  }
  return ['FAIL', `HTTP ${String(http)}, tool call ${String(row.toolCallReturned)}`];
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
    runs.push(run({ ...base, runId, host: `${name}:${String(row.model)}`, verdict, reason }));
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
        host: `openrouter:${String(attempt.model)}`,
        verdict,
        reason,
      }),
    );
  });
  return runs;
}

function rerunRun(repoRoot: string): Station3Run {
  const rerun = readSource(repoRoot, RERUN_REL);
  const seed = num(rerun.seed);
  return run({
    runId: `station3-rerun-gemini-cli-${String(seed)}`,
    workOrder: 'Station3',
    host: 'gemini-cli',
    kind: 'runtime',
    label: 'Gemini CLI',
    machineId: machineOf(rerun, RERUN_REL),
    source: 'native-runtime',
    sourcePath: RERUN_REL,
    verdict: rerun.verdict as RunVerdict,
    reason: String(rerun.outcome),
    discoverySeed: num(rerun.discoverySeed),
    confirmationSeed: seed,
    seed,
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
    rerunRun(repoRoot),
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

function claim(
  id: string,
  status: ClaimStatus,
  runIds: string[],
  reason: string,
  evidence: Record<string, unknown>,
): [string, Station3Claim] {
  return [
    id,
    {
      status,
      statement: FROZEN_CLAIMS[id]!,
      runIds,
      metricSource: 'generated',
      generator: STATION3_GENERATOR,
      reason,
      evidence,
    },
  ];
}

export function deriveStation3Claims(
  repoRoot: string,
  runs: Station3Run[],
): Record<string, Station3Claim> {
  const byId = new Map(runs.map((row) => [row.runId, row]));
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
  rows.push(
    claim(
      'SWARM-002',
      split.provesCause === false && concurrencyAlone ? 'supported' : 'inconclusive',
      ids(runs, (row) => row.workOrder === 'M010'),
      concurrencyAlone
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
  const costMeasured = resource.measured === true && throughput.measured === true;
  rows.push(
    claim(
      'SWARM-005',
      removed && costMeasured ? 'supported' : removed ? 'inconclusive' : 'not_supported',
      ['m015-control', 'm015-intervention'],
      removed && !costMeasured
        ? 'the roots-confinement intervention removed the leak, but the resource cost was not measured on either arm, so the cost cannot be shown'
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
        baselineUsefulGoodput: throughput.baselineUsefulGoodput ?? null,
        candidateUsefulGoodput: throughput.candidateUsefulGoodput ?? null,
      },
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
  rows.push(
    claim(
      'SWARM-006',
      spread ? 'supported' : 'not_supported',
      invcIds,
      spread
        ? 'an injected fault changed or stalled an independent sibling beyond the matched control'
        : 'on this workload the injected fault reached no independent sibling beyond the matched control on any qualified runtime',
      {
        hosts: invc.map(({ host, blastRadius, controlBlastRadius }) => ({
          host,
          blastRadius,
          controlBlastRadius,
        })),
      },
    ),
  );

  const abandoned = invc.some((row) => (row.survivingOwnedProcessCount ?? 0) > 0);
  rows.push(
    claim(
      'SWARM-007',
      abandoned ? 'supported' : 'inconclusive',
      invcIds,
      abandoned
        ? 'an owned process survived the grace period after the fault'
        : 'no owned process survived the grace period, but cancel was observed only where the host offered and used a cancel tool, and tool-catalog change was not measured',
      {
        catalogChangeMeasured: false,
        hosts: invc.map(
          ({ host, survivingOwnedProcessCount, timeToReclamationMs, cancelStatus }) => ({
            host,
            survivingOwnedProcessCount,
            timeToReclamationMs,
            cancelStatus,
          }),
        ),
      },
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
  const rerunId = runs.find((row) => row.workOrder === 'Station3')!.runId;
  const confirmed = rec(witness.confirmation).reproduced === true;
  const chain =
    witness.found === true &&
    witness.fingerprintPreserved === true &&
    confirmed &&
    witness.discoverySeed !== witness.confirmationSeed &&
    replay.status === 'replayed';
  rows.push(
    claim(
      'SWARM-009',
      chain && rerun.reproduced === true ? 'supported' : chain ? 'inconclusive' : 'not_supported',
      chain ? ['m014-gemini-cli', 'm014-confirmation', 'm014-replay', rerunId] : [],
      chain && rerun.reproduced === true
        ? 'found on the discovery seed, minimized with the fingerprint preserved, confirmed on a fresh seed, replayed, and reproduced again by the Station 3 rerun on another fresh seed'
        : chain
          ? 'the M014 chain held, but the Station 3 rerun on a fresh seed did not reproduce the fingerprint'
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
        rerunSeed: rerun.seed,
        rerunReproduced: rerun.reproduced,
      },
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
  const counterHosts = counter.filter((row) => row.recomputed !== null);
  rows.push(
    claim(
      'SWARM-010',
      counterHosts.length > 0 ? 'supported' : 'not_supported',
      counterHosts.map((row) => runIdOf('InvA', row.host)),
      counterHosts.length > 0
        ? `useful goodput fell at a higher rung on ${counterHosts.map((row) => row.host).join(' and ')} on one machine`
        : 'useful goodput never fell at a higher rung',
      {
        hosts: counter.map(({ host, recomputed }) => ({
          host,
          counterproductiveConcurrency: recomputed,
        })),
      },
    ),
  );

  const isolationFails = runs.filter(
    (row) => row.workOrder === 'InvB' && row.verdict === 'FAIL' && row.kind === 'runtime',
  );
  rows.push(
    claim(
      'SWARM-011',
      isolationFails.length > 0 ? 'supported' : 'not_supported',
      isolationFails.length > 0
        ? [...isolationFails.map((row) => row.runId), 'm014-confirmation', rerunId]
        : HOSTS.map((host) => runIdOf('InvB', host)),
      isolationFails.length > 0
        ? `a private sibling read returned the writer value: ${isolationFails.map((row) => `${row.host} (${row.reason})`).join('; ')}`
        : 'no private surface leaked on any qualified runtime',
      { failingHosts: isolationFails.map((row) => row.host) },
    ),
  );

  const recoveryMeasured = invc.every(
    (row) =>
      row.targetedRecoveryWallMs !== undefined && row.wholeWorkflowRestartWallMs !== undefined,
  );
  rows.push(
    claim(
      'SWARM-012',
      recoveryMeasured ? 'supported' : 'inconclusive',
      invcIds,
      recoveryMeasured
        ? 'targeted recovery and whole-workflow restart were both timed on every qualified runtime'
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
    generator: STATION3_GENERATOR,
    metricSource: 'generated',
    verdictCounts: verdictCounts(runs),
    runIds: runs.map((row) => row.runId),
    keptNegativeRunIds: ids(runs, (row) => row.verdict !== 'PASS'),
  };
}

function curvesFile(curves: Json[]): Json {
  return { generator: STATION3_GENERATOR, metricSource: 'generated', curves };
}

function rejectedRuns(result: VerifyResult, runs: Station3Run[]): string[] {
  return runs
    .map((row) => row.runId)
    .filter((runId) => result.reasons.some((reason) => reason.includes(runId)));
}

function stationPacket(
  runs: Station3Run[],
  claims: Record<string, Station3Claim>,
  result: VerifyResult,
  rerun: Json,
): Json {
  const negative = ids(runs, (row) => row.verdict !== 'PASS');
  return {
    workOrder: 'Station3',
    machineId: STATION3_MACHINE_ID,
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
      Object.entries(claims).map(([id, row]) => [id, { status: row.status, runIds: row.runIds }]),
    ),
    rerun: {
      path: RERUN_REL,
      host: rerun.host,
      seed: rerun.seed,
      priorSeeds: rerun.priorSeeds,
      expectedFingerprint: rerun.expectedFingerprint,
      observedFingerprint: rerun.observedFingerprint,
      reproduced: rerun.reproduced,
      verdict: rerun.verdict,
    },
  };
}

export function buildStation3(
  repoRoot: string,
  loadVerifyInput: (repoRoot: string) => VerifyInput,
): Json {
  const runs = deriveStation3Runs(repoRoot);
  const claims = deriveStation3Claims(repoRoot, runs);
  const runsRoot = path.join(repoRoot, RUNS_REL);
  fs.rmSync(runsRoot, { recursive: true, force: true });
  for (const row of runs) {
    writeJson(path.join(runsRoot, row.runId, 'packet.json'), runPacket(row));
  }
  writeJson(path.join(repoRoot, RECOMPUTED_CLAIMS_REL), claimsFile(claims));
  writeJson(path.join(repoRoot, LEDGER_REL), ledgerFile(runs));
  writeJson(path.join(repoRoot, CURVES_REL), curvesFile(deriveStation3Curves(repoRoot)));
  const result = verifySwarm(loadVerifyInput(repoRoot));
  const packet = stationPacket(runs, claims, result, readSource(repoRoot, RERUN_REL));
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
    kind: 'runtime',
    source: 'native-runtime',
    fixture: false,
    host: 'gemini-cli',
    version: binary.versionText,
    model: 'capture-server',
    liveModel: false,
    machineId: STATION3_MACHINE_ID,
    witnessMachineId: witness.machineId,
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
  writeJson(path.join(repoRoot, RERUN_REL), packet);
  return packet;
}

function same(label: string, actual: unknown, expected: unknown): void {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(`${label} does not recompute from the source packets`);
  }
}

function checkRerun(repoRoot: string): void {
  const rerun = readSource(repoRoot, RERUN_REL);
  const witness = readSource(repoRoot, WITNESS_REL);
  const seed = num(rerun.seed);
  if (seed === undefined) {
    throw new Error('rerun seed is missing');
  }
  const prior = [
    ...STATION3_PRIOR_SEEDS,
    num(witness.discoverySeed),
    num(witness.confirmationSeed),
  ].filter((value): value is number => value !== undefined);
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
}

export function checkStation3(
  repoRoot: string,
  loadVerifyInput: (repoRoot: string) => VerifyInput,
): void {
  checkRerun(repoRoot);
  const runs = deriveStation3Runs(repoRoot);
  const claims = deriveStation3Claims(repoRoot, runs);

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
  const packet = readSource(repoRoot, PACKET_REL);
  same(
    'station 3 packet',
    packet,
    stationPacket(runs, claims, result, readSource(repoRoot, RERUN_REL)),
  );
}
