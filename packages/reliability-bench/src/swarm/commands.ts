/**
 * Swarm CLI command logic. Importable without the vscode module.
 * Each command fails closed when a required input is missing.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  simulateProtocolTrace,
  type ClientSemanticsModel,
  type ExplorerOp,
  type ExplorerStep,
} from '../discover/explorer';
import { BarrierSet, replaySchedule, type RecordedSchedule, type ScheduleStep } from '../schedule';
import { assertRunPacket, PacketSchemaError, REQUIRED_PACKET_FILES } from './packet';

export const REFERENCE_SERVER_NODE_MAJOR = 24;

export interface CommandResult {
  ok: boolean;
  exitCode: number;
  stdout: string;
  stderr: string;
}

export interface ComparePacket {
  machineId?: string;
  contracts?: Record<string, string>;
  failures?: string[];
  resources?: { peakRssKib?: number; peakOwnedProcesses?: number };
  throughput?: { usefulGoodput?: number };
  failureFingerprint?: string;
  reproduced?: boolean;
}

export interface CompareReport {
  contractChanges: Array<{ contract: string; baseline: string; candidate: string }>;
  newFailures: string[];
  resourceChange: {
    increased: boolean;
    baselinePeakRssKib: number | null;
    candidatePeakRssKib: number | null;
  };
  throughputChange: {
    improved: boolean;
    baselineUsefulGoodput: number | null;
    candidateUsefulGoodput: number | null;
  };
  previousFailureStillReproduces: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function fail(message: string): CommandResult {
  return { ok: false, exitCode: 1, stdout: '', stderr: `${message}\n` };
}

function isCommandResult(value: unknown): value is CommandResult {
  return isRecord(value) && value.ok === false && typeof value.exitCode === 'number';
}

function ok(payload: unknown): CommandResult {
  return {
    ok: true,
    exitCode: 0,
    stdout: `${typeof payload === 'string' ? payload : JSON.stringify(payload, null, 2)}\n`,
    stderr: '',
  };
}

export function flagValue(argv: string[], name: string): string | undefined {
  const index = argv.indexOf(name);
  if (index < 0) {
    return undefined;
  }
  const value = argv[index + 1];
  if (value === undefined || value.startsWith('--')) {
    return undefined;
  }
  return value;
}

export function nodeMajor(version: string): number | undefined {
  const match = version.trim().match(/^v?(\d+)/);
  if (!match) {
    return undefined;
  }
  return Number(match[1]);
}

export function classifyReferenceServerLaunch(
  runtimeNode: string,
  requiredMajor = REFERENCE_SERVER_NODE_MAJOR,
): { status: 'supported' | 'unsupported'; runtimeNode: string; requiredMajor: number } {
  const major = nodeMajor(runtimeNode);
  if (major === undefined || major < requiredMajor) {
    return { status: 'unsupported', runtimeNode, requiredMajor };
  }
  return { status: 'supported', runtimeNode, requiredMajor };
}

function readJson(filePath: string): unknown {
  return JSON.parse(fs.readFileSync(filePath, 'utf8')) as unknown;
}

function requireExisting(filePath: string, label: string): CommandResult | undefined {
  if (!fs.existsSync(filePath)) {
    return fail(`missing required input: ${label}`);
  }
  return undefined;
}

function resolveInput(repoRoot: string, value: string): string {
  return path.isAbsolute(value) ? value : path.resolve(repoRoot, value);
}

function findNode24Binary(): string | undefined {
  const candidates = [
    process.env.SWARM_NODE24,
    path.join(os.homedir(), '.nvm', 'versions', 'node', 'v24.24.0', 'bin', 'node'),
    '/usr/local/bin/node',
  ];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate !== '' && fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

export function comparePackets(baseline: ComparePacket, candidate: ComparePacket): CompareReport {
  const baselineContracts = baseline.contracts ?? {};
  const candidateContracts = candidate.contracts ?? {};
  const contractNames = new Set([
    ...Object.keys(baselineContracts),
    ...Object.keys(candidateContracts),
  ]);
  const contractChanges = [...contractNames].sort().flatMap((contract) => {
    const before = baselineContracts[contract] ?? 'absent';
    const after = candidateContracts[contract] ?? 'absent';
    return before === after ? [] : [{ contract, baseline: before, candidate: after }];
  });
  const baselineFailures = new Set(baseline.failures ?? []);
  const newFailures = (candidate.failures ?? []).filter((item) => !baselineFailures.has(item));
  const baselineRss = baseline.resources?.peakRssKib ?? null;
  const candidateRss = candidate.resources?.peakRssKib ?? null;
  const baselineGoodput = baseline.throughput?.usefulGoodput ?? null;
  const candidateGoodput = candidate.throughput?.usefulGoodput ?? null;
  const previousFailure = baseline.failureFingerprint;
  const previousFailureStillReproduces =
    typeof previousFailure === 'string' &&
    previousFailure !== '' &&
    candidate.failureFingerprint === previousFailure &&
    candidate.reproduced !== false;
  return {
    contractChanges,
    newFailures,
    resourceChange: {
      increased: baselineRss !== null && candidateRss !== null ? candidateRss > baselineRss : false,
      baselinePeakRssKib: baselineRss,
      candidatePeakRssKib: candidateRss,
    },
    throughputChange: {
      improved:
        baselineGoodput !== null && candidateGoodput !== null
          ? candidateGoodput > baselineGoodput
          : false,
      baselineUsefulGoodput: baselineGoodput,
      candidateUsefulGoodput: candidateGoodput,
    },
    previousFailureStillReproduces,
  };
}

export function runPreflight(argv: string[], repoRoot: string): CommandResult {
  const manifestRel = 'reports/swarm-study/factory/capability-manifest.json';
  const protocolRel = 'docs/engineering/swarm-study/PROTOCOL.md';
  const limitationsRel = 'docs/engineering/swarm-study/LIMITATIONS.md';
  for (const rel of [manifestRel, protocolRel, limitationsRel]) {
    const missing = requireExisting(path.join(repoRoot, rel), rel);
    if (missing) {
      return missing;
    }
  }
  const runtimeNode = flagValue(argv, '--node') ?? process.version;
  const launch = classifyReferenceServerLaunch(runtimeNode);
  const node24 = findNode24Binary();
  return ok({
    command: 'swarm:preflight',
    machineId: 'cursor-cloud-agent-vm',
    runtimeNode,
    referenceServerRequiredMajor: REFERENCE_SERVER_NODE_MAJOR,
    referenceServerLaunch: launch.status,
    node24Available: node24 !== undefined,
    node24Path: node24 ?? null,
    note:
      launch.status === 'unsupported'
        ? 'A Node 22 launch of a Node 24 reference server is unsupported, not a swarm result.'
        : 'Reference server launch node meets the Node 24 requirement.',
  });
}

export function runBench(argv: string[], repoRoot: string): CommandResult {
  const manifestFlag = flagValue(argv, '--manifest');
  if (manifestFlag === undefined) {
    return fail('missing required input: --manifest');
  }
  const manifestPath = resolveInput(repoRoot, manifestFlag);
  const missing = requireExisting(manifestPath, manifestFlag);
  if (missing) {
    return missing;
  }
  const parsed = readJson(manifestPath);
  if (!isRecord(parsed) || typeof parsed.workload !== 'string' || parsed.workload === '') {
    return fail('bench manifest is missing workload');
  }
  const packetFlag = flagValue(argv, '--packet');
  const packetRel =
    packetFlag ??
    (typeof parsed.runPacket === 'string' && parsed.runPacket !== ''
      ? parsed.runPacket
      : undefined);
  if (packetRel === undefined) {
    return fail('bench has no run packet: not_run');
  }
  const packetDir = resolveInput(repoRoot, packetRel);
  if (!fs.existsSync(packetDir) || !fs.statSync(packetDir).isDirectory()) {
    return fail('bench has no run packet: not_run');
  }
  const missingPacketFile = REQUIRED_PACKET_FILES.find(
    (name) => !fs.existsSync(path.join(packetDir, name)),
  );
  if (missingPacketFile !== undefined) {
    return fail(`bench run packet is missing ${missingPacketFile}: not_run`);
  }
  let packet: Record<string, unknown>;
  try {
    packet = loadRunPacketFromDir(packetDir);
    assertRunPacket(packet);
  } catch (error) {
    const detail =
      error instanceof PacketSchemaError || error instanceof Error
        ? error.message
        : 'invalid packet';
    return fail(`bench run packet is not_run: ${detail}`);
  }
  const machineId =
    typeof packet.machineId === 'string' && packet.machineId !== ''
      ? packet.machineId
      : typeof parsed.machineId === 'string' && parsed.machineId !== ''
        ? parsed.machineId
        : 'cursor-cloud-agent-vm';
  return ok({
    command: 'swarm:bench',
    workload: parsed.workload,
    machineId,
    runPacket: packetRel,
    status: 'measured',
  });
}

function isEmptyRecord(value: unknown): boolean {
  return isRecord(value) && Object.keys(value).length === 0;
}

function readPacketJson(filePath: string, label: string): unknown {
  const text = fs.readFileSync(filePath, 'utf8').trim();
  if (text === '') {
    throw new Error(`${label} is empty`);
  }
  const parsed = JSON.parse(text) as unknown;
  if (isEmptyRecord(parsed)) {
    throw new Error(`${label} is empty`);
  }
  return parsed;
}

function readPacketJsonl(filePath: string, label: string): unknown[] {
  const text = fs.readFileSync(filePath, 'utf8').trim();
  if (text === '') {
    throw new Error(`${label} is empty`);
  }
  const rows = text.split('\n').flatMap((line) => {
    const trimmed = line.trim();
    if (trimmed === '') {
      return [];
    }
    return [JSON.parse(trimmed) as unknown];
  });
  if (rows.length === 0 || rows.every((row) => isEmptyRecord(row))) {
    throw new Error(`${label} is empty`);
  }
  return rows;
}

function loadRunPacketFromDir(packetDir: string): Record<string, unknown> {
  const files: Record<string, boolean> = {};
  const loaded: Record<string, unknown> = {};
  for (const name of REQUIRED_PACKET_FILES) {
    const abs = path.join(packetDir, name);
    files[name] = true;
    loaded[name] = name.endsWith('.jsonl') ? readPacketJsonl(abs, name) : readPacketJson(abs, name);
  }
  const manifest = isRecord(loaded['manifest.json']) ? loaded['manifest.json'] : {};
  const provenance = isRecord(loaded['provenance.json']) ? loaded['provenance.json'] : {};
  const metrics = loaded['metrics.json'];
  const transcript = Array.isArray(loaded['mcp-transcript.jsonl'])
    ? loaded['mcp-transcript.jsonl']
    : [];
  return {
    runId: typeof manifest.runId === 'string' ? manifest.runId : path.basename(packetDir),
    machineId:
      typeof manifest.machineId === 'string'
        ? manifest.machineId
        : typeof provenance.machineId === 'string'
          ? provenance.machineId
          : '',
    kind: typeof manifest.kind === 'string' ? manifest.kind : '',
    label: typeof manifest.label === 'string' ? manifest.label : undefined,
    files,
    mcpTranscript: transcript,
    metrics,
    provenance,
    series: manifest.series,
    witness: manifest.witness ?? null,
  };
}

export function runDiscover(argv: string[], repoRoot: string): CommandResult {
  const seedText = flagValue(argv, '--seed');
  const budgetText = flagValue(argv, '--budget');
  const targetFlag = flagValue(argv, '--target');
  if (seedText === undefined) {
    return fail('missing required input: --seed');
  }
  if (budgetText === undefined) {
    return fail('missing required input: --budget');
  }
  if (targetFlag === undefined) {
    return fail('missing required input: --target');
  }
  const seed = Number(seedText);
  const budget = Number(budgetText);
  if (!Number.isInteger(seed) || !Number.isInteger(budget) || budget <= 0) {
    return fail('discover seed and budget must be positive integers');
  }
  const confirmationText = flagValue(argv, '--confirmation-seed');
  if (confirmationText !== undefined && Number(confirmationText) === seed) {
    return fail('discovery seed reused as confirmation seed');
  }
  const targetPath = resolveInput(repoRoot, targetFlag);
  const missing = requireExisting(targetPath, targetFlag);
  if (missing) {
    return missing;
  }
  const parsed = readJson(targetPath);
  if (!isRecord(parsed) || !Array.isArray(parsed.trace) || typeof parsed.model !== 'string') {
    return fail('discover target is missing trace or model');
  }
  const trace: ExplorerStep[] = parsed.trace.flatMap((item) => {
    if (typeof item === 'string') {
      return [{ op: item as ExplorerOp }];
    }
    if (isRecord(item) && typeof item.op === 'string') {
      return [{ op: item.op as ExplorerOp }];
    }
    return [];
  });
  if (trace.length === 0) {
    return fail('discover target trace is empty');
  }
  const simulated = simulateProtocolTrace(trace, parsed.model as ClientSemanticsModel);
  return ok({
    command: 'swarm:discover',
    seed,
    budget,
    kind: 'simulation',
    label: 'simulation',
    source: 'simulateProtocolTrace',
    violated: simulated.violated,
  });
}

function parseExplorerTrace(value: unknown): ExplorerStep[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.flatMap((item) => {
    if (typeof item === 'string') {
      return [{ op: item as ExplorerOp }];
    }
    if (isRecord(item) && typeof item.op === 'string') {
      const step: ExplorerStep = { op: item.op as ExplorerOp };
      if (typeof item.toolName === 'string') {
        step.toolName = item.toolName;
      }
      if (item.targetRequestIndex === 'oldest' || item.targetRequestIndex === 'newest') {
        step.targetRequestIndex = item.targetRequestIndex;
      }
      return [step];
    }
    return [];
  });
}

function parseScheduleSteps(value: unknown): ScheduleStep[] {
  if (!Array.isArray(value)) {
    return [];
  }
  const steps: ScheduleStep[] = [];
  for (const item of value) {
    if (!isRecord(item) || typeof item.op !== 'string') {
      continue;
    }
    if (item.op === 'note' && typeof item.text === 'string') {
      steps.push({ op: 'note', text: item.text });
      continue;
    }
    if ((item.op === 'wait' || item.op === 'signal') && typeof item.barrier === 'string') {
      steps.push({ op: item.op, barrier: item.barrier });
    }
  }
  return steps;
}

function explorerFingerprint(outcome: { violated: boolean; failureClass: string | null }): string {
  return outcome.violated && outcome.failureClass ? outcome.failureClass : 'none';
}

export async function runReplay(argv: string[], repoRoot: string): Promise<CommandResult> {
  const scheduleFlag = flagValue(argv, '--schedule') ?? flagValue(argv, '--witness');
  if (scheduleFlag === undefined) {
    return fail('missing required input: --schedule');
  }
  const schedulePath = resolveInput(repoRoot, scheduleFlag);
  const missing = requireExisting(schedulePath, scheduleFlag);
  if (missing) {
    return missing;
  }
  const parsed = readJson(schedulePath);
  if (!isRecord(parsed)) {
    return fail('replay input is not an object');
  }
  const fingerprint = typeof parsed.fingerprint === 'string' ? parsed.fingerprint : undefined;
  if (fingerprint === undefined || fingerprint === '') {
    return fail('replay is missing a failure fingerprint');
  }

  let observed: string | undefined;
  let source: 'simulateProtocolTrace' | 'replaySchedule' | undefined;
  const trace = parseExplorerTrace(parsed.trace ?? parsed.steps);
  if (typeof parsed.model === 'string' && parsed.model !== '' && trace.length > 0) {
    const outcome = simulateProtocolTrace(trace, parsed.model as ClientSemanticsModel);
    observed = explorerFingerprint(outcome);
    source = 'simulateProtocolTrace';
  } else {
    const steps = parseScheduleSteps(parsed.steps);
    const executable = steps.some((step) => step.op === 'wait' || step.op === 'signal');
    if (!executable) {
      return fail('replay did not execute a saved schedule');
    }
    const schedule: RecordedSchedule = {
      seed: typeof parsed.seed === 'number' ? parsed.seed : 0,
      scenario: typeof parsed.scenario === 'string' ? parsed.scenario : 'swarm-replay',
      client: typeof parsed.client === 'string' ? parsed.client : 'swarm',
      steps,
      startedAt:
        typeof parsed.startedAt === 'string' ? parsed.startedAt : new Date(0).toISOString(),
    };
    const result = await replaySchedule(schedule, new BarrierSet(), { stepTimeoutMs: 50 });
    observed = result.ok
      ? 'schedule:ok'
      : `schedule:timeout:${result.timedOutBarrier ?? 'unknown'}`;
    source = 'replaySchedule';
  }

  if (source === undefined || observed === undefined) {
    return fail('replay did not execute a saved schedule');
  }
  const status = observed === fingerprint ? 'replayed' : 'drifted';
  return ok({
    command: 'swarm:replay',
    executed: true,
    source,
    expectedFingerprint: fingerprint,
    observedFingerprint: observed,
    status,
  });
}

function loadComparePacket(
  repoRoot: string,
  flag: string,
  argv: string[],
): ComparePacket | CommandResult {
  const value = flagValue(argv, flag);
  if (value === undefined) {
    return fail(`missing required input: ${flag}`);
  }
  const filePath = resolveInput(repoRoot, value);
  const missing = requireExisting(filePath, value);
  if (missing) {
    return missing;
  }
  const parsed = readJson(filePath);
  if (!isRecord(parsed)) {
    return fail(`${flag} packet is not an object`);
  }
  return parsed as ComparePacket;
}

export function runCompare(argv: string[], repoRoot: string): CommandResult {
  const baseline = loadComparePacket(repoRoot, '--baseline', argv);
  if (isCommandResult(baseline)) {
    return baseline;
  }
  const candidate = loadComparePacket(repoRoot, '--candidate', argv);
  if (isCommandResult(candidate)) {
    return candidate;
  }
  const report = comparePackets(baseline, candidate);
  return ok({
    command: 'swarm:compare',
    contractChanges: report.contractChanges,
    newFailures: report.newFailures,
    resourceChange: report.resourceChange,
    throughputChange: report.throughputChange,
    previousFailureStillReproduces: report.previousFailureStillReproduces,
  });
}

function loadClaims(repoRoot: string): Record<string, unknown> | CommandResult {
  const claimsRel = 'reports/swarm-study/claims.json';
  const claimsPath = path.join(repoRoot, claimsRel);
  const missing = requireExisting(claimsPath, claimsRel);
  if (missing) {
    return missing;
  }
  const parsed = readJson(claimsPath);
  if (!isRecord(parsed) || !isRecord(parsed.claims)) {
    return fail('claims.json is missing a claims object');
  }
  return parsed.claims;
}

function verifiedFinding(claims: Record<string, unknown>): string {
  const supported = Object.values(claims).some(
    (row) => isRecord(row) && row.status === 'supported',
  );
  return supported ? 'verified finding' : 'awaiting measurement';
}

export function runReport(argv: string[], repoRoot: string): CommandResult {
  void argv;
  const claims = loadClaims(repoRoot);
  if (isCommandResult(claims)) {
    return claims;
  }
  return ok({
    command: 'swarm:report',
    finding: verifiedFinding(claims),
  });
}

export function runInvestigate(argv: string[], repoRoot: string): CommandResult {
  void argv;
  const claims = loadClaims(repoRoot);
  if (isCommandResult(claims)) {
    return claims;
  }
  const protocolMissing = requireExisting(
    path.join(repoRoot, 'docs/engineering/swarm-study/PROTOCOL.md'),
    'docs/engineering/swarm-study/PROTOCOL.md',
  );
  if (protocolMissing) {
    return protocolMissing;
  }
  return ok({
    command: 'swarm:investigate',
    firstScreen: verifiedFinding(claims),
  });
}

export function writeCommandResult(result: CommandResult): number {
  if (result.stdout) {
    process.stdout.write(result.stdout);
  }
  if (result.stderr) {
    process.stderr.write(result.stderr);
  }
  return result.exitCode;
}
