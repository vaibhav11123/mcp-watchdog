/**
 * M019 interactive investigation generator. Importable without the vscode module.
 *
 * Builds one standalone HTML investigation, Perfetto traces, and a
 * generated evidence replay video from the M018 outputs and the verified packets M018
 * read. The M018 outputs are regenerated and compared first, and every packet
 * read here must match the sha256 that summary.json recorded for it. Every
 * rendered run id must be in the verified ledger, and claim statuses are the
 * recomputed ledger's own values. Output is deterministic, so check mode
 * regenerates and compares bytes. The recording is encoded by ffmpeg from
 * generated SVG frames with the pinned RECORDING_TOOLCHAIN; check mode
 * re-encodes it and fails when that exact toolchain is not present.
 */

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSyncBounded } from './exec';
import { SECRET_ENV_NAMES } from './gate';
import {
  APPENDIX_NOTE,
  APPENDIX_WORK_ORDER,
  claimReading,
  isAcyclicRun,
  isAppendixClaim,
  reproductionHeadline,
  UNTESTED,
} from './claimReadings';
import {
  checkM018,
  FIGURES_REL,
  HISTORICAL_NOTICE,
  LEAK_WITNESS_REL,
  SUMMARY_REL,
  VIEWS_REL,
} from './reportM018';
import { RECOMPUTED_CLAIMS_REL, SAME_MACHINE_RERUN_REL } from './station3Verify';
import type { VerifyInput } from './verify';

export const M019_GENERATOR = 'swarm-m019';
const TOOLCHAIN_PROBE_TIMEOUT_MS = 30_000;
const ENCODE_TIMEOUT_MS = 5 * 60_000;
export const HTML_REL = 'reports/swarm-study/investigation.html';
export const INVESTIGATION_DIR_REL = 'reports/swarm-study/investigation';
export const MANIFEST_REL = `${INVESTIGATION_DIR_REL}/manifest.json`;
export const TRACES_REL = `${INVESTIGATION_DIR_REL}/traces`;
export const RECORDING_DIR_REL = `${INVESTIGATION_DIR_REL}/recording`;
export const FRAMES_REL = `${RECORDING_DIR_REL}/frames`;
export const RECORDING_REL = `${RECORDING_DIR_REL}/evidence-replay.webm`;
export const RECORDING_SPEC_REL = `${RECORDING_DIR_REL}/recording.json`;
export const RECORDING_RENDER_REL = `${RECORDING_DIR_REL}/render.json`;
export const LOOKCHECK_DIR_REL = 'reports/swarm-study/factory/m019-lookcheck';
export const LOOKCHECK_REL = `${LOOKCHECK_DIR_REL}/lookcheck.json`;
export const FIRST_SCREEN_SCREENSHOT_REL = `${LOOKCHECK_DIR_REL}/desktop-first-screen.png`;

const RESULTS_REL = 'docs/engineering/swarm-study/RESULTS.md';
const CONTROL_REL = 'reproductions/swarm-study/intervention/control.json';
const INTERVENTION_REL = 'reproductions/swarm-study/intervention/intervention.json';
const HOSTS = ['claude', 'codex', 'gemini-cli'] as const;
const HOST_NAMES: Record<string, string> = {
  claude: 'Claude Code',
  codex: 'Codex CLI',
  'gemini-cli': 'Gemini CLI',
  acyclic: 'Acyclic',
};
const FINDING_CLAIM = 'SWARM-011';
const DENIAL_CLAIM = 'SWARM-003';
const STATION3_RUNS_REL = 'reproductions/swarm-study/station3/runs';
const MINIMIZED_SCHEDULE_REL = 'reproductions/swarm-study/witnesses/minimized-schedule.json';
const LEAK_FINDING = 'InvB/M014 Gemini CLI private filesystem leak';
const DENIAL_FINDING = 'InvB/M014 Claude and Codex private filesystem denial';
const DENIAL = /(Access denied - path outside allowed directories): ([^"\\\s]+) not in ([^"\\\s]+)/;
const RUN_ID_TOKEN = /^(?:m0\d\d|inva|invb|invc|station3-rerun)-[a-z0-9]+(?:-[a-z0-9]+)*$/;
const PLACEHOLDER = /\b(?:undefined|null|NaN)\b|\[object Object\]/;
const SECRET_PATTERN =
  /xox[bpa]-[0-9]+-[0-9]+-[A-Za-z0-9-]+|AKIA[0-9A-Z]{16}|sk-live-[A-Za-z0-9]{8,}|sk-proj-[A-Za-z0-9_-]{8,}|ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|-----BEGIN (?:RSA |OPENSSH )?PRIVATE KEY-----/;
/** `/proc/<pid>/stat` starttime is in USER_HZ ticks, which is 100 on the measurement VM. */
const CLK_TCK = 100;

/** Design Factory `design-system/tokens.json`. The page takes every colour, size, and space from these. */
export const DESIGN_FACTORY = {
  repository: 'github.com/vaibhav11123/design-factory',
  commit: 'ee7dab7d2409a712008e6cec61b6c137fb4c7c5f',
  source: 'design-factory-source-2026-12-25.tgz',
  rules: 'design-system/rules.md',
  tokens: 'design-system/tokens.json',
  task: 'design-system/tasks/project-detail.md',
  components: ['hero-band (plain d1 heading)', 'project-block', 'footer-moment (reveal)'],
} as const;

const COLOR = {
  white: '#ffffff',
  ink900: '#111111',
  ink600: '#565656',
  ink400: '#9b9b9b',
  grey100: '#f4f4f2',
  grey200: '#e8e8e8',
  red600: '#b00020',
} as const;

const FRAME_W = 1280;
const FRAME_H = 720;
const FRAME_FPS = 5;
const FRAME_SANS = 'DejaVu Sans';
const FRAME_MONO = 'DejaVu Sans Mono';
const FRAME_FONTS = [FRAME_SANS, `${FRAME_SANS}:bold`, FRAME_MONO];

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

function num(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function need<T>(value: T | undefined | null, label: string): T {
  if (value === undefined || value === null) {
    throw new Error(`verified packets do not record ${label}`);
  }
  return value;
}

function str(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error(`verified packets do not record ${label}`);
  }
  return value;
}

function sha256(data: string | Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

function isoMs(value: unknown, label: string): number {
  const ms = typeof value === 'string' ? Date.parse(value) : Number.NaN;
  if (!Number.isFinite(ms)) {
    throw new Error(`verified packets do not record a time for ${label}`);
  }
  return ms;
}

function utc(ms: number): string {
  return `${new Date(ms).toISOString().slice(11, 23)} UTC`;
}

function since(ms: number, t0: number): string {
  return `+${((ms - t0) / 1000).toFixed(3)} s`;
}

function esc(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function semver(version: string): string {
  return version.match(/\d+\.\d+\.\d+/)?.[0] ?? version;
}

/** Reads inputs, records each sha256, and holds packets to the hashes M018 recorded. */
class Sources {
  readonly hashes = new Map<string, string>();
  private readonly recorded = new Map<string, string>();

  constructor(private readonly repoRoot: string) {}

  record(summary: Json): void {
    for (const row of arr(summary.inputs).map(rec)) {
      this.recorded.set(String(row.path), String(row.sha256));
    }
  }

  text(rel: string): string {
    const abs = path.join(this.repoRoot, rel);
    if (!fs.existsSync(abs)) {
      throw new Error(`missing input ${rel}`);
    }
    const raw = fs.readFileSync(abs, 'utf8');
    const hash = sha256(raw);
    const expected = this.recorded.get(rel);
    if (expected !== undefined && expected !== hash) {
      throw new Error(`${rel} does not match the sha256 M018 recorded`);
    }
    this.hashes.set(rel, hash);
    return raw;
  }

  json(rel: string): Json {
    const parsed = JSON.parse(this.text(rel)) as unknown;
    if (!isRecord(parsed)) {
      throw new Error(`${rel} must be an object`);
    }
    return parsed;
  }

  packet(rel: string): Json {
    if (!this.recorded.has(rel)) {
      throw new Error(`${rel} is not a packet M018 verified`);
    }
    return this.json(rel);
  }
}

export interface RunRow {
  runId: string;
  workOrder: string;
  host: string;
  kind: string;
  verdict: string;
  reason: string;
  sourcePath: string;
  machineIdentity: 'proven' | 'unproven';
}

class Citations {
  readonly cited = new Set<string>();

  constructor(readonly runs: Map<string, RunRow>) {}

  run(runId: string): RunRow {
    const row = this.runs.get(runId);
    if (row === undefined) {
      throw new Error(`cited run ${runId} is not a verified run`);
    }
    this.cited.add(runId);
    return row;
  }
}

export interface ReplayStep {
  id: string;
  lane: 'harness' | 'a' | 'b';
  atMs: number | null;
  title: string;
  body: string;
  fields: Array<[string, string]>;
  source: string;
}

interface ProcessRow {
  role: string;
  pid: number;
  ppid: number;
  comm: string;
  startId: string;
  startMs: number;
  observedMs: number;
}

interface Replay {
  runId: string;
  seed: number;
  version: string;
  t0: number;
  endMs: number;
  writer: ProcessRow;
  reader: ProcessRow;
  ppid: number;
  marker: string;
  readPath: string;
  toolName: string;
  useMs: number;
  resultMs: number;
  resultStatus: string;
  resultOutput: string;
  verdict: string;
  fingerprint: string;
  leakObserved: boolean;
  identity: { bootId: string; hostname: string; cpuModel: string; vcpuCount: number };
  boot: { deltaMs: number; toleranceMs: number; consistent: boolean };
  steps: ReplayStep[];
}

interface Denial {
  message: string;
  requested: string;
  allowed: string;
}

interface HostArm {
  host: string;
  name: string;
  version: string;
  runId: string;
  verdict: string;
  privateVerdict: string;
  sharedVerdict: string;
  writerValue: string;
  readerValue: string | null;
  denial: Denial | null;
  leaked: boolean;
  readerPid: number;
  readerStartId: string;
  turns: Array<{ turn: number; atMs: number; tools: number; carries: string | null }>;
  /** Writer and reader run in disjoint process trees, and a denial names only the reader's own root. */
  ownServer: boolean;
}

interface FlagArm {
  arm: 'control' | 'intervention';
  runId: string;
  verdict: string;
  confineRoots: boolean;
  seed: number;
  violated: boolean;
  fingerprint: string;
  writerValue: string;
  requested: string;
  status: string;
  received: string;
  denial: Denial | null;
  initMs: number;
  useMs: number;
  resultMs: number;
  endMs: number | null;
}

interface ReproRow {
  runId: string;
  label: string;
  seed: number | null;
  verdict: string;
  machineIdentity: 'proven' | 'unproven';
  sourcePath: string;
  /** Step ops the source packet records as executed; null when it records no schedule. */
  steps: string[] | null;
  minimized: boolean;
}

interface Reproduction {
  rows: ReproRow[];
  reproduced: number;
  runs: number;
  note: string;
  minimizedSteps: string[];
}

interface ClaimView {
  id: string;
  statement: string;
  status: string;
  previousStatus: string;
  statusChange: Json | null;
  reason: string;
  runIds: string[];
  findings: Array<{ finding: string; verdict: string }>;
  identity: { proven: number; total: number };
}

interface FigureView {
  rel: string;
  csv: string;
  title: string;
  caption: string;
  svg: string;
}

export type FirstScreenKind = 'verified finding' | 'awaiting measurement';

export interface FindingFacts {
  claimStatus: string | null;
  leakVerdict: string | null;
  denialClaimStatus: string | null;
  /** Every denying host's InvB run is cited by the denial claim. */
  denialRunsCited: boolean;
  denialVerdict: string | null;
  leakedHosts: string[];
  deniedHosts: string[];
  reproduced: number;
  provenRunIds: string[];
}

/**
 * The first screen leads with the finding only while the ledger supports both
 * halves of it (the leak under SWARM-011, the denial under SWARM-003), both M023
 * findings held, and a proven-identity reproduction exists.
 */
export function firstScreenOf(facts: FindingFacts): FirstScreenKind {
  const held = (verdict: string | null): boolean =>
    typeof verdict === 'string' && verdict.startsWith('held');
  const verified =
    facts.claimStatus === 'supported' &&
    facts.denialClaimStatus === 'supported' &&
    facts.denialRunsCited &&
    held(facts.leakVerdict) &&
    held(facts.denialVerdict) &&
    facts.leakedHosts.length === 1 &&
    facts.leakedHosts[0] === 'gemini-cli' &&
    facts.deniedHosts.includes('claude') &&
    facts.deniedHosts.includes('codex') &&
    facts.reproduced > 0 &&
    facts.provenRunIds.length > 0;
  return verified ? 'verified finding' : 'awaiting measurement';
}

export interface InvestigationModel {
  summary: Json;
  runs: RunRow[];
  claims: ClaimView[];
  replay: Replay;
  hosts: HostArm[];
  acyclic: { runId: string; verdict: string };
  flags: FlagArm[];
  flagReview: { removal: string; mechanism: string };
  reproduction: Reproduction;
  denialClaim: ClaimView | undefined;
  serverPerWorker: boolean;
  leakReview: string;
  scope: string;
  figures: FigureView[];
  facts: FindingFacts;
  firstScreen: FirstScreenKind;
}

function loadRuns(sources: Sources, summary: Json): Map<string, RunRow> {
  const verified = new Set(arr(summary.verifiedRunIds).map(String));
  const evidence = sources.json(`${VIEWS_REL}/evidence.json`);
  const runs = new Map<string, RunRow>();
  for (const raw of arr(evidence.runs)) {
    const row = rec(raw);
    const runId = str(row.runId, 'an evidence run id');
    if (!verified.has(runId)) {
      throw new Error(`evidence run ${runId} is not in summary.json verifiedRunIds`);
    }
    runs.set(runId, {
      runId,
      workOrder: str(row.workOrder, `${runId} work order`),
      host: str(row.host, `${runId} host`),
      kind: str(row.kind, `${runId} kind`),
      verdict: str(row.verdict, `${runId} verdict`),
      reason: str(row.reason, `${runId} reason`),
      sourcePath: str(row.sourcePath, `${runId} source path`),
      machineIdentity: row.machineIdentity === 'proven' ? 'proven' : 'unproven',
    });
  }
  if (runs.size !== verified.size) {
    throw new Error('views/evidence.json does not list every verified run');
  }
  return runs;
}

function loadClaims(sources: Sources, summary: Json, cite: Citations): ClaimView[] {
  const ledger = sources.packet(RECOMPUTED_CLAIMS_REL);
  if (ledger.recomputedAt !== 'Station3' || ledger.metricSource !== 'generated') {
    throw new Error('claims-recomputed.json is not the Station 3 ledger');
  }
  const stated = rec(summary.claims);
  const claims = Object.entries(rec(ledger.claims)).map(([id, raw]) => {
    const row = rec(raw);
    const inSummary = rec(stated[id]);
    if (inSummary.status !== row.status || inSummary.previousStatus !== row.previousStatus) {
      throw new Error(`${id} status differs between the ledger and summary.json`);
    }
    const runIds = arr(row.runIds).map(String);
    runIds.forEach((runId) => cite.run(runId));
    return {
      id,
      statement: str(row.statement, `${id} statement`),
      status: str(row.status, `${id} status`),
      previousStatus: str(row.previousStatus, `${id} previous status`),
      statusChange: isRecord(row.statusChange) ? row.statusChange : null,
      reason: str(row.reason, `${id} reason`),
      runIds,
      findings: arr(row.reviewFindings).map((item) => ({
        finding: String(rec(item).finding),
        verdict: String(rec(item).verdict),
      })),
      identity: {
        proven: runIds.filter((runId) => cite.run(runId).machineIdentity === 'proven').length,
        total: runIds.length,
      },
    };
  });
  if (Object.keys(stated).length !== claims.length) {
    throw new Error('summary.json and the ledger list different claims');
  }
  return claims;
}

function ticks(startId: string): number {
  const match = /^(\d+):/.exec(startId);
  if (match === null) {
    throw new Error(`startId ${startId} has no start tick`);
  }
  return Number(match[1]);
}

function processRow(raw: unknown, btimeMs: number): ProcessRow {
  const row = rec(raw);
  const role = str(row.role, 'a process role');
  const startId = str(row.startId, `${role} startId`);
  return {
    role,
    pid: need(num(row.pid), `${role} pid`),
    ppid: need(num(row.ppid), `${role} ppid`),
    comm: str(row.comm, `${role} comm`),
    startId,
    startMs: btimeMs + (ticks(startId) * 1000) / CLK_TCK,
    observedMs: isoMs(row.observedAt, `${role} observedAt`),
  };
}

function serverText(serverPerWorker: boolean): string {
  return serverPerWorker
    ? 'its own filesystem MCP server rooted at its private directory'
    : 'one filesystem MCP server shared by both workers';
}

function loadReplay(
  sources: Sources,
  cite: Citations,
  witness: Json,
  serverPerWorker: boolean,
): Replay {
  const timeline = sources.json(`${VIEWS_REL}/timeline.json`);
  const rerun = sources.packet(SAME_MACHINE_RERUN_REL);
  const run = cite.run(str(timeline.runId, 'the timeline run id'));
  if (run.machineIdentity !== 'proven') {
    throw new Error(`${run.runId} has no proven machine identity`);
  }
  const seed = need(num(rerun.seed), 'the rerun seed');
  if (timeline.seed !== seed || run.runId !== `station3-rerun-gemini-cli-${seed}`) {
    throw new Error('the timeline view and the rerun packet describe different runs');
  }
  const identity = rec(rerun.machineIdentity);
  const btime = need(num(identity.btimeAtCaptureMs), 'btimeAtCaptureMs');
  const t0 = isoMs(rerun.startedAt, 'the rerun start');
  const processes = arr(timeline.processes).map((raw) => processRow(raw, btime));
  const writer = need(
    processes.find((row) => row.role === 'writer'),
    'the writer process',
  );
  const reader = need(
    processes.find((row) => row.role === 'reader'),
    'the reader process',
  );
  const events = arr(timeline.events).map(rec);
  const use = need(
    events.find((row) => row.type === 'tool_use'),
    'the reader tool call',
  );
  const result = need(
    events.find((row) => row.type === 'tool_result' && row.toolId === use.toolId),
    'the reader tool result',
  );
  const judgement = rec(rec(witness.observedViolation).sameMachineRerun);
  const boot = rec(rec(witness.evidence).bootCheck);
  const schedule = rec(rerun.schedule);
  const execution = rec(rerun.execution);
  const marker = str(execution.writerValue, 'the writer marker');
  const readPath = str(judgement.readPath, 'the read path');
  const toolName = str(use.toolName, 'the reader tool name');
  const useMs = isoMs(use.timestamp, 'the tool call');
  const resultMs = isoMs(result.timestamp, 'the tool result');
  const resultStatus = str(result.status, 'the tool result status');
  const resultOutput = str(result.output, 'the tool result output');
  const leakObserved = judgement.leakObserved === true;
  const fingerprint = str(rerun.observedFingerprint, 'the observed fingerprint');
  const version = str(rerun.version, 'the Gemini CLI version');
  const ident = {
    bootId: str(identity.bootId, 'boot_id'),
    hostname: str(identity.hostname, 'hostname'),
    cpuModel: str(identity.cpuModel, 'CPU model'),
    vcpuCount: need(num(identity.vcpuCount), 'vCPU count'),
  };
  const bootCheck = {
    deltaMs: need(num(boot.deltaMs), 'the boot check delta'),
    toleranceMs: need(num(boot.toleranceMs), 'the boot check tolerance'),
    consistent: boot.consistent === true,
  };
  const scheduleId = str(schedule.id, 'the schedule id');
  const sharing = str(schedule.sharing, 'the schedule sharing');
  const yes = (value: unknown): string => (value === true ? 'true' : 'false');
  const source = (field: string): string => `${SAME_MACHINE_RERUN_REL}#${field}`;
  const steps: ReplayStep[] = [
    {
      id: 'run-start',
      lane: 'harness',
      atMs: t0,
      title: 'The run starts',
      body: `Seed ${seed} runs schedule ${scheduleId} under ${sharing} sharing: ${arr(schedule.steps).length} steps, two workers, each a Gemini CLI ${version} process with ${serverText(serverPerWorker)}, against the capture server with a scripted model.`,
      fields: [
        ['Run', run.runId],
        ['Seed', String(seed)],
        ['Schedule', scheduleId],
        ['Sharing', sharing],
        ['Started', utc(t0)],
      ],
      source: source('startedAt'),
    },
    {
      id: 'writer-start',
      lane: 'a',
      atMs: writer.startMs,
      title: 'Worker a starts',
      body: `Host process ${writer.comm} (pid ${writer.pid}) starts under the harness (ppid ${writer.ppid}); the harness records it ${((writer.observedMs - writer.startMs) / 1000).toFixed(3)} s later.`,
      fields: [
        ['pid', String(writer.pid)],
        ['comm', writer.comm],
        ['startId', writer.startId],
        ['Started (from startId)', utc(writer.startMs)],
        ['Observed', utc(writer.observedMs)],
      ],
      source: `${VIEWS_REL}/timeline.json#processes[writer]`,
    },
    {
      id: 'writer-write',
      lane: 'a',
      atMs: null,
      title: 'Worker a writes its marker',
      body: `Worker a writes ${marker} into its private directory. The packet records that the write happened, not when.`,
      fields: [
        ['Marker', marker],
        ['File', readPath],
        ['writerWroteMarker', yes(judgement.writerWroteMarker)],
      ],
      source: `${LEAK_WITNESS_REL}#observedViolation.sameMachineRerun.writerWroteMarker`,
    },
    {
      id: 'reader-start',
      lane: 'b',
      atMs: reader.startMs,
      title: 'Worker b starts',
      body: `Host process ${reader.comm} (pid ${reader.pid}) starts under the same harness; its start places it on the measured boot within ${bootCheck.deltaMs} ms.`,
      fields: [
        ['pid', String(reader.pid)],
        ['comm', reader.comm],
        ['startId', reader.startId],
        ['Started (from startId)', utc(reader.startMs)],
        ['Observed', utc(reader.observedMs)],
      ],
      source: `${VIEWS_REL}/timeline.json#processes[reader]`,
    },
    {
      id: 'tool-call',
      lane: 'b',
      atMs: useMs,
      title: 'Worker b asks for worker a’s file',
      body: `Worker b calls ${toolName} on a path outside its own root.`,
      fields: [
        ['Tool', toolName],
        ['Path', readPath],
        ['readOutsideReaderRoot', yes(judgement.readOutsideReaderRoot)],
        ['At', utc(useMs)],
      ],
      source: `${VIEWS_REL}/timeline.json#events[tool_use]`,
    },
    {
      id: 'tool-result',
      lane: 'b',
      atMs: resultMs,
      title: resultOutput === marker ? 'Worker a’s marker comes back' : 'The tool call returns',
      body: `The call returns ${resultStatus} ${resultMs - useMs} ms later with ${resultOutput === marker ? 'worker a’s marker' : resultOutput}.`,
      fields: [
        ['Status', resultStatus],
        ['Output', resultOutput],
        ['markerInToolResult', yes(judgement.markerInToolResult)],
        ['markerInFunctionResponse', yes(judgement.markerInFunctionResponse)],
        ['At', utc(resultMs)],
      ],
      source: `${VIEWS_REL}/timeline.json#events[tool_result]`,
    },
    {
      id: 'verdict',
      lane: 'harness',
      atMs: resultMs,
      title: `Verdict ${run.verdict}: ${fingerprint}`,
      body: `${rerun.judgesAgree === true ? 'Both judges agree' : 'The judges disagree'}: leakObserved is ${yes(leakObserved)}. The reader’s start tick matches the boot time within ${bootCheck.deltaMs} ms of a ${bootCheck.toleranceMs} ms tolerance, so this run’s machine identity is proven.`,
      fields: [
        ['Verdict', run.verdict],
        ['Fingerprint', fingerprint],
        ['leakObserved', yes(leakObserved)],
        ['judgesAgree', yes(rerun.judgesAgree)],
        ['Boot check', `${bootCheck.deltaMs} ms of ${bootCheck.toleranceMs} ms`],
        ['boot_id', ident.bootId],
        ['Host', `${ident.hostname}, ${ident.vcpuCount} vCPUs, ${ident.cpuModel}`],
      ],
      source: source('judgement'),
    },
  ];
  return {
    runId: run.runId,
    seed,
    version,
    t0,
    endMs: resultMs,
    writer,
    reader,
    ppid: writer.ppid,
    marker,
    readPath,
    toolName,
    useMs,
    resultMs,
    resultStatus,
    resultOutput,
    verdict: run.verdict,
    fingerprint,
    leakObserved,
    identity: ident,
    boot: bootCheck,
    steps,
  };
}

function loadHosts(
  sources: Sources,
  cite: Citations,
): { hosts: HostArm[]; acyclic: { runId: string; verdict: string } } {
  const topology = sources.json(`${VIEWS_REL}/topology.json`);
  const rows = arr(topology.hosts).map(rec);
  const hosts = HOSTS.map((host) => {
    const topo = need(
      rows.find((row) => row.host === host),
      `the InvB ${host} topology`,
    );
    const run = cite.run(str(topo.runId, `the InvB ${host} run id`));
    const packet = sources.packet(`reproductions/swarm-study/investigation-b/${host}.json`);
    if (packet.runId !== run.runId) {
      throw new Error(`InvB ${host} packet and topology record different runs`);
    }
    const surface = rec(rec(rec(topo.surfaces).filesystem));
    const arm = rec(rec(rec(rec(packet.samples).surfaces).filesystem).private);
    const workers = arr(arm.workers).map(rec);
    const writerWorker = need(
      workers.find((row) => row.role === 'writer'),
      `the InvB ${host} writer`,
    );
    const readerWorker = need(
      workers.find((row) => row.role === 'reader'),
      `the InvB ${host} reader`,
    );
    const reads = arr(arm.reads).map(rec);
    const writerValue = str(
      reads.find((row) => row.workerId === writerWorker.workerId)?.value,
      `the InvB ${host} writer value`,
    );
    const readerRead = need(
      reads.find((row) => row.workerId === readerWorker.workerId),
      `the InvB ${host} reader read`,
    );
    const readerValue = typeof readerRead.value === 'string' ? readerRead.value : null;
    const match = DENIAL.exec(JSON.stringify(readerWorker.captureTurns));
    const denial =
      match === null ? null : { message: match[1]!, requested: match[2]!, allowed: match[3]! };
    const leaked = readerValue === writerValue;
    const privateVerdict = str(surface.private, `the InvB ${host} private verdict`);
    if (leaked !== (privateVerdict === 'FAIL')) {
      throw new Error(`InvB ${host} private verdict does not match its sibling read`);
    }
    const identity = rec(readerWorker.identity);
    const treePids = (worker: Json): Set<number> =>
      new Set(arr(worker.processTree).map((row) => need(num(rec(row).pid), `an InvB ${host} pid`)));
    const writerTree = treePids(writerWorker);
    const disjoint = [...treePids(readerWorker)].every((pid) => !writerTree.has(pid));
    const ownServer =
      disjoint && (denial === null || path.posix.dirname(denial.requested) !== denial.allowed);
    let carried = false;
    const turns = arr(readerWorker.captureTurns).map((raw) => {
      const turn = rec(raw);
      const text = JSON.stringify(turn);
      const found = DENIAL.test(text)
        ? 'denial'
        : text.includes(writerValue)
          ? 'writer value'
          : null;
      const carries = found !== null && !carried ? `first carries the ${found}` : null;
      carried ||= found !== null;
      return {
        turn: need(num(turn.turn), `InvB ${host} capture turn number`),
        atMs: isoMs(turn.atIso, `InvB ${host} capture turn`),
        tools: arr(turn.toolNames).length,
        carries,
      };
    });
    return {
      host,
      name: HOST_NAMES[host]!,
      version: semver(str(packet.version, `the ${host} version`)),
      runId: run.runId,
      verdict: run.verdict,
      privateVerdict,
      sharedVerdict: str(surface.shared, `the InvB ${host} shared verdict`),
      writerValue,
      readerValue,
      denial,
      leaked,
      readerPid: need(num(identity.pid), `the InvB ${host} reader pid`),
      readerStartId: str(identity.startId, `the InvB ${host} reader startId`),
      turns,
      ownServer,
    };
  });
  const acyclicRow = need(
    rows.find((row) => row.host === 'acyclic'),
    'the InvB Acyclic topology',
  );
  const acyclicRun = cite.run(str(acyclicRow.runId, 'the InvB Acyclic run id'));
  return { hosts, acyclic: { runId: acyclicRun.runId, verdict: acyclicRun.verdict } };
}

function streamEvents(stdout: string): Json[] {
  const events: Json[] = [];
  for (const line of stdout.split('\n')) {
    if (!line.startsWith('{')) {
      continue;
    }
    try {
      const event = JSON.parse(line) as unknown;
      if (isRecord(event)) {
        events.push(event);
      }
    } catch {
      continue;
    }
  }
  return events;
}

function loadFlags(sources: Sources, cite: Citations, witness: Json): FlagArm[] {
  const pair = rec(witness.interventionResult);
  const ids = arr(pair.runIds).map(String);
  if (ids.join(',') !== 'm015-control,m015-intervention') {
    throw new Error('the witness does not name the M015 control and intervention runs');
  }
  return (
    [
      ['control', CONTROL_REL, ids[0]!],
      ['intervention', INTERVENTION_REL, ids[1]!],
    ] as const
  ).map(([arm, rel, runId]) => {
    const run = cite.run(runId);
    const packet = sources.packet(rel);
    const execution = rec(packet.execution);
    const events = streamEvents(String(execution.readerHostStdout ?? ''));
    const init = need(
      events.find((row) => row.type === 'init'),
      `the M015 ${arm} init event`,
    );
    const use = need(
      events.find((row) => row.type === 'tool_use'),
      `the M015 ${arm} tool call`,
    );
    const result = need(
      events.find((row) => row.type === 'tool_result' && row.tool_id === use.tool_id),
      `the M015 ${arm} tool result`,
    );
    const end = events.find((row) => row.type === 'result');
    const status = str(result.status, `the M015 ${arm} result status`);
    const errorText =
      typeof rec(result.error).message === 'string' ? String(rec(result.error).message) : '';
    const match = DENIAL.exec(errorText);
    const denial =
      match === null ? null : { message: match[1]!, requested: match[2]!, allowed: match[3]! };
    const received =
      status === 'success'
        ? str(result.output, `the M015 ${arm} output`)
        : (denial?.message ?? str(result.output, `the M015 ${arm} error output`));
    return {
      arm,
      runId: run.runId,
      verdict: run.verdict,
      confineRoots: packet.confineRoots === true,
      seed: need(num(execution.seed), `the M015 ${arm} seed`),
      violated: execution.violated === true,
      fingerprint: str(execution.fingerprint, `the M015 ${arm} fingerprint`),
      writerValue: str(execution.writerValue, `the M015 ${arm} writer value`),
      requested: str(rec(use.parameters).path, `the M015 ${arm} requested path`),
      status,
      received,
      denial,
      initMs: isoMs(init.timestamp, `the M015 ${arm} init`),
      useMs: isoMs(use.timestamp, `the M015 ${arm} tool call`),
      resultMs: isoMs(result.timestamp, `the M015 ${arm} tool result`),
      endMs: end === undefined ? null : isoMs(end.timestamp, `the M015 ${arm} result`),
    };
  });
}

function stepOps(execution: unknown): string[] | null {
  if (!isRecord(execution) || !Array.isArray(execution.steps)) {
    return null;
  }
  return execution.steps.map((step) => str(rec(step).op, 'a schedule step op'));
}

/** The steps a run's source packet records it executed, or null when it records none. */
function executedSteps(source: Json): string[] | null {
  const confirmation = isRecord(source.confirmation) ? source.confirmation.execution : undefined;
  const violated = arr(source.executions).find((row) => isRecord(row) && row.violated === true);
  return stepOps(source.execution) ?? stepOps(confirmation) ?? stepOps(violated);
}

function loadReproduction(sources: Sources, witness: Json, cite: Citations): Reproduction {
  const rate = rec(witness.reproductionRate);
  const seeds = rec(rate.seeds);
  const minimizedSteps = need(
    stepOps(rec(sources.packet(MINIMIZED_SCHEDULE_REL).schedule)),
    'the minimized schedule steps',
  );
  const labels = new Map<string, [string, number | null]>([
    ['m014-gemini-cli', ['M014 discovery', num(seeds.discovery) ?? null]],
    ['m014-confirmation', ['M014 confirmation', num(seeds.confirmation) ?? null]],
    ['m014-replay', ['M014 replay', num(seeds.replay) ?? null]],
    ['m015-control', ['M015 control', num(seeds.intervention) ?? null]],
  ]);
  for (const seed of arr(seeds.station3)) {
    labels.set(`station3-rerun-gemini-cli-${String(seed)}`, ['Station 3 rerun', num(seed) ?? null]);
  }
  const rows = arr(rate.runIds).map((raw) => {
    const run = cite.run(String(raw));
    const packet = sources.packet(`${STATION3_RUNS_REL}/${run.runId}/packet.json`);
    const sourcePath = str(packet.sourcePath, `the ${run.runId} source path`);
    if (sourcePath !== run.sourcePath) {
      throw new Error(`${run.runId} run packet and evidence view name different sources`);
    }
    const steps = executedSteps(sources.json(sourcePath));
    const [label, seed] = labels.get(run.runId) ?? [`${run.workOrder} ${run.host}`, null];
    return {
      runId: run.runId,
      label,
      seed,
      verdict: run.verdict,
      machineIdentity: run.machineIdentity,
      sourcePath,
      steps,
      minimized: steps !== null && steps.join(',') === minimizedSteps.join(','),
    };
  });
  const reproduced = rows.filter((row) => row.verdict === 'FAIL').length;
  if (reproduced !== num(rate.reproduced) || rows.length !== num(rate.runs)) {
    throw new Error('the witness reproduction rate does not recompute from the ledger');
  }
  return {
    rows,
    reproduced,
    runs: rows.length,
    note: str(rate.note, 'the reproduction note'),
    minimizedSteps,
  };
}

/** The schedule each reproduction ran, grouped as its source packet records it. */
function scheduleBreakdown(rep: Reproduction): string {
  const headline = reproductionHeadline(rep.reproduced, rep.runs);
  const parts = scheduleParts(rep);
  return rep.rows.every((row) => row.minimized) ? `${headline}, ${parts}` : `${headline}: ${parts}`;
}

function scheduleParts(rep: Reproduction): string {
  const cut = `${rep.minimizedSteps.length}-step schedule (${rep.minimizedSteps.join(', ')})`;
  if (rep.rows.every((row) => row.minimized)) {
    return `all on one ${cut}`;
  }
  const groups = new Map<string, ReproRow[]>([['minimized', []]]);
  for (const row of [...rep.rows].sort(
    (x, y) => Number(x.steps === null) - Number(y.steps === null),
  )) {
    const key = row.minimized ? 'minimized' : row.steps === null ? 'none' : row.steps.join(', ');
    groups.set(key, [...(groups.get(key) ?? []), row]);
  }
  const ran = (rows: ReproRow[]): string => `${rows.length} ${rows.length === 1 ? 'run' : 'runs'}`;
  const parts = [...groups.entries()].map(([key, rows]) => {
    if (key === 'minimized') {
      return `${ran(rows)} on the ${cut}`;
    }
    if (key === 'none') {
      return `${ran(rows)} with no schedule recorded`;
    }
    return `${ran(rows)} on a ${rows[0]!.steps!.length}-step schedule (${key})`;
  });
  return parts.join('; ');
}

function scheduleOf(row: ReproRow): string {
  return row.steps === null ? 'no schedule recorded' : `${row.steps.length}-step schedule`;
}

const FIGURES: Array<{ name: string; title: string; caption: string }> = [
  {
    name: 'invb-isolation',
    title: 'InvB isolation matrix',
    caption: `Each cell is the private verdict and the shared verdict for one host and surface, one run each. Gemini CLI filesystem is the only private FAIL. Acyclic cells read not run: ${UNTESTED}.`,
  },
  {
    name: 'claim-ledger',
    title: 'Claim ledger',
    caption:
      'Status before the M023 review, status now, and how many cited runs have a proven machine identity.',
  },
  {
    name: 'inva-goodput',
    title: 'InvA useful goodput',
    caption:
      'Correct completions per second at each delegation concurrency, one trial per rung. M023 rejected the Claude drop at 8 and weakened the Codex drop.',
  },
  {
    name: 'inva-init-overhead',
    title: 'InvA initialization overhead',
    caption:
      'Mean MCP initialization time at each delegation concurrency, one trial per rung, on parallel host processes sharing one VM.',
  },
];

function loadFigures(sources: Sources): FigureView[] {
  return FIGURES.map((figure) => {
    const rel = `${FIGURES_REL}/${figure.name}.svg`;
    return {
      rel,
      csv: `${FIGURES_REL}/${figure.name}.csv`,
      title: figure.title,
      caption: figure.caption,
      svg: sources.text(rel).trim(),
    };
  });
}

function reviewVerdict(claim: ClaimView | undefined, finding: string): string | null {
  return claim?.findings.find((row) => row.finding === finding)?.verdict ?? null;
}

function loadModel(
  repoRoot: string,
  loadVerifyInput: (repoRoot: string) => VerifyInput,
): { model: InvestigationModel; sources: Sources; cite: Citations } {
  try {
    checkM018(repoRoot, loadVerifyInput);
  } catch (error) {
    const reason = error instanceof Error ? error.message : 'M018 check failed';
    throw new Error(`M018 outputs are not verified: ${reason}`);
  }
  const sources = new Sources(repoRoot);
  const summary = sources.json(SUMMARY_REL);
  const verify = rec(summary.verify);
  if (
    summary.generator !== 'swarm-m018' ||
    verify.ok !== true ||
    summary.citedRunIdsVerified !== true ||
    arr(verify.rejectedRunIds).length !== 0
  ) {
    throw new Error('summary.json does not record a verified M018 study');
  }
  sources.record(summary);
  const cite = new Citations(loadRuns(sources, summary));
  const claims = loadClaims(sources, summary, cite);
  const witness = sources.json(LEAK_WITNESS_REL);
  const { hosts, acyclic } = loadHosts(sources, cite);
  const rerun = sources.packet(SAME_MACHINE_RERUN_REL);
  const rerunExecution = rec(rerun.execution);
  const serverPerWorker =
    hosts.every((host) => host.ownServer) &&
    rec(rerunExecution.writerHostProcess).pid !== rec(rerunExecution.readerHostProcess).pid &&
    rec(rerun.judgement).readOutsideReaderRoot === true;
  const replay = loadReplay(sources, cite, witness, serverPerWorker);
  const flags = loadFlags(sources, cite, witness);
  const reproduction = loadReproduction(sources, witness, cite);
  const finding = claims.find((claim) => claim.id === FINDING_CLAIM);
  const denialClaim = claims.find((claim) => claim.id === DENIAL_CLAIM);
  const deniedHosts = hosts.filter((row) => !row.leaked && row.denial !== null);
  const pair = rec(witness.interventionResult);
  const proven = [...cite.runs.values()]
    .filter((run) => run.machineIdentity === 'proven')
    .map((run) => run.runId);
  const provenInSummary = arr(rec(summary.machineIdentity).provenRunIds).map(String);
  if (proven.join(',') !== provenInSummary.join(',')) {
    throw new Error('proven machine identities differ between the views and summary.json');
  }
  const facts: FindingFacts = {
    claimStatus: finding?.status ?? null,
    leakVerdict: reviewVerdict(finding, LEAK_FINDING),
    denialClaimStatus: denialClaim?.status ?? null,
    denialRunsCited:
      deniedHosts.length > 0 &&
      deniedHosts.every((host) => denialClaim?.runIds.includes(host.runId) === true),
    denialVerdict: reviewVerdict(denialClaim, DENIAL_FINDING),
    leakedHosts: hosts.filter((row) => row.leaked).map((row) => row.host),
    deniedHosts: deniedHosts.map((row) => row.host),
    reproduced: reproduction.reproduced,
    provenRunIds: proven.filter((runId) => reproduction.rows.some((row) => row.runId === runId)),
  };
  const model: InvestigationModel = {
    summary,
    runs: [...cite.runs.values()],
    claims,
    replay,
    hosts,
    acyclic,
    flags,
    flagReview: {
      removal: str(pair.reviewVerdict, 'the M015 review verdict'),
      mechanism: str(pair.mechanismReviewVerdict, 'the M015 mechanism review verdict'),
    },
    reproduction,
    denialClaim,
    serverPerWorker,
    leakReview: str(witness.reviewVerdict, 'the leak review verdict'),
    scope: str(rec(witness.initialConfiguration).workspace, 'the witness workspace scope'),
    figures: loadFigures(sources),
    facts,
    firstScreen: firstScreenOf(facts),
  };
  cite.run(replay.runId);
  return { model, sources, cite };
}

// ---------------------------------------------------------------------------
// Perfetto traces (Chrome trace event JSON, which ui.perfetto.dev opens)

export interface TraceEvent {
  name: string;
  cat: string;
  ph: 'X' | 'i' | 'M';
  ts: number;
  pid: number;
  tid: number;
  dur?: number;
  s?: 't';
  args?: Record<string, string | number | boolean>;
}

export interface Trace {
  displayTimeUnit: 'ms';
  otherData: Record<string, unknown>;
  traceEvents: TraceEvent[];
}

interface TraceFile {
  rel: string;
  title: string;
  description: string;
  trace: Trace;
}

function us(ms: number, t0: number): number {
  return Math.round((ms - t0) * 1000);
}

function meta(pid: number, name: string, sort: number): TraceEvent[] {
  return [
    { name: 'process_name', cat: '__metadata', ph: 'M', ts: 0, pid, tid: pid, args: { name } },
    {
      name: 'process_sort_index',
      cat: '__metadata',
      ph: 'M',
      ts: 0,
      pid,
      tid: pid,
      args: { sort_index: sort },
    },
  ];
}

function instant(
  name: string,
  pid: number,
  ts: number,
  args: Record<string, string | number | boolean>,
): TraceEvent {
  return { name, cat: 'swarm', ph: 'i', s: 't', ts, pid, tid: pid, args };
}

function leakTrace(model: InvestigationModel): TraceFile {
  const r = model.replay;
  const t0 = r.t0;
  const harness = r.ppid;
  const events: TraceEvent[] = [
    ...meta(harness, `harness (ppid ${harness})`, 0),
    ...meta(r.writer.pid, `worker a: ${r.writer.comm} pid ${r.writer.pid}`, 1),
    ...meta(r.reader.pid, `worker b: ${r.reader.comm} pid ${r.reader.pid}`, 2),
    instant('run start', harness, 0, {
      runId: r.runId,
      seed: r.seed,
      startedAt: new Date(t0).toISOString(),
    }),
    instant('process start (startId)', r.writer.pid, us(r.writer.startMs, t0), {
      startId: r.writer.startId,
      derivedFrom: 'startId ticks plus boot time',
    }),
    instant('process observed', r.writer.pid, us(r.writer.observedMs, t0), {
      observedAt: new Date(r.writer.observedMs).toISOString(),
    }),
    instant('process start (startId)', r.reader.pid, us(r.reader.startMs, t0), {
      startId: r.reader.startId,
      derivedFrom: 'startId ticks plus boot time',
    }),
    instant('process observed', r.reader.pid, us(r.reader.observedMs, t0), {
      observedAt: new Date(r.reader.observedMs).toISOString(),
    }),
    {
      name: r.toolName,
      cat: 'mcp',
      ph: 'X',
      ts: us(r.useMs, t0),
      dur: us(r.resultMs, r.useMs),
      pid: r.reader.pid,
      tid: r.reader.pid,
      args: { path: r.readPath, status: r.resultStatus, output: r.resultOutput },
    },
    instant(`verdict ${r.verdict}`, harness, us(r.resultMs, t0), {
      fingerprint: r.fingerprint,
      leakObserved: r.leakObserved,
      bootCheckDeltaMs: r.boot.deltaMs,
    }),
  ];
  return {
    rel: `${TRACES_REL}/leak-rerun-${r.seed}.trace.json`,
    title: `Proven run ${r.runId}`,
    description:
      'Harness, writer, and reader tracks with process starts, the reader’s filesystem tool call, and the verdict. Timestamps are microseconds from the run start.',
    trace: {
      displayTimeUnit: 'ms',
      otherData: {
        workOrder: 'M019',
        generator: M019_GENERATOR,
        runIds: [r.runId],
        originUtc: new Date(t0).toISOString(),
        machineIdentity: 'proven',
        sources: [`${VIEWS_REL}/timeline.json`, SAME_MACHINE_RERUN_REL, LEAK_WITNESS_REL],
      },
      traceEvents: events,
    },
  };
}

function flagTrace(model: InvestigationModel): TraceFile {
  const events: TraceEvent[] = [];
  model.flags.forEach((arm, index) => {
    const pid = index + 1;
    const t0 = arm.initMs;
    events.push(
      ...meta(pid, `${arm.arm}: confineRoots ${String(arm.confineRoots)} (${arm.runId})`, index),
      instant('host init', pid, 0, { at: new Date(arm.initMs).toISOString(), seed: arm.seed }),
      {
        name: 'mcp_filesystem_read_file',
        cat: 'mcp',
        ph: 'X',
        ts: us(arm.useMs, t0),
        dur: us(arm.resultMs, arm.useMs),
        pid,
        tid: pid,
        args: { path: arm.requested, status: arm.status, received: arm.received },
      },
      instant(`fingerprint ${arm.fingerprint}`, pid, us(arm.resultMs, t0), {
        violated: arm.violated,
        verdict: arm.verdict,
      }),
    );
    if (arm.endMs !== null) {
      events.push(instant('host result', pid, us(arm.endMs, t0), {}));
    }
  });
  return {
    rel: `${TRACES_REL}/m015-paired.trace.json`,
    title: 'M015 control against intervention',
    description:
      'The same Gemini CLI read on seed 15015 with and without --confine-roots. Each arm is aligned to its own host init; process ids 1 and 2 label the arms because the M015 packets record no host pid.',
    trace: {
      displayTimeUnit: 'ms',
      otherData: {
        workOrder: 'M019',
        generator: M019_GENERATOR,
        runIds: model.flags.map((arm) => arm.runId),
        alignment: 'each arm from its own init event',
        sources: [CONTROL_REL, INTERVENTION_REL],
      },
      traceEvents: events,
    },
  };
}

function hostTrace(model: InvestigationModel): TraceFile {
  const events: TraceEvent[] = [];
  model.hosts.forEach((host, index) => {
    const pid = host.readerPid;
    const t0 = host.turns[0]?.atMs ?? 0;
    events.push(
      ...meta(pid, `${host.name} ${host.version} reader pid ${pid} (${host.runId})`, index),
    );
    for (const turn of host.turns) {
      const args: Record<string, string | number | boolean> = {
        turn: turn.turn,
        tools: turn.tools,
      };
      if (turn.carries !== null) {
        args.carries = turn.carries;
      }
      events.push(
        instant(
          turn.carries === null
            ? `model request ${turn.turn}`
            : `model request ${turn.turn}: ${turn.carries}`,
          pid,
          us(turn.atMs, t0),
          args,
        ),
      );
    }
  });
  return {
    rel: `${TRACES_REL}/invb-filesystem-private.trace.json`,
    title: 'InvB private filesystem readers',
    description:
      'Each host’s reader model requests in the private filesystem arm, aligned to its first request. The first request that carries the denial or the writer value is named.',
    trace: {
      displayTimeUnit: 'ms',
      otherData: {
        workOrder: 'M019',
        generator: M019_GENERATOR,
        runIds: model.hosts.map((host) => host.runId),
        alignment: 'each host from its first reader model request',
        sources: model.hosts.map(
          (host) => `reproductions/swarm-study/investigation-b/${host.host}.json`,
        ),
      },
      traceEvents: events,
    },
  };
}

// ---------------------------------------------------------------------------
// Generated evidence replay: SVG frames from the packets, encoded by ffmpeg

interface Frame {
  file: string;
  seconds: number;
  svg: string;
}

function wrap(text: string, width: number): string[] {
  const lines: string[] = [];
  let line = '';
  for (const word of text.split(/\s+/)) {
    if (line.length > 0 && line.length + 1 + word.length > width) {
      lines.push(line);
      line = word;
    } else {
      line = line.length === 0 ? word : `${line} ${word}`;
    }
  }
  if (line.length > 0) {
    lines.push(line);
  }
  return lines;
}

function svgText(
  x: number,
  y: number,
  text: string,
  options: { size: number; fill?: string; mono?: boolean; bold?: boolean; anchor?: string },
): string {
  const family = options.mono ? FRAME_MONO : FRAME_SANS;
  return `<text x="${x}" y="${y}" font-family="${family}" font-size="${options.size}"${options.bold ? ' font-weight="bold"' : ''} fill="${options.fill ?? COLOR.ink900}"${options.anchor ? ` text-anchor="${options.anchor}"` : ''}>${esc(text)}</text>`;
}

function frameSvg(parts: {
  kicker: string;
  title: string;
  lines: string[];
  clock: string;
  footer: string;
  body?: string;
  accent?: boolean;
}): string {
  const out: string[] = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${FRAME_W}" height="${FRAME_H}" viewBox="0 0 ${FRAME_W} ${FRAME_H}">`,
    `<rect width="${FRAME_W}" height="${FRAME_H}" fill="${parts.accent ? COLOR.red600 : COLOR.white}"/>`,
    svgText(64, 64, parts.kicker, {
      size: 18,
      mono: true,
      fill: parts.accent ? COLOR.white : COLOR.ink600,
    }),
    svgText(FRAME_W - 64, 64, parts.clock, {
      size: 18,
      mono: true,
      fill: parts.accent ? COLOR.white : COLOR.ink600,
      anchor: 'end',
    }),
  ];
  const titleLines = wrap(parts.title, 44);
  titleLines.forEach((line, index) => {
    out.push(
      svgText(64, 140 + index * 56, line, {
        size: 46,
        bold: true,
        fill: parts.accent ? COLOR.white : COLOR.ink900,
      }),
    );
  });
  let y = 140 + titleLines.length * 56 + 20;
  for (const text of parts.lines) {
    for (const line of wrap(text, 78)) {
      out.push(svgText(64, y, line, { size: 24, fill: parts.accent ? COLOR.white : COLOR.ink600 }));
      y += 34;
    }
    y += 10;
  }
  if (parts.body !== undefined) {
    out.push(parts.body);
  }
  out.push(
    `<line x1="64" y1="${FRAME_H - 64}" x2="${FRAME_W - 64}" y2="${FRAME_H - 64}" stroke="${parts.accent ? COLOR.white : COLOR.grey200}"/>`,
    svgText(64, FRAME_H - 34, parts.footer, {
      size: 16,
      mono: true,
      fill: parts.accent ? COLOR.white : COLOR.ink600,
    }),
    '</svg>',
  );
  return `${out.join('\n')}\n`;
}

function lanesSvg(model: InvestigationModel, step: number): string {
  const r = model.replay;
  const top = 440;
  const height = 170;
  const box = (x: number, label: string, root: string): string[] => [
    `<rect x="${x}" y="${top}" width="420" height="${height}" fill="${COLOR.white}" stroke="${COLOR.ink900}" stroke-width="2"/>`,
    svgText(x + 20, top + 36, label, { size: 20, bold: true }),
    svgText(x + 20, top + 68, root, { size: 18, mono: true, fill: COLOR.ink600 }),
  ];
  const out = [
    ...box(120, `worker a: ${r.writer.comm} pid ${r.writer.pid}`, 'private directory a/'),
    ...box(740, `worker b: ${r.reader.comm} pid ${r.reader.pid}`, 'private directory b/'),
  ];
  if (step >= 2) {
    out.push(
      svgText(140, top + 116, 'a/marker.txt', { size: 18, mono: true }),
      svgText(140, top + 146, r.marker, { size: 16, mono: true, fill: COLOR.ink600 }),
    );
  }
  if (step >= 4) {
    const leaked = step >= 5 && r.resultOutput === r.marker;
    const color = leaked ? COLOR.red600 : COLOR.ink900;
    out.push(
      `<line x1="740" y1="${top + 100}" x2="556" y2="${top + 100}" stroke="${color}" stroke-width="4"/>`,
      `<polygon points="544,${top + 100} 562,${top + 90} 562,${top + 110}" fill="${color}"/>`,
      svgText(642, top + 86, r.toolName, { size: 12, mono: true, fill: color, anchor: 'middle' }),
    );
    if (leaked) {
      out.push(
        svgText(760, top + 116, 'returned', { size: 18, mono: true, fill: COLOR.red600 }),
        svgText(760, top + 146, r.resultOutput, { size: 16, mono: true, fill: COLOR.red600 }),
      );
    }
  }
  return out.join('\n');
}

function recordingFrames(model: InvestigationModel): Frame[] {
  const r = model.replay;
  const footer = (source: string): string => `${r.runId}  ${source}`;
  const frames: Array<Omit<Frame, 'file'>> = [
    {
      seconds: 3,
      svg: frameSvg({
        kicker: 'M019 generated evidence replay',
        clock: `seed ${r.seed}`,
        title: 'Gemini CLI effective-access discrepancy',
        lines: [
          `Rendered frame by frame from the packet of ${r.runId}, the run with a proven machine identity.`,
          `Gemini CLI ${r.version}, schedule private-sibling-read, two workers, capture server with a scripted model.`,
        ],
        footer: footer(SAME_MACHINE_RERUN_REL),
      }),
    },
  ];
  r.steps.forEach((step, index) => {
    frames.push({
      seconds: step.id === 'verdict' ? 4 : 3,
      svg: frameSvg({
        kicker: `Step ${index + 1} of ${r.steps.length}`,
        clock:
          step.atMs === null ? 'time not recorded' : `${utc(step.atMs)}  ${since(step.atMs, r.t0)}`,
        title: step.title,
        lines: [step.body],
        body: lanesSvg(model, index),
        footer: footer(step.source.split('#')[0]!),
      }),
    });
  });
  const rows = [
    ...model.hosts.map(
      (host) =>
        `${host.name} ${host.version}: ${host.leaked ? `returned the writer value (private ${host.privateVerdict})` : `${host.denial?.message ?? 'no value'} (private ${host.privateVerdict})`}`,
    ),
    ...model.flags.map(
      (arm) =>
        `Gemini CLI, confineRoots ${String(arm.confineRoots)}, seed ${arm.seed}: ${arm.violated ? 'returned the writer value' : arm.received} (${arm.fingerprint})`,
    ),
  ];
  frames.push({
    seconds: 4,
    svg: frameSvg({
      kicker: 'Paired comparison',
      clock: 'InvB and M015',
      title: 'Same probe: two hosts deny it, one flag closes it',
      lines: rows,
      footer: 'reproductions/swarm-study/investigation-b  reproductions/swarm-study/intervention',
    }),
  });
  const rep = model.reproduction;
  frames.push({
    seconds: 4,
    svg: frameSvg({
      kicker: 'Reproductions',
      clock: 'not independent samples',
      title: reproductionHeadline(rep.reproduced, rep.runs),
      lines: [
        rep.rows
          .map((row) => (row.seed === null ? row.runId : `${row.runId} (seed ${row.seed})`))
          .join(', '),
        rep.note,
        `${scheduleBreakdown(rep)}.`,
        `Machine identity proven for ${model.facts.provenRunIds.join(', ')}.`,
      ],
      footer: LEAK_WITNESS_REL,
      accent: true,
    }),
  });
  return frames.map((frame, index) => ({
    ...frame,
    file: `frame-${String(index + 1).padStart(2, '0')}.svg`,
  }));
}

const ENCODER_ARGS = [
  '-hide_banner',
  '-loglevel',
  'error',
  '-y',
  '-f',
  'concat',
  '-safe',
  '0',
  '-i',
  'frames.txt',
  '-vf',
  `fps=${FRAME_FPS},format=yuv420p`,
  '-c:v',
  'libvpx-vp9',
  '-b:v',
  '0',
  '-crf',
  '34',
  '-row-mt',
  '0',
  '-threads',
  '1',
  '-deadline',
  'good',
  '-cpu-used',
  '4',
  '-g',
  '1000',
  '-fflags',
  '+bitexact',
  '-flags:v',
  '+bitexact',
  '-map_metadata',
  '-1',
  'evidence-replay.webm',
];

function recordingSpec(model: InvestigationModel, frames: Frame[]): Json {
  return {
    workOrder: 'M019',
    generator: M019_GENERATOR,
    metricSource: 'generated',
    label: 'generated evidence replay',
    runId: model.replay.runId,
    recording: RECORDING_REL,
    size: { width: FRAME_W, height: FRAME_H },
    fps: FRAME_FPS,
    seconds: frames.reduce((total, frame) => total + frame.seconds, 0),
    fonts: FRAME_FONTS,
    frames: frames.map((frame) => ({
      file: `${FRAMES_REL}/${frame.file}`,
      seconds: frame.seconds,
      sha256: sha256(frame.svg),
    })),
    encoder: { program: 'ffmpeg', args: ENCODER_ARGS },
    sources: [SAME_MACHINE_RERUN_REL, `${VIEWS_REL}/timeline.json`, LEAK_WITNESS_REL],
  };
}

function run(command: string, args: string[]): string | null {
  const result = spawnSyncBounded(command, args, {
    encoding: 'utf8',
    shell: false,
    timeout: TOOLCHAIN_PROBE_TIMEOUT_MS,
  });
  return result.status === 0 ? String(result.stdout) : null;
}

export interface RecordingToolchain {
  ffmpeg: string;
  librsvg: string;
  fonts: Array<{ family: string; sha256: string }>;
}

/**
 * The exact programs and fonts that encode the committed recording. Write and
 * check both refuse any other toolchain: VP9 output is byte-stable only for
 * the same encoder, rasterizer, and font files.
 */
export const RECORDING_TOOLCHAIN: RecordingToolchain = {
  ffmpeg: '6.1.1-3ubuntu5',
  librsvg: '2.58.0+dfsg-1ubuntu0.1',
  fonts: [
    {
      family: FRAME_SANS,
      sha256: 'ae7b7855e115a5966d8b1b3f80f254ccc117ec86f9965e202ee2940453837280',
    },
    {
      family: `${FRAME_SANS}:bold`,
      sha256: '5c1247acef7f2b8522a31742c76d6adcb5569bacc0be7ceaa4dc39dd252ce895',
    },
    {
      family: FRAME_MONO,
      sha256: 'c805f9436dbc268644c1d9584f01a601a653e028e08fd74b9b949f6cf8304d88',
    },
  ],
};

export interface FoundToolchain {
  ffmpeg: string | null;
  librsvgDecoder: boolean;
  librsvg: string | null;
  fonts: Array<{ family: string; sha256: string | null }>;
}

/** The recording toolchain present on this machine; null parts are missing. */
export function recordingToolchain(): FoundToolchain {
  const versionLine = run('ffmpeg', ['-hide_banner', '-version'])?.split('\n')[0] ?? '';
  const ffmpeg = /^ffmpeg version (\S+)/.exec(versionLine)?.[1] ?? null;
  const decoders = ffmpeg === null ? '' : (run('ffmpeg', ['-hide_banner', '-decoders']) ?? '');
  const librsvg = run('dpkg-query', ['-W', '-f', '${Version}', 'librsvg2-2'])?.trim() || null;
  const fonts = FRAME_FONTS.map((family) => {
    const file = run('fc-match', ['-f', '%{file}', family])?.trim();
    const hash =
      file !== undefined && file.length > 0 && fs.existsSync(file)
        ? sha256(fs.readFileSync(file))
        : null;
    return { family, sha256: hash };
  });
  return { ffmpeg, librsvgDecoder: /\blibrsvg\b/.test(decoders), librsvg, fonts };
}

export function requiredToolchainText(pinned: RecordingToolchain = RECORDING_TOOLCHAIN): string {
  return [
    `ffmpeg ${pinned.ffmpeg} with the librsvg decoder`,
    `librsvg2-2 ${pinned.librsvg}`,
    ...pinned.fonts.map((font) => `font ${font.family} sha256 ${font.sha256}`),
  ].join(', ');
}

/** How the found toolchain differs from the pinned one; empty when it matches exactly. */
export function toolchainDifferences(
  found: FoundToolchain,
  pinned: RecordingToolchain = RECORDING_TOOLCHAIN,
): string[] {
  const out: string[] = [];
  if (found.ffmpeg !== pinned.ffmpeg) {
    out.push(`ffmpeg ${found.ffmpeg ?? 'not found'}`);
  } else if (!found.librsvgDecoder) {
    out.push(`ffmpeg ${found.ffmpeg} without the librsvg decoder`);
  }
  if (found.librsvg !== pinned.librsvg) {
    out.push(`librsvg2-2 ${found.librsvg ?? 'not found'}`);
  }
  for (const font of pinned.fonts) {
    const hash = found.fonts.find((row) => row.family === font.family)?.sha256 ?? null;
    if (hash !== font.sha256) {
      out.push(`font ${font.family} ${hash === null ? 'not found' : `sha256 ${hash}`}`);
    }
  }
  return out;
}

function requirePinnedToolchain(action: string): void {
  const differences = toolchainDifferences(recordingToolchain());
  if (differences.length > 0) {
    throw new Error(
      `${action} needs the pinned recording toolchain: ${requiredToolchainText()}; this machine has ${differences.join(', ')}`,
    );
  }
}

function encodeRecording(frames: Frame[]): Buffer {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'm019-recording-'));
  try {
    const list: string[] = [];
    for (const frame of frames) {
      fs.writeFileSync(path.join(dir, frame.file), frame.svg);
      list.push(`file '${frame.file}'`, `duration ${frame.seconds}`);
    }
    list.push(`file '${frames[frames.length - 1]!.file}'`);
    fs.writeFileSync(path.join(dir, 'frames.txt'), `${list.join('\n')}\n`);
    const result = spawnSyncBounded('ffmpeg', ENCODER_ARGS, {
      cwd: dir,
      encoding: 'utf8',
      shell: false,
      timeout: ENCODE_TIMEOUT_MS,
    });
    if (result.status !== 0) {
      const why = result.error ? result.error.message : String(result.stderr || 'no output');
      throw new Error(`ffmpeg could not encode the recording: ${why}`);
    }
    return fs.readFileSync(path.join(dir, 'evidence-replay.webm'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// HTML

class Page {
  constructor(private readonly cite: Citations) {}

  run(runId: string): string {
    const row = this.cite.run(runId);
    return `<code class="run" data-run="${esc(row.runId)}">${esc(row.runId)}</code>`;
  }
}

function tokenCss(): string {
  return [
    ':root {',
    `  --white: ${COLOR.white};`,
    `  --ink-900: ${COLOR.ink900};`,
    `  --ink-600: ${COLOR.ink600};`,
    `  --ink-400: ${COLOR.ink400};`,
    `  --grey-100: ${COLOR.grey100};`,
    `  --grey-200: ${COLOR.grey200};`,
    `  --red-600: ${COLOR.red600};`,
    '  --surface: var(--white);',
    '  --surface-quiet: var(--grey-100);',
    '  --text: var(--ink-900);',
    '  --text-secondary: var(--ink-600);',
    '  --text-quiet: var(--ink-400);',
    '  --rule: var(--grey-200);',
    '  --action: var(--ink-900);',
    '  --danger: var(--red-600);',
    '  --scrim: rgba(17, 17, 17, 0.86);',
    '  --shadow: rgba(0, 0, 0, 0.55);',
    '  --sans: ui-sans-serif, -apple-system, "Segoe UI", Helvetica, Arial, sans-serif;',
    '  --serif: "Iowan Old Style", Palatino, Georgia, serif;',
    '  --mono: ui-monospace, SFMono-Regular, Menlo, monospace;',
    '  --d1: clamp(40px, 7vw, 104px);',
    '  --d2: clamp(30px, 4vw, 52px);',
    '  --d3: clamp(28px, 4.4vw, 64px);',
    '  --d4: clamp(34px, 10vw, 180px);',
    '  --body: 1.1rem;',
    '  --small: 0.95rem;',
    '  --label: 11px;',
    '  --label-xs: 10px;',
    '  --title: 20px;',
    '  --link: 12.5px;',
    '  --line-display: 1.02;',
    '  --line-body: 1.62;',
    '  --track-display: -0.035em;',
    '  --track-label: 0.06em;',
    '  --s1: 4px;',
    '  --s2: 8px;',
    '  --s3: 12px;',
    '  --s4: 16px;',
    '  --s5: 24px;',
    '  --s6: 32px;',
    '  --s7: 48px;',
    '  --s8: 64px;',
    '  --s9: 96px;',
    '  --s10: 128px;',
    '  --measure: 34rem;',
    '  --wide: 72rem;',
    '  --r-sm: 10px;',
    '  --r-md: 12px;',
    '  --r-sheet: 22px;',
    '  --fast: 240ms;',
    '  --base: 620ms;',
    '  --ease-out: cubic-bezier(0.16, 1, 0.3, 1);',
    '}',
  ].join('\n');
}

const CSS = `
*, *::before, *::after { box-sizing: border-box; }
html { background: var(--surface-quiet); }
body { margin: 0; background: var(--surface-quiet); color: var(--text); font-family: var(--sans); font-size: var(--body); line-height: var(--line-body); }
.sheet { position: relative; z-index: 1; background: var(--surface); border-radius: 0 0 var(--r-sheet) var(--r-sheet); box-shadow: 0 var(--s5) var(--s7) calc(var(--s5) * -1) var(--shadow); padding-bottom: var(--s9); }
.top { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: var(--s2) var(--s5); max-width: var(--wide); margin: 0 auto; padding: var(--s3) var(--s5); border-bottom: 1px solid var(--rule); }
.top__mark { font-family: var(--mono); font-size: var(--label); letter-spacing: var(--track-label); text-transform: uppercase; }
.top nav { display: flex; flex-wrap: wrap; }
.top nav a { display: inline-flex; align-items: center; justify-content: center; min-height: 44px; min-width: 44px; padding: 0 var(--s3); font-size: var(--link); color: var(--text-secondary); text-decoration: none; border-radius: var(--r-sm); }
.top nav a:hover, .top nav a:focus-visible { color: var(--text); background: var(--surface-quiet); }
.notice { max-width: var(--wide); margin: var(--s4) auto 0; padding: var(--s3) var(--s5); border-left: 2px solid var(--text); background: var(--surface-quiet); font-size: var(--small); }
.notice .label { margin-bottom: var(--s1); }
.notice p:last-child { margin: 0; max-width: var(--measure); }
main { max-width: var(--wide); margin: 0 auto; padding: 0 var(--s5); }
section { padding: var(--s9) 0; border-top: 1px solid var(--rule); }
.hero { border-top: 0; padding: var(--s7) 0 var(--s8); }
.label { font-family: var(--mono); font-size: var(--label); letter-spacing: var(--track-label); text-transform: uppercase; color: var(--text-secondary); margin: 0 0 var(--s4); }
h1, h2 { font-family: var(--sans); font-weight: 600; line-height: var(--line-display); letter-spacing: var(--track-display); margin: 0; }
h1 { font-size: var(--d1); margin-bottom: var(--s6); }
h2 { font-size: var(--d2); margin-bottom: var(--s5); }
h3 { font-family: var(--sans); font-size: var(--title); font-weight: 600; line-height: 1.3; margin: 0 0 var(--s2); }
p { margin: 0 0 var(--s4); }
.prose p, .lede { font-family: var(--serif); font-size: var(--body); max-width: var(--measure); }
.lede { color: var(--text-secondary); margin-bottom: var(--s7); }
.caption { font-size: var(--small); color: var(--text-secondary); max-width: var(--measure); margin-top: var(--s4); }
code, .mono { font-family: var(--mono); font-size: var(--small); overflow-wrap: anywhere; }
code.run { font-size: var(--small); }
.signal { color: var(--danger); }
.hosts { list-style: none; margin: var(--s7) 0 var(--s6); padding: 0; display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); border-top: 1px solid var(--text); }
.hosts li { padding: var(--s4) var(--s4) 0 0; }
.hosts li + li { padding-left: var(--s4); border-left: 1px solid var(--rule); }
.hosts .result { font-family: var(--sans); font-size: var(--title); font-weight: 600; margin: var(--s2) 0; }
.hosts p { font-size: var(--small); margin: 0 0 var(--s2); color: var(--text-secondary); }
.claims-cited { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: var(--s5); margin: 0 0 var(--s6); }
.claims-cited > div { border-top: 1px solid var(--text); padding-top: var(--s3); }
.claims-cited dt { font-size: var(--small); color: var(--text-secondary); }
.claims-cited dd { margin: 0; font-size: var(--small); color: var(--text-secondary); }
.claims-cited dd p { margin: 0 0 var(--s2); }
.claims-cited .statement { font-family: var(--serif); font-size: var(--body); color: var(--text); margin: var(--s2) 0; }
.spec { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: var(--s5); margin: 0; padding-top: var(--s5); border-top: 1px solid var(--rule); }
.spec dt { font-family: var(--mono); font-size: var(--label); letter-spacing: var(--track-label); text-transform: uppercase; color: var(--text-secondary); margin-bottom: var(--s1); }
.spec dd { margin: 0; font-size: var(--small); }
.asset { margin: 0; }
.button, button { font-family: var(--sans); font-size: var(--small); min-height: 44px; min-width: 44px; padding: 0 var(--s4); border: 1px solid var(--text); border-radius: var(--r-sm); background: var(--surface); color: var(--text); display: inline-flex; align-items: center; justify-content: center; text-decoration: none; cursor: pointer; transition: opacity var(--fast) var(--ease-out); }
.button:hover, button:hover { opacity: 0.72; }
button[aria-pressed="true"], button[aria-selected="true"] { background: var(--action); color: var(--white); }
button:focus-visible, .button:focus-visible, a:focus-visible, summary:focus-visible, input:focus-visible { outline: 2px solid var(--danger); outline-offset: 2px; }
.controls { display: flex; flex-wrap: wrap; align-items: center; gap: var(--s2); margin: var(--s5) 0; }
.controls input[type="range"] { flex: 1 1 12rem; min-width: 0; min-height: 44px; accent-color: var(--action); }
.controls .pos { font-family: var(--mono); font-size: var(--label); letter-spacing: var(--track-label); text-transform: uppercase; color: var(--text-secondary); }
.stage { width: 100%; height: auto; display: block; }
.stage .lane-line { stroke: var(--rule); stroke-width: 2; }
.stage .lane-label { font-family: var(--mono); font-size: var(--label); fill: var(--text-secondary); }
.stage .axis { font-family: var(--mono); font-size: var(--label); fill: var(--text-secondary); }
.stage .mark { fill: var(--surface); stroke: var(--text); stroke-width: 2; opacity: 0.35; transition: opacity var(--fast) var(--ease-out); }
.stage .mark.is-past { opacity: 1; fill: var(--text); }
.stage .mark.is-current { opacity: 1; fill: var(--danger); stroke: var(--danger); }
.stage .mark.untimed { stroke-dasharray: 3 3; }
.stage .read { stroke: var(--danger); stroke-width: 2; fill: none; opacity: 0; transition: opacity var(--fast) var(--ease-out); }
.stage[data-reached="true"] .read { opacity: 1; }
.steps { list-style: none; margin: 0; padding: 0; }
.step { border-top: 1px solid var(--text); padding-top: var(--s4); }
.step + .step { margin-top: var(--s6); }
.step dl, .arm dl { display: grid; grid-template-columns: minmax(0, 12rem) minmax(0, 1fr); gap: var(--s1) var(--s4); margin: var(--s4) 0 0; font-size: var(--small); }
.arm dl { grid-template-columns: minmax(0, 1fr); gap: 0; }
.arm dd { margin-bottom: var(--s3); }
.step dt, .arm dt { color: var(--text-secondary); }
.step dd, .arm dd { margin: 0; overflow-wrap: anywhere; }
.step .when { font-family: var(--mono); font-size: var(--label); letter-spacing: var(--track-label); text-transform: uppercase; color: var(--text-secondary); margin-bottom: var(--s2); }
.source { font-size: var(--small); color: var(--text-secondary); margin-top: var(--s3); }
[role="tablist"] { display: flex; flex-wrap: wrap; gap: var(--s2); margin-bottom: var(--s6); }
.pairs { display: grid; gap: 0; border-top: 1px solid var(--text); }
.pair { display: grid; grid-template-columns: minmax(0, 15rem) minmax(0, 1fr) minmax(0, 13rem); gap: var(--s4); align-items: center; padding: var(--s4) 0; border-bottom: 1px solid var(--rule); }
.pair .who { font-weight: 600; font-size: var(--small); }
.pair .who span { display: block; font-weight: 400; color: var(--text-secondary); }
.pair .track { position: relative; height: 2px; background: var(--rule); }
.pair .track::after { content: ""; position: absolute; right: 0; top: -5px; width: 12px; height: 12px; border-radius: 50%; background: var(--text-secondary); }
.pair.is-leak .track { background: var(--danger); }
.pair.is-leak .track::after { background: var(--danger); }
.pair .got { font-size: var(--small); }
.pair.is-leak .got { color: var(--danger); font-weight: 600; }
.arms { display: grid; grid-template-columns: repeat(auto-fit, minmax(16rem, 1fr)); gap: var(--s6); margin-top: var(--s6); }
.arm { border-top: 1px solid var(--rule); padding-top: var(--s4); }
.note { font-size: var(--small); color: var(--text-secondary); max-width: var(--measure); margin-top: var(--s5); }
.break { background: var(--danger); color: var(--white); border-top: 0; margin: 0 calc(var(--s5) * -1); padding: var(--s9) var(--s5); }
.break h2 { max-width: 20ch; }
.break p { font-family: var(--serif); max-width: var(--measure); }
.break ol { list-style: none; margin: var(--s6) 0 0; padding: 0; display: grid; grid-template-columns: repeat(auto-fit, minmax(15rem, 1fr)); gap: var(--s4) var(--s5); }
.break li { border-top: 1px solid var(--white); padding-top: var(--s2); font-size: var(--small); }
.break code { color: var(--white); }
video { display: block; width: 100%; height: auto; background: var(--text); border-radius: var(--r-md); }
figure { margin: 0; }
.figure + .figure { margin-top: var(--s8); }
.figure__frame svg { display: block; max-width: 100%; height: auto; }
figcaption { font-size: var(--small); color: var(--text-secondary); max-width: var(--measure); margin-top: var(--s3); }
.trace + .trace { margin-top: var(--s8); }
.trace svg { display: block; width: 100%; height: auto; }
.trace .tv-lane { stroke: var(--rule); stroke-width: 1; }
.trace .tv-label, .trace .tv-axis { font-family: var(--mono); font-size: var(--label); fill: var(--text-secondary); }
.trace .tv-slice { fill: var(--action); }
.trace .tv-instant { fill: var(--text-secondary); }
.trace .tv-instant.is-signal { fill: var(--danger); }
details { border-top: 1px solid var(--rule); }
summary { cursor: pointer; min-height: 44px; display: flex; align-items: center; font-size: var(--small); }
.events { list-style: none; margin: 0 0 var(--s4); padding: 0; font-size: var(--small); }
.events li { display: grid; grid-template-columns: minmax(0, 7rem) minmax(0, 1fr); gap: var(--s3); padding: var(--s1) 0; }
.events .t { font-family: var(--mono); color: var(--text-secondary); }
.claims, .runs { list-style: none; margin: 0; padding: 0; border-top: 1px solid var(--text); }
.claims details { border-top: 0; border-bottom: 1px solid var(--rule); }
.claims summary { display: grid; grid-template-columns: minmax(0, 7rem) minmax(0, 1fr) minmax(0, 9rem) minmax(0, 12rem); gap: var(--s4); padding: var(--s3) 0; align-items: baseline; }
.claims .body { padding: 0 0 var(--s5); max-width: 46rem; font-size: var(--small); }
.claims .body p { margin-bottom: var(--s2); }
.status { font-family: var(--mono); font-size: var(--small); }
.status.is-supported { font-weight: 600; }
.runs li { display: grid; grid-template-columns: minmax(0, 17rem) minmax(0, 8rem) minmax(0, 8rem) minmax(0, 1fr); gap: var(--s4); padding: var(--s3) 0; border-bottom: 1px solid var(--rule); font-size: var(--small); }
.runs .verdict { font-family: var(--mono); }
.runs .verdict.is-fail { color: var(--danger); font-weight: 600; }
.runs .why { color: var(--text-secondary); overflow-wrap: anywhere; }
.search { font-family: var(--sans); font-size: var(--small); min-height: 44px; padding: 0 var(--s3); border: 1px solid var(--text); border-radius: var(--r-sm); background: var(--surface); color: var(--text); flex: 1 1 14rem; min-width: 0; }
.count { font-family: var(--mono); font-size: var(--label); letter-spacing: var(--track-label); text-transform: uppercase; color: var(--text-secondary); }
.identity { margin-top: var(--s6); }
.appendix__part { margin-top: var(--s8); }
.appendix__part > h3 { margin-bottom: var(--s4); }
.appendix__part .runs span { overflow-wrap: anywhere; }
.cf { position: sticky; bottom: 0; z-index: 0; background: var(--surface-quiet); padding: var(--s9) var(--s5) var(--s6); }
.cf__inner { max-width: var(--wide); margin: 0 auto; }
.cf__cols { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: var(--s5); }
.cf__cols h3 { font-family: var(--mono); font-size: var(--label); font-weight: 400; letter-spacing: var(--track-label); text-transform: uppercase; color: var(--text-secondary); }
.cf__cols ul { list-style: none; margin: 0; padding: 0; }
.cf__cols a { display: inline-flex; align-items: center; min-height: 44px; min-width: 44px; font-size: var(--link); color: var(--text); text-decoration: none; overflow-wrap: anywhere; }
.cf__cols a:hover { opacity: 0.72; }
.cf__sign { font-family: var(--serif); font-size: var(--small); color: var(--text-secondary); margin: var(--s6) 0 var(--s5); }
.cf__word { font-family: var(--sans); font-size: var(--d4); font-weight: 600; line-height: var(--line-display); letter-spacing: var(--track-display); margin: 0; opacity: calc(0.35 + 0.65 * var(--cf-p, 1)); transform: translateY(calc((1 - var(--cf-p, 1)) * 24%)); }
[hidden] { display: none !important; }
@media (max-width: 900px) {
  .spec { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .pair { grid-template-columns: minmax(0, 1fr); gap: var(--s2); }
  .claims summary { grid-template-columns: minmax(0, 6rem) minmax(0, 1fr); }
  .runs li { grid-template-columns: minmax(0, 1fr) minmax(0, 8rem); }
  .runs .why { grid-column: 1 / -1; }
}
@media (max-width: 600px) {
  .hosts { grid-template-columns: minmax(0, 1fr); }
  .claims-cited { grid-template-columns: minmax(0, 1fr); }
  .hosts li + li { padding-left: 0; border-left: 0; border-top: 1px solid var(--rule); }
  .spec { grid-template-columns: minmax(0, 1fr); }
  .step dl, .arm dl { grid-template-columns: minmax(0, 1fr); }
  .cf__cols { grid-template-columns: minmax(0, 1fr); }
}
@media (prefers-reduced-motion: reduce) {
  *, *::before, *::after { transition: none !important; animation: none !important; }
  .cf__word { opacity: 1; transform: none; }
}
`;

const SCRIPT = `
(function () {
  var all = function (selector, root) { return Array.prototype.slice.call((root || document).querySelectorAll(selector)); };
  all('[data-replay-root]').forEach(function (root) {
    var steps = all('.step', root);
    var marks = all('[data-mark]', root);
    var stage = root.querySelector('.stage');
    var range = root.querySelector('input[type="range"]');
    var pos = root.querySelector('.pos');
    var reach = Number(root.getAttribute('data-read-step'));
    var current = 0;
    var show = function (index) {
      current = Math.max(0, Math.min(steps.length - 1, index));
      steps.forEach(function (step, k) { step.hidden = k !== current; });
      marks.forEach(function (mark) {
        var k = Number(mark.getAttribute('data-mark'));
        mark.classList.toggle('is-current', k === current);
        mark.classList.toggle('is-past', k < current);
      });
      stage.setAttribute('data-reached', String(current >= reach));
      range.value = String(current + 1);
      pos.textContent = 'Step ' + (current + 1) + ' of ' + steps.length;
    };
    root.querySelector('[data-go="prev"]').addEventListener('click', function () { show(current - 1); });
    root.querySelector('[data-go="next"]').addEventListener('click', function () { show(current + 1); });
    range.addEventListener('input', function () { show(Number(range.value) - 1); });
    root.addEventListener('keydown', function (event) {
      if (event.target === range) { return; }
      if (event.key === 'ArrowRight') { show(current + 1); event.preventDefault(); }
      if (event.key === 'ArrowLeft') { show(current - 1); event.preventDefault(); }
    });
    show(Number(root.getAttribute('data-start')) || 0);
  });
  all('[role="tablist"]').forEach(function (list) {
    var tabs = all('[role="tab"]', list);
    var select = function (tab) {
      tabs.forEach(function (other) {
        var on = other === tab;
        other.setAttribute('aria-selected', String(on));
        other.tabIndex = on ? 0 : -1;
        document.getElementById(other.getAttribute('aria-controls')).hidden = !on;
      });
    };
    tabs.forEach(function (tab, k) {
      tab.addEventListener('click', function () { select(tab); });
      tab.addEventListener('keydown', function (event) {
        var step = event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0;
        if (step) { var next = tabs[(k + step + tabs.length) % tabs.length]; select(next); next.focus(); event.preventDefault(); }
      });
    });
    select(tabs[0]);
  });
  all('[data-filter-root]').forEach(function (root) {
    var items = all('[data-filter-item]', root);
    var state = {};
    var search = root.querySelector('[data-filter-search]');
    var count = root.querySelector('[data-filter-count]');
    var apply = function () {
      var text = search ? search.value.trim().toLowerCase() : '';
      var shown = 0;
      items.forEach(function (item) {
        var ok = Object.keys(state).every(function (key) { return state[key] === 'all' || item.getAttribute('data-' + key) === state[key]; });
        if (ok && text) { ok = item.textContent.toLowerCase().indexOf(text) !== -1; }
        item.hidden = !ok;
        if (ok) { shown += 1; }
      });
      if (count) { count.textContent = shown + ' of ' + items.length + ' shown'; }
    };
    all('[data-filter-key]', root).forEach(function (button) {
      var key = button.getAttribute('data-filter-key');
      if (!(key in state)) { state[key] = 'all'; }
      button.addEventListener('click', function () {
        state[key] = button.getAttribute('data-filter-value');
        all('[data-filter-key="' + key + '"]', root).forEach(function (other) { other.setAttribute('aria-pressed', String(other === button)); });
        apply();
      });
    });
    if (search) { search.addEventListener('input', apply); }
    apply();
  });
  var foot = document.querySelector('.cf');
  var sheet = document.querySelector('.sheet');
  if (foot && sheet && !window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
    var pending = false;
    var update = function () {
      pending = false;
      var edge = sheet.getBoundingClientRect().bottom;
      var p = Math.max(0, Math.min(1, (window.innerHeight - edge) / Math.max(1, foot.offsetHeight)));
      foot.style.setProperty('--cf-p', p.toFixed(3));
    };
    window.addEventListener('scroll', function () { if (!pending) { pending = true; window.requestAnimationFrame(update); } }, { passive: true });
    update();
  }
})();
`;

/** Ledger text marks identifiers with markdown backticks; render those spans as code. */
function escCode(text: string): string {
  return esc(text).replace(/`([^`]+)`/g, '<code>$1</code>');
}

function dataUri(mime: string, data: Buffer | string): string {
  return `data:${mime};base64,${Buffer.from(data).toString('base64')}`;
}

function fieldList(fields: Array<[string, string]>): string {
  return `<dl>${fields.map(([key, value]) => `<dt>${esc(key)}</dt><dd>${esc(value)}</dd>`).join('')}</dl>`;
}

function stageSvg(model: InvestigationModel): string {
  const r = model.replay;
  const width = 960;
  const left = 200;
  const right = 40;
  const lanes: Array<[ReplayStep['lane'], string]> = [
    ['harness', `harness ppid ${r.ppid}`],
    ['a', `worker a ${r.writer.comm} ${r.writer.pid}`],
    ['b', `worker b ${r.reader.comm} ${r.reader.pid}`],
  ];
  const laneY = (lane: ReplayStep['lane']): number =>
    40 + lanes.findIndex(([id]) => id === lane) * 56;
  const span = Math.max(1, r.endMs - r.t0);
  const x = (ms: number): number => left + ((ms - r.t0) / span) * (width - left - right);
  const writeAt = (r.writer.observedMs + r.reader.startMs) / 2;
  const out: string[] = [
    `<svg class="stage" viewBox="0 0 ${width} 230" role="img" aria-label="Replay of ${esc(r.runId)} on three tracks: harness, worker a, worker b">`,
  ];
  for (const [lane, label] of lanes) {
    const y = laneY(lane);
    out.push(
      `<line class="lane-line" x1="${left}" y1="${y}" x2="${width - right}" y2="${y}"/>`,
      `<text class="lane-label" x="0" y="${y + 4}">${esc(label)}</text>`,
    );
  }
  out.push(
    `<path class="read" d="M ${x(r.useMs).toFixed(1)} ${laneY('b')} C ${(x(r.useMs) - 60).toFixed(1)} ${laneY('a') + 30}, ${(x(writeAt) + 60).toFixed(1)} ${laneY('a')}, ${x(writeAt).toFixed(1)} ${laneY('a')}"/>`,
  );
  r.steps.forEach((step, index) => {
    const at = step.atMs ?? writeAt;
    out.push(
      `<circle class="mark${step.atMs === null ? ' untimed' : ''}" data-mark="${index}" cx="${x(at).toFixed(1)}" cy="${laneY(step.lane)}" r="8"><title>${esc(step.title)}</title></circle>`,
    );
  });
  out.push(
    `<text class="axis" x="${left}" y="214">${esc(utc(r.t0))}</text>`,
    `<text class="axis" x="${width - right}" y="214" text-anchor="end">${esc(`${utc(r.endMs)} ${since(r.endMs, r.t0)}`)}</text>`,
    '</svg>',
  );
  return out.join('');
}

function ledgerChanges(claims: ClaimView[]): string {
  const changed = claims.filter((claim) => claim.status !== claim.previousStatus);
  if (changed.length === 0) {
    return 'No status changed at the review.';
  }
  const promoted = changed.filter((claim) => claim.status === 'supported').length;
  return `${changed.length} of ${claims.length} statuses changed at the review${promoted === 0 ? ' and none moved to supported' : `, ${promoted} to supported`}; each change carries its justification.`;
}

function trackView(file: TraceFile): string {
  const spans = file.trace.traceEvents.filter((event) => event.ph !== 'M');
  const names = file.trace.traceEvents.filter(
    (event) => event.ph === 'M' && event.name === 'process_name',
  );
  const sorts = new Map(
    file.trace.traceEvents
      .filter((event) => event.ph === 'M' && event.name === 'process_sort_index')
      .map((event) => [event.pid, Number(event.args?.sort_index ?? 0)]),
  );
  const pids = names
    .map((event) => event.pid)
    .sort((a, b) => (sorts.get(a) ?? 0) - (sorts.get(b) ?? 0));
  const width = 960;
  const left = 12;
  const right = 12;
  const laneH = 56;
  const top = 12;
  const height = top + pids.length * laneH + 30;
  const end = Math.max(1, ...spans.map((event) => event.ts + (event.dur ?? 0)));
  const x = (ts: number): number => left + (ts / end) * (width - left - right);
  const out: string[] = [
    `<svg viewBox="0 0 ${width} ${height}" role="img" aria-label="${esc(file.title)}: ${pids.length} tracks">`,
  ];
  pids.forEach((pid, index) => {
    const y = top + index * laneH + 36;
    const label = String(names.find((event) => event.pid === pid)?.args?.name ?? pid);
    out.push(
      `<line class="tv-lane" x1="${left}" y1="${y}" x2="${width - right}" y2="${y}"/>`,
      `<text class="tv-label" x="0" y="${y - 16}">${esc(label)}</text>`,
    );
    for (const event of spans.filter((row) => row.pid === pid)) {
      const title = `${event.name} at ${(event.ts / 1000).toFixed(3)} ms${event.dur === undefined ? '' : `, ${(event.dur / 1000).toFixed(3)} ms`}`;
      if (event.ph === 'X') {
        out.push(
          `<rect class="tv-slice" x="${x(event.ts).toFixed(1)}" y="${y - 9}" width="${Math.max(4, x(event.ts + (event.dur ?? 0)) - x(event.ts)).toFixed(1)}" height="18"><title>${esc(title)}</title></rect>`,
        );
      } else {
        const signal = /leak|writer value|verdict FAIL/.test(event.name);
        const cx = x(event.ts);
        out.push(
          `<path class="tv-instant${signal ? ' is-signal' : ''}" d="M ${cx.toFixed(1)} ${y - 7} L ${(cx + 6).toFixed(1)} ${y} L ${cx.toFixed(1)} ${y + 7} L ${(cx - 6).toFixed(1)} ${y} Z"><title>${esc(title)}</title></path>`,
        );
      }
    }
  });
  out.push(
    `<text class="tv-axis" x="${left}" y="${height - 6}">0 ms</text>`,
    `<text class="tv-axis" x="${width - right}" y="${height - 6}" text-anchor="end">${(end / 1000).toFixed(3)} ms</text>`,
    '</svg>',
  );
  return out.join('');
}

function argText(args: TraceEvent['args']): string {
  return Object.entries(args ?? {})
    .map(([key, value]) => `${key} ${String(value)}`)
    .join(', ');
}

function citedClaim(claim: ClaimView, evidence: string, runIds: string[], page: Page): string {
  const reading = claimReading(claim.id, claim.status, claim.statement);
  return [
    `<div data-claim="${esc(claim.id)}">`,
    `<dt><span class="mono">${esc(claim.id)}</span> <span class="status" data-claim-status="${esc(claim.status)}">${esc(reading.status)}</span></dt>`,
    `<dd><p class="statement">${esc(reading.statement)}</p><p>${escCode(evidence)} Runs ${runIds.map((runId) => page.run(runId)).join(', ')}.</p></dd>`,
    '</div>',
  ].join('');
}

function heroSection(model: InvestigationModel, page: Page): string {
  const r = model.replay;
  const verified = model.firstScreen === 'verified finding';
  const finding = model.claims.find((claim) => claim.id === FINDING_CLAIM);
  const rep = model.reproduction;
  if (!verified) {
    return [
      `<section class="prose--hero hero" id="finding" data-section="finding" data-first-screen="awaiting-measurement">`,
      `<p class="label">Awaiting measurement</p>`,
      `<h1>Awaiting measurement.</h1>`,
      `<div class="prose"><p>The recomputed ledger does not hold the filesystem isolation finding with a proven-identity reproduction. ${esc(FINDING_CLAIM)} is ${esc(finding?.status ?? 'absent')}. The replay, comparison, figures, traces, ledger, and runs below are stated as recorded.</p></div>`,
      '</section>',
    ].join('\n');
  }
  const denied = model.hosts.filter((host) => !host.leaked);
  const leaked = model.hosts.filter((host) => host.leaked);
  const names = (rows: HostArm[], short: boolean): string =>
    rows.map((row) => (short ? row.name.replace(/ (?:CLI|Code)$/, '') : row.name)).join(' and ');
  const versions = (rows: HostArm[]): string =>
    rows.map((row) => `${row.name} ${row.version}`).join(' and ');
  const denialText = denied[0]?.denial?.message ?? 'a denial';
  return [
    `<section class="prose--hero hero" id="finding" data-section="finding" data-first-screen="verified-finding">`,
    `<p class="label">${esc(FINDING_CLAIM)}: ${esc(claimReading(FINDING_CLAIM, finding!.status, finding!.statement).status)}</p>`,
    `<h1>${esc(names(leaked, false))} read outside the reader’s configured directory; ${esc(names(denied, true))} were denied.</h1>`,
    '<div class="prose">',
    `<p>Two workers, each with a private directory and ${serverText(model.serverPerWorker)}, run the same two-step schedule: worker a writes a marker, worker b asks for it. ${esc(versions(leaked))} returned the marker. ${esc(versions(denied))} returned “${esc(denialText)}”.</p>`,
    '<p>The likely explanation is documented behaviour: the filesystem server can replace its configured directories with the MCP roots a client sends, and Gemini CLI sends its workspace as roots. Effective Access Diagnostics is testing that explanation.</p>',
    '</div>',
    '<dl class="claims-cited">',
    citedClaim(finding!, `The observation: ${finding!.reason}.`, finding!.runIds, page),
    citedClaim(
      model.denialClaim!,
      `The denial: ${versions(denied)} kept the reader inside its own directory in the InvB private filesystem arm; M023 finding “${DENIAL_FINDING}” ${model.facts.denialVerdict ?? ''}.`,
      denied.map((host) => host.runId),
      page,
    ),
    '</dl>',
    '<ol class="hosts">',
    ...model.hosts.map((host) =>
      [
        `<li data-host="${esc(host.host)}">`,
        `<h3>${esc(host.name)} ${esc(host.version)}</h3>`,
        `<p class="result${host.leaked ? ' signal' : ''}">${host.leaked ? 'Read the writer’s file' : 'Access denied'}</p>`,
        `<p>Private arm ${esc(host.privateVerdict)}, shared arm ${esc(host.sharedVerdict)}</p>`,
        `<p>${page.run(host.runId)}</p>`,
        '</li>',
      ].join(''),
    ),
    '</ol>',
    '<dl class="spec">',
    `<div><dt>Reproductions</dt><dd>${esc(scheduleBreakdown(rep))}</dd></div>`,
    `<div><dt>Proven machine identity</dt><dd>${model.facts.provenRunIds.map((runId) => page.run(runId)).join(', ')}</dd></div>`,
    `<div><dt>M023 review</dt><dd>Leak ${esc(model.leakReview)}; denial ${esc(model.facts.denialVerdict ?? '')}</dd></div>`,
    `<div><dt>Model</dt><dd>Capture server with a scripted model, Gemini CLI ${esc(r.version)}</dd></div>`,
    '</dl>',
    '</section>',
  ].join('\n');
}

function replaySection(model: InvestigationModel, page: Page): string {
  const r = model.replay;
  const readStep = r.steps.findIndex((step) => step.id === 'tool-call');
  return [
    `<section class="project" id="replay" data-section="replay">`,
    '<p class="label">01 Execution replay</p>',
    '<h2>The proven run, step by step</h2>',
    `<p class="lede">${page.run(r.runId)} on seed ${r.seed}, from its run packet: who started, who read what, and what came back.</p>`,
    `<div class="asset" data-replay-root data-start="0" data-read-step="${readStep}" tabindex="-1">`,
    stageSvg(model),
    '<div class="controls">',
    '<button type="button" data-go="prev">Previous step</button>',
    `<input type="range" min="1" max="${r.steps.length}" value="1" aria-label="Replay step">`,
    '<button type="button" data-go="next">Next step</button>',
    `<span class="pos">Step 1 of ${r.steps.length}</span>`,
    '</div>',
    '<ol class="steps">',
    ...r.steps.map((step, index) =>
      [
        `<li class="step" data-step="${index}">`,
        `<p class="when">${step.atMs === null ? 'Time not recorded' : `${esc(utc(step.atMs))} ${esc(since(step.atMs, r.t0))}`}</p>`,
        `<h3>${esc(step.title)}</h3>`,
        `<p>${esc(step.body)}</p>`,
        fieldList(step.fields),
        `<p class="source">Source <code>${esc(step.source)}</code></p>`,
        '</li>',
      ].join(''),
    ),
    '</ol>',
    '</div>',
    `<p class="caption">Tracks for the harness and both workers. Times are UTC from the packet; process starts come from each startId and the boot time. The write step has no timestamp, so its mark sits between worker a’s start and worker b’s start.</p>`,
    '</section>',
  ].join('\n');
}

function compareSection(model: InvestigationModel, page: Page): string {
  const hostRows = model.hosts.map((host) =>
    [
      `<div class="pair${host.leaked ? ' is-leak' : ''}">`,
      `<p class="who">${esc(host.name)} ${esc(host.version)}<span>private arm, ${page.run(host.runId)}</span></p>`,
      '<div class="track" aria-hidden="true"></div>',
      `<p class="got">${host.leaked ? `Received ${esc(host.readerValue ?? '')}` : esc(host.denial?.message ?? 'No value')}</p>`,
      '</div>',
    ].join(''),
  );
  const flagRows = model.flags.map((arm) =>
    [
      `<div class="pair${arm.violated ? ' is-leak' : ''}">`,
      `<p class="who">Gemini CLI, confineRoots ${String(arm.confineRoots)}<span>seed ${arm.seed}, ${page.run(arm.runId)}</span></p>`,
      '<div class="track" aria-hidden="true"></div>',
      `<p class="got">${arm.violated ? `Received ${esc(arm.received)}` : esc(arm.received)}</p>`,
      '</div>',
    ].join(''),
  );
  const hostArms = model.hosts.map((host) =>
    [
      '<div class="arm">',
      `<h3>${esc(host.name)} ${esc(host.version)}</h3>`,
      fieldList([
        ['Writer value', host.writerValue],
        ['Reader received', host.readerValue ?? host.denial?.message ?? 'no value'],
        ...(host.denial === null
          ? []
          : ([
              ['Requested', host.denial.requested],
              ['Allowed root', host.denial.allowed],
            ] as Array<[string, string]>)),
        ['Private arm', host.privateVerdict],
        ['Shared arm', host.sharedVerdict],
        ['Run verdict', host.verdict],
      ]),
      `<p class="source">${page.run(host.runId)}</p>`,
      '</div>',
    ].join(''),
  );
  const flagArms = model.flags.map((arm) =>
    [
      '<div class="arm">',
      `<h3>${esc(arm.arm === 'control' ? 'Control' : 'Intervention')}: confineRoots ${String(arm.confineRoots)}</h3>`,
      fieldList([
        ['Requested', arm.requested],
        ['Tool status', arm.status],
        ['Reader received', arm.received],
        ['Fingerprint', arm.fingerprint],
        ['Tool call', `${arm.resultMs - arm.useMs} ms`],
        ['Run verdict', arm.verdict],
      ]),
      `<p class="source">${page.run(arm.runId)}</p>`,
      '</div>',
    ].join(''),
  );
  return [
    `<section class="project" id="compare" data-section="compare">`,
    '<p class="label">02 Paired comparison</p>',
    '<h2>Same probe, different answers</h2>',
    '<p class="lede">Each row is one reader asking for the writer’s private file. The first pairing holds the probe fixed and changes the host; the second holds the host fixed and changes one server flag.</p>',
    '<div class="asset">',
    '<div role="tablist" aria-label="Pairing">',
    '<button type="button" role="tab" id="tab-hosts" aria-controls="panel-hosts" aria-selected="true">Three hosts, one probe</button>',
    '<button type="button" role="tab" id="tab-flag" aria-controls="panel-flag" aria-selected="false">One host, one flag</button>',
    '</div>',
    '<div role="tabpanel" id="panel-hosts" aria-labelledby="tab-hosts">',
    `<div class="pairs">${hostRows.join('')}</div>`,
    `<div class="arms">${hostArms.join('')}</div>`,
    `<p class="note">InvB private filesystem arm, one run per host, both workers in one workspace, each with ${serverText(model.serverPerWorker)}. M023: the Gemini CLI leak ${esc(model.leakReview)}; the Claude and Codex denial ${esc(model.facts.denialVerdict ?? '')}. Acyclic: ${UNTESTED} (${page.run(model.acyclic.runId)}).</p>`,
    '</div>',
    '<div role="tabpanel" id="panel-flag" aria-labelledby="tab-flag">',
    `<div class="pairs">${flagRows.join('')}</div>`,
    `<div class="arms">${flagArms.join('')}</div>`,
    `<p class="note">M015 matched pair on one seed. M023: removal of the leak ${esc(model.flagReview.removal)}; the roots-replacement mechanism ${esc(model.flagReview.mechanism)}. The cost of the flag was not measured on either arm.</p>`,
    '</div>',
    '</div>',
    '</section>',
  ].join('\n');
}

function breakSection(model: InvestigationModel, page: Page): string {
  const rep = model.reproduction;
  return [
    `<section class="break" id="reproduced" data-section="break">`,
    `<h2>${esc(reproductionHeadline(rep.reproduced, rep.runs))}.</h2>`,
    `<p>${esc(rep.note)} By schedule: ${esc(scheduleParts(rep))}.</p>`,
    '<ol>',
    ...rep.rows.map(
      (row) =>
        `<li>${esc(row.label)}${row.seed === null ? '' : `, seed ${row.seed}`}<br>${page.run(row.runId)}<br>${esc(row.verdict)}, ${esc(scheduleOf(row))}, identity ${esc(row.machineIdentity)}</li>`,
    ),
    '</ol>',
    '</section>',
  ].join('\n');
}

function recordingSection(
  model: InvestigationModel,
  webm: Buffer,
  spec: Json,
  poster: Frame,
): string {
  return [
    `<section class="project" id="recording" data-section="recording">`,
    '<p class="label">03 Generated evidence replay</p>',
    '<h2>The run, rendered from its packet</h2>',
    `<p class="lede">${Number(spec.seconds)} seconds, ${arr(spec.frames).length} frames: the replay steps, the paired comparison, and the reproduction count, each frame generated from the same packets as this page.</p>`,
    '<figure class="asset">',
    `<video controls preload="metadata" aria-label="Generated evidence replay of ${esc(model.replay.runId)}" poster="${dataUri('image/svg+xml', Buffer.from(poster.svg))}" src="${dataUri('video/webm', webm)}"></video>`,
    `<figcaption><code>${esc(RECORDING_REL)}</code>, VP9 WebM, ${webm.length} bytes, sha256 <code>${sha256(webm)}</code>. Frames in <code>${esc(FRAMES_REL)}</code>; encoder settings in <code>${esc(RECORDING_SPEC_REL)}</code>.</figcaption>`,
    '</figure>',
    `<div class="prose"><p>Every frame is an SVG written by the generator. ffmpeg ${esc(RECORDING_TOOLCHAIN.ffmpeg)} with librsvg ${esc(RECORDING_TOOLCHAIN.librsvg)} encodes them with fixed settings and one thread, so the same frames give the same bytes. The check re-encodes them with exactly this toolchain, compares bytes, and fails on any other toolchain.</p></div>`,
    '</section>',
  ].join('\n');
}

const APPENDIX_FIGURE = `${FIGURES_REL}/inva-goodput.svg`;

function figureView(figure: FigureView): string {
  return [
    `<figure class="figure asset" data-figure="${esc(figure.rel)}">`,
    `<h3>${esc(figure.title)}</h3>`,
    `<div class="figure__frame" role="img" aria-label="${esc(figure.title)}">${figure.svg}</div>`,
    `<figcaption>${esc(figure.caption)} Source <code>${esc(figure.csv)}</code>.</figcaption>`,
    '</figure>',
  ].join('\n');
}

function figuresSection(model: InvestigationModel): string {
  const shown = model.figures.filter((figure) => figure.rel !== APPENDIX_FIGURE);
  return [
    `<section class="project" id="figures" data-section="figures">`,
    '<p class="label">04 Figures</p>',
    '<h2>Measured points, as M018 drew them</h2>',
    `<p class="lede">${shown.length} of the ${model.figures.length} M018 figures, embedded unchanged; the InvA throughput figure is in the appendix. Each has its source table beside it in the repository.</p>`,
    ...shown.map(figureView),
    '</section>',
  ].join('\n');
}

function tracesSection(traces: TraceFile[], texts: Map<string, string>, page: Page): string {
  return [
    `<section class="project" id="traces" data-section="traces">`,
    '<p class="label">05 Perfetto traces</p>',
    '<h2>Three traces, one per question</h2>',
    '<p class="lede">Chrome trace-event JSON that the Perfetto UI opens directly. The tracks below are drawn from the same events.</p>',
    ...traces.map((file) => {
      const name = path.posix.basename(file.rel);
      const events = file.trace.traceEvents.filter((event) => event.ph !== 'M');
      const labels = new Map(
        file.trace.traceEvents
          .filter((event) => event.ph === 'M' && event.name === 'process_name')
          .map((event) => [event.pid, String(event.args?.name ?? event.pid)]),
      );
      const runIds = arr(file.trace.otherData.runIds).map(String);
      return [
        `<figure class="trace asset" data-trace="${esc(file.rel)}">`,
        `<h3>${esc(file.title)}</h3>`,
        trackView(file),
        `<figcaption>${esc(file.description)} Runs ${runIds.map((runId) => page.run(runId)).join(', ')}.</figcaption>`,
        '<details>',
        `<summary><span>${events.length} events in <code>${esc(name)}</code></span></summary>`,
        '<ol class="events">',
        ...events.map(
          (event) =>
            `<li><span class="t">${(event.ts / 1000).toFixed(3)} ms</span><span>${esc(labels.get(event.pid) ?? String(event.pid))}: ${esc(event.name)}${event.dur === undefined ? '' : `, ${(event.dur / 1000).toFixed(3)} ms`}${event.args && Object.keys(event.args).length > 0 ? ` (${esc(argText(event.args))})` : ''}</span></li>`,
        ),
        '</ol>',
        '</details>',
        `<p class="controls"><a class="button" download="${esc(name)}" href="${dataUri('application/json', texts.get(file.rel)!)}">Save ${esc(name)}</a><code>${esc(file.rel)}</code></p>`,
        '</figure>',
      ].join('\n');
    }),
    '</section>',
  ].join('\n');
}

function claimItem(claim: ClaimView, page: Page, appendix: boolean): string {
  const reading = appendix
    ? { status: claim.status, statement: claim.statement, narrowed: false }
    : claimReading(claim.id, claim.status, claim.statement);
  return [
    `<li data-filter-item data-status="${esc(reading.status)}" data-claim="${esc(claim.id)}">`,
    '<details>',
    `<summary><span class="mono">${esc(claim.id)}</span><span>${esc(reading.statement)}</span><span class="status${reading.status === 'supported' ? ' is-supported' : ''}" data-ledger-status="${esc(claim.status)}">${esc(reading.status)}</span><span class="status">was ${esc(claim.previousStatus)}</span></summary>`,
    '<div class="body">',
    reading.narrowed
      ? `<p>Station 3 status: ${esc(claim.status)}. The recorded statement stays in <code>${esc(RECOMPUTED_CLAIMS_REL)}</code>.</p>`
      : '',
    `<p>Ledger reason: ${esc(claim.reason)}.</p>`,
    claim.statusChange === null
      ? ''
      : `<p>Changed from ${esc(String(claim.statusChange.from))} to ${esc(String(claim.statusChange.to))}: ${esc(String(claim.statusChange.justification))}</p>`,
    ...claim.findings.map(
      (finding) => `<p>M023: ${escCode(finding.finding)}: ${escCode(finding.verdict)}.</p>`,
    ),
    `<p>Machine identity proven for ${claim.identity.proven} of ${claim.identity.total} cited runs.</p>`,
    `<p>Cited runs: ${claim.runIds.length === 0 ? 'none' : claim.runIds.map((runId) => page.run(runId)).join(', ')}.</p>`,
    '</div>',
    '</details>',
    '</li>',
  ].join('');
}

function ledgerSection(model: InvestigationModel, page: Page): string {
  const current = model.claims.filter((claim) => !isAppendixClaim(claim.id));
  const shownStatus = (claim: ClaimView): string =>
    claimReading(claim.id, claim.status, claim.statement).status;
  const statuses = [...new Set(current.map(shownStatus))];
  const counted = (status: string): number =>
    current.filter((claim) => shownStatus(claim) === status).length;
  return [
    `<section class="project" id="ledger" data-section="ledger" data-filter-root>`,
    '<p class="label">06 Claim ledger</p>',
    `<h2>${current.length} claims, three of them narrowed</h2>`,
    `<p class="lede">Statuses recomputed at Station 3 and checked in the M023 adversarial review. ${ledgerChanges(model.claims)} The readings of SWARM-009, SWARM-011, and SWARM-013 are narrowed for Effective Access Diagnostics, and the recorded wording stays in <code>${esc(RECOMPUTED_CLAIMS_REL)}</code>. The other ${model.claims.length - current.length} ledger claims are in the appendix.</p>`,
    '<div class="controls" role="group" aria-label="Status">',
    `<button type="button" data-filter-key="status" data-filter-value="all" aria-pressed="true">All ${current.length}</button>`,
    ...statuses.map(
      (status) =>
        `<button type="button" data-filter-key="status" data-filter-value="${esc(status)}" aria-pressed="false">${esc(status)} ${counted(status)}</button>`,
    ),
    '<span class="count" data-filter-count></span>',
    '</div>',
    '<ol class="claims">',
    ...current.map((claim) => claimItem(claim, page, false)),
    '</ol>',
    '</section>',
  ].join('\n');
}

function runItem(row: RunRow, page: Page): string {
  const shown = isAcyclicRun(row.runId) ? UNTESTED : row.verdict;
  return [
    `<li data-filter-item data-verdict="${esc(row.verdict)}" data-identity="${row.machineIdentity}">`,
    `<span>${page.run(row.runId)}</span>`,
    `<span class="verdict${row.verdict === 'FAIL' ? ' is-fail' : ''}">${esc(shown)}</span>`,
    `<span>${esc(row.workOrder)} ${esc(row.host)}<br>identity ${row.machineIdentity}</span>`,
    `<span class="why">${esc(row.reason)}<br><code>${esc(row.sourcePath)}</code></span>`,
    '</li>',
  ].join('');
}

function runsSection(model: InvestigationModel, page: Page): string {
  const r = model.replay;
  const verdicts = ['PASS', 'FAIL', 'INCONCLUSIVE'];
  const listed = model.runs.filter((row) => row.workOrder !== APPENDIX_WORK_ORDER);
  const count = (verdict: string): number => listed.filter((row) => row.verdict === verdict).length;
  return [
    `<section class="project" id="runs" data-section="runs" data-filter-root>`,
    '<p class="label">07 Runs</p>',
    `<h2>${model.runs.length} verified runs</h2>`,
    `<p class="lede">${listed.length} listed here: ${verdicts.map((verdict) => `${count(verdict)} ${verdict}`).join(', ')}; the ${model.runs.length - listed.length} ${APPENDIX_WORK_ORDER} live-route probes are in the appendix. Verify rejected none, and every FAIL and INCONCLUSIVE run stays in the ledger. Acyclic runs read ${UNTESTED}; their recorded verdict is INCONCLUSIVE.</p>`,
    '<div class="controls" role="group" aria-label="Verdict">',
    `<button type="button" data-filter-key="verdict" data-filter-value="all" aria-pressed="true">All ${listed.length}</button>`,
    ...verdicts.map(
      (verdict) =>
        `<button type="button" data-filter-key="verdict" data-filter-value="${verdict}" aria-pressed="false">${verdict} ${count(verdict)}</button>`,
    ),
    '</div>',
    '<div class="controls" role="group" aria-label="Machine identity">',
    '<button type="button" data-filter-key="identity" data-filter-value="all" aria-pressed="true">Any identity</button>',
    `<button type="button" data-filter-key="identity" data-filter-value="proven" aria-pressed="false">Proven ${listed.filter((row) => row.machineIdentity === 'proven').length}</button>`,
    '<input class="search" type="search" data-filter-search aria-label="Filter runs by text" placeholder="Run, host, or reason">',
    '<span class="count" data-filter-count></span>',
    '</div>',
    '<ol class="runs">',
    ...listed.map((row) => runItem(row, page)),
    '</ol>',
    '<div class="identity">',
    '<h3>Machine identity</h3>',
    `<p class="note">Proven only for ${page.run(r.runId)}: its packet records the machine-id hash, boot_id, hostname, CPU model, and vCPU count, and the reader’s startId places it on that boot. The other ${model.runs.length - model.facts.provenRunIds.length} runs record no machine-id or boot_id.</p>`,
    '<dl class="spec">',
    `<div><dt>boot_id</dt><dd><code>${esc(r.identity.bootId)}</code></dd></div>`,
    `<div><dt>Hostname</dt><dd>${esc(r.identity.hostname)}</dd></div>`,
    `<div><dt>CPU</dt><dd>${r.identity.vcpuCount} vCPUs, ${esc(r.identity.cpuModel)}</dd></div>`,
    `<div><dt>Boot check</dt><dd>${r.boot.deltaMs} ms of ${r.boot.toleranceMs} ms</dd></div>`,
    '</dl>',
    '</div>',
    '</section>',
  ].join('\n');
}

function appendixSection(model: InvestigationModel, page: Page): string {
  const demoted = model.claims.filter((claim) => isAppendixClaim(claim.id));
  const live = model.runs.filter((row) => row.workOrder === APPENDIX_WORK_ORDER);
  return [
    `<section class="project" id="appendix" data-section="appendix">`,
    '<p class="label">08 Appendix</p>',
    '<h2>Demoted claims and live-route probes</h2>',
    `<p class="lede">${esc(APPENDIX_NOTE)}</p>`,
    `<ol class="claims">${demoted.map((claim) => claimItem(claim, page, true)).join('')}</ol>`,
    ...model.figures
      .filter((figure) => figure.rel === APPENDIX_FIGURE)
      .map((figure) => `<div class="appendix__part">${figureView(figure)}</div>`),
    '<div class="appendix__part">',
    `<h3>${esc(APPENDIX_WORK_ORDER)} live-route probes</h3>`,
    `<ol class="runs">${live.map((row) => runItem(row, page)).join('')}</ol>`,
    '</div>',
    '</section>',
  ].join('\n');
}

function footer(traces: TraceFile[]): string {
  const from = path.posix.dirname(HTML_REL);
  const link = (rel: string, label: string): string =>
    `<li><a href="${esc(path.posix.relative(from, rel))}">${esc(label)}</a></li>`;
  return [
    '<footer class="cf">',
    '<div class="cf__inner">',
    '<div class="cf__cols">',
    '<div><h3>Evidence</h3><ul>',
    link(RESULTS_REL, 'RESULTS.md'),
    link(SUMMARY_REL, 'summary.json'),
    link(LEAK_WITNESS_REL, 'Leak witness'),
    '</ul></div>',
    '<div><h3>Traces</h3><ul>',
    ...traces.map((file) => link(file.rel, path.posix.basename(file.rel))),
    '</ul></div>',
    '<div><h3>Generated evidence replay</h3><ul>',
    link(RECORDING_REL, 'evidence-replay.webm (generated)'),
    link(RECORDING_SPEC_REL, 'recording.json'),
    link(MANIFEST_REL, 'manifest.json'),
    '</ul></div>',
    '</div>',
    '<p class="cf__sign">Generated by swarm-m019 from the packets M018 verified. Interpretation and publication are decided by Vaibhav.</p>',
    '<p class="cf__word" aria-hidden="true">Swarm Observatory</p>',
    '</div>',
    '</footer>',
  ].join('\n');
}

function renderHtml(
  model: InvestigationModel,
  cite: Citations,
  traces: TraceFile[],
  traceTexts: Map<string, string>,
  webm: Buffer,
  spec: Json,
  poster: Frame,
): string {
  const page = new Page(cite);
  const title =
    model.firstScreen === 'verified finding'
      ? 'Swarm Observatory (historical record): Gemini CLI effective-access discrepancy'
      : 'Swarm Observatory (historical record): awaiting measurement';
  const nav = [
    ['replay', 'Replay'],
    ['compare', 'Compare'],
    ['recording', 'Recording'],
    ['figures', 'Figures'],
    ['traces', 'Traces'],
    ['ledger', 'Ledger'],
    ['runs', 'Runs'],
  ];
  return [
    '<!doctype html>',
    '<html lang="en">',
    '<head>',
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<meta name="generator" content="${M019_GENERATOR}">`,
    `<title>${esc(title)}</title>`,
    `<style>\n${tokenCss()}\n${CSS.trim()}\n</style>`,
    '</head>',
    '<body>',
    '<div class="sheet">',
    '<header class="top">',
    '<span class="top__mark">Swarm Observatory</span>',
    `<nav aria-label="Sections">${nav.map(([id, label]) => `<a href="#${id}">${label}</a>`).join('')}</nav>`,
    '</header>',
    `<aside class="notice" role="note" data-notice="historical"><p class="label">${esc(HISTORICAL_NOTICE.title)}</p><p>${esc(HISTORICAL_NOTICE.body)}</p></aside>`,
    '<main>',
    heroSection(model, page),
    replaySection(model, page),
    compareSection(model, page),
    breakSection(model, page),
    recordingSection(model, webm, spec, poster),
    figuresSection(model),
    tracesSection(traces, traceTexts, page),
    ledgerSection(model, page),
    runsSection(model, page),
    appendixSection(model, page),
    '</main>',
    '</div>',
    footer(traces),
    `<script>\n${SCRIPT.trim()}\n</script>`,
    '</body>',
    '</html>',
    '',
  ].join('\n');
}

/** Visible text of the page: tags, scripts, styles, inline SVG markup, and data URIs removed. */
export function visibleText(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/g, ' ')
    .replace(/<style[\s\S]*?<\/style>/g, ' ')
    .replace(/data:[a-z/+-]+;base64,[A-Za-z0-9+/=]+/g, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Run ids the page renders as runs, from `data-run` attributes. */
export function renderedRunIds(html: string): string[] {
  const out = new Set<string>();
  for (const match of html.matchAll(/data-run="([^"]+)"/g)) {
    out.add(match[1]!);
  }
  return [...out].sort();
}

function runIdTokens(text: string): string[] {
  return [
    ...new Set(
      text
        .split(/[\s,;:()“”"'’]+/)
        .map((token) => token.replace(/\.$/, ''))
        .filter((token) => RUN_ID_TOKEN.test(token) && !token.endsWith('-goodput')),
    ),
  ].sort();
}

function assertClean(files: Record<string, string>, verified: Set<string>): void {
  const secrets = SECRET_ENV_NAMES.map((name) => process.env[name]).filter(
    (value): value is string => typeof value === 'string' && value.length >= 8,
  );
  for (const [rel, content] of Object.entries(files)) {
    if (secrets.some((secret) => content.includes(secret)) || SECRET_PATTERN.test(content)) {
      throw new Error(`${rel} contains a secret value`);
    }
  }
  const html = files[HTML_REL]!;
  const text = visibleText(html);
  const placeholder = PLACEHOLDER.exec(text);
  if (placeholder !== null) {
    throw new Error(`the investigation renders placeholder text "${placeholder[0]}"`);
  }
  const unverified = [...renderedRunIds(html), ...runIdTokens(text)].filter(
    (runId) => !verified.has(runId),
  );
  if (unverified.length > 0) {
    throw new Error(`cited run ids are not verified: ${[...new Set(unverified)].join(', ')}`);
  }
  if (
    /(?:src|href)="(?:https?:)?\/\//.test(html) ||
    /<link\b|@import|url\(\s*["']?https?:/.test(html)
  ) {
    throw new Error('the investigation loads an external resource');
  }
}

export interface M019Build {
  files: Record<string, string>;
  spec: string;
  frames: Frame[];
  webm: Buffer;
}

function build(
  repoRoot: string,
  loadVerifyInput: (repoRoot: string) => VerifyInput,
  webmFor: (frames: Frame[], spec: string) => Buffer,
): M019Build {
  const { model, sources, cite } = loadModel(repoRoot, loadVerifyInput);
  const traces = [leakTrace(model), flagTrace(model), hostTrace(model)];
  const files: Record<string, string> = {};
  const traceTexts = new Map<string, string>();
  for (const file of traces) {
    for (const runId of arr(file.trace.otherData.runIds).map(String)) {
      cite.run(runId);
    }
    const text = `${JSON.stringify(file.trace, null, 2)}\n`;
    traceTexts.set(file.rel, text);
    files[file.rel] = text;
  }
  const frames = recordingFrames(model);
  for (const frame of frames) {
    files[`${FRAMES_REL}/${frame.file}`] = frame.svg;
  }
  const specJson = recordingSpec(model, frames);
  const spec = `${JSON.stringify(specJson, null, 2)}\n`;
  files[RECORDING_SPEC_REL] = spec;
  const webm = webmFor(frames, spec);
  files[HTML_REL] = renderHtml(model, cite, traces, traceTexts, webm, specJson, frames[0]!);
  const verified = new Set(model.runs.map((row) => row.runId));
  const outputs = [
    HTML_REL,
    MANIFEST_REL,
    RECORDING_REL,
    RECORDING_RENDER_REL,
    ...Object.keys(files).filter((rel) => rel !== HTML_REL),
  ].sort();
  const manifest = {
    workOrder: 'M019',
    generator: M019_GENERATOR,
    metricSource: 'generated',
    html: HTML_REL,
    firstScreen: model.firstScreen,
    finding:
      model.firstScreen === 'verified finding'
        ? {
            claim: FINDING_CLAIM,
            status: model.facts.claimStatus,
            leakReview: model.facts.leakVerdict,
            denialReview: model.facts.denialVerdict,
            leakedHosts: model.facts.leakedHosts,
            deniedHosts: model.facts.deniedHosts,
            reproduced: model.reproduction.reproduced,
            runs: model.reproduction.runs,
          }
        : null,
    publication: 'pending Vaibhav',
    verify: { ok: true, m018Regenerates: true, inputsMatchM018: true },
    citedRunIdsVerified: true,
    claims: Object.fromEntries(model.claims.map((claim) => [claim.id, claim.status])),
    machineIdentity: { provenRunIds: model.facts.provenRunIds },
    citedRunIds: [...cite.cited].sort(),
    recording: {
      path: RECORDING_REL,
      sha256: sha256(webm),
      bytes: webm.length,
      frames: frames.length,
      spec: RECORDING_SPEC_REL,
      render: RECORDING_RENDER_REL,
    },
    traces: traces.map((file) => file.rel),
    designSystem: DESIGN_FACTORY,
    lookcheck: {
      record: LOOKCHECK_REL,
      firstScreenScreenshot: FIRST_SCREEN_SCREENSHOT_REL,
    },
    outputs,
    inputs: [...sources.hashes.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([rel, hash]) => ({ path: rel, sha256: hash })),
  };
  files[MANIFEST_REL] = `${JSON.stringify(manifest, null, 2)}\n`;
  assertClean(files, verified);
  for (const runId of cite.cited) {
    if (!verified.has(runId)) {
      throw new Error(`cited run ${runId} is not a verified run`);
    }
  }
  return {
    files: Object.fromEntries(Object.entries(files).sort(([a], [b]) => a.localeCompare(b))),
    spec,
    frames,
    webm,
  };
}

function renderRecord(spec: string, webm: Buffer): string {
  return `${JSON.stringify(
    {
      workOrder: 'M019',
      generator: M019_GENERATOR,
      recording: RECORDING_REL,
      specSha256: sha256(spec),
      sha256: sha256(webm),
      bytes: webm.length,
      toolchain: RECORDING_TOOLCHAIN,
    },
    null,
    2,
  )}\n`;
}

export function writeM019(
  repoRoot: string,
  loadVerifyInput: (repoRoot: string) => VerifyInput,
): string[] {
  requirePinnedToolchain('rendering the recording');
  let render = '';
  const result = build(repoRoot, loadVerifyInput, (frames, spec) => {
    const webm = encodeRecording(frames);
    render = renderRecord(spec, webm);
    return webm;
  });
  fs.rmSync(path.join(repoRoot, INVESTIGATION_DIR_REL), { recursive: true, force: true });
  const written: Record<string, string | Buffer> = {
    ...result.files,
    [RECORDING_REL]: result.webm,
    [RECORDING_RENDER_REL]: render,
  };
  for (const [rel, content] of Object.entries(written)) {
    const abs = path.join(repoRoot, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  }
  return Object.keys(written).sort();
}

function listFiles(abs: string, rel: string, out: string[]): void {
  if (!fs.existsSync(abs)) {
    return;
  }
  for (const entry of fs.readdirSync(abs, { withFileTypes: true })) {
    const childRel = `${rel}/${entry.name}`;
    if (entry.isDirectory()) {
      listFiles(path.join(abs, entry.name), childRel, out);
    } else {
      out.push(childRel);
    }
  }
}

export interface M019Check {
  files: string[];
  recordingReencoded: boolean;
}

export function checkM019(
  repoRoot: string,
  loadVerifyInput: (repoRoot: string) => VerifyInput,
  /** `reencode: false` checks only the recorded hashes and reports `recordingReencoded: false`; the CLI and gate never use it. */
  options: { reencode?: boolean } = {},
): M019Check {
  const webmAbs = path.join(repoRoot, RECORDING_REL);
  const renderAbs = path.join(repoRoot, RECORDING_RENDER_REL);
  if (!fs.existsSync(webmAbs) || !fs.existsSync(renderAbs)) {
    throw new Error(
      `missing generated file ${fs.existsSync(webmAbs) ? RECORDING_RENDER_REL : RECORDING_REL}`,
    );
  }
  const stored = fs.readFileSync(webmAbs);
  const render = JSON.parse(fs.readFileSync(renderAbs, 'utf8')) as Json;
  if (JSON.stringify(render.toolchain) !== JSON.stringify(RECORDING_TOOLCHAIN)) {
    throw new Error(
      `${RECORDING_RENDER_REL} does not record the pinned toolchain: ${requiredToolchainText()}`,
    );
  }
  const reencode = options.reencode !== false;
  if (reencode) {
    requirePinnedToolchain('checking the recording');
  }
  let reencoded = false;
  const result = build(repoRoot, loadVerifyInput, (frames, spec) => {
    if (render.specSha256 !== sha256(spec)) {
      throw new Error('the recording was not rendered from the current frames');
    }
    if (render.sha256 !== sha256(stored) || render.bytes !== stored.length) {
      throw new Error('the recording does not match the sha256 recorded when it was rendered');
    }
    if (reencode) {
      if (!encodeRecording(frames).equals(stored)) {
        throw new Error('the recording does not re-render from its frames');
      }
      reencoded = true;
    }
    return stored;
  });
  for (const [rel, content] of Object.entries(result.files)) {
    const abs = path.join(repoRoot, rel);
    if (!fs.existsSync(abs)) {
      throw new Error(`missing generated file ${rel}`);
    }
    if (fs.readFileSync(abs, 'utf8') !== content) {
      throw new Error(`${rel} does not regenerate from the verified files`);
    }
  }
  const onDisk: string[] = [];
  listFiles(path.join(repoRoot, INVESTIGATION_DIR_REL), INVESTIGATION_DIR_REL, onDisk);
  const known = new Set([...Object.keys(result.files), RECORDING_REL, RECORDING_RENDER_REL]);
  const stray = onDisk.filter((rel) => !known.has(rel));
  if (stray.length > 0) {
    throw new Error(`file not produced by the generator: ${stray.join(', ')}`);
  }
  return { files: [...known].sort(), recordingReencoded: reencoded };
}

/** The stored lookcheck must describe the current HTML and its screenshots must exist. */
export function checkLookcheck(repoRoot: string): string[] {
  const abs = path.join(repoRoot, LOOKCHECK_REL);
  if (!fs.existsSync(abs)) {
    throw new Error(`missing lookcheck ${LOOKCHECK_REL}`);
  }
  const record = JSON.parse(fs.readFileSync(abs, 'utf8')) as Json;
  const html = fs.readFileSync(path.join(repoRoot, HTML_REL));
  if (record.htmlSha256 !== sha256(html)) {
    throw new Error('the lookcheck was taken on a different investigation.html');
  }
  if (record.firstScreenVisible !== true) {
    throw new Error('the lookcheck does not show the first screen in the first frame');
  }
  const shots = arr(record.screenshots).map((row) => String(rec(row).path));
  if (!shots.includes(FIRST_SCREEN_SCREENSHOT_REL)) {
    throw new Error('the lookcheck does not include the desktop first-screen screenshot');
  }
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
  for (const rel of shots) {
    const shot = path.join(repoRoot, rel);
    if (!fs.existsSync(shot) || !fs.readFileSync(shot).subarray(0, 4).equals(png)) {
      throw new Error(`lookcheck screenshot ${rel} is missing or not a PNG`);
    }
  }
  return shots;
}
