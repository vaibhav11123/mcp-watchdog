/**
 * Scripted-fixture calibration for M011, M012, and M013.
 * Packets are written from live fixture runs. Measurements are generated
 * from those runs. Calibration is not the public campaign.
 */

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { childEnv } from '../hygiene/childEnv';
import {
  failureBlastRadius,
  resourceAmplification,
  resourceReclamation,
  successfulStartupAmplification,
} from './metrics';
import { scoreFailureContainment, scoreWorkerIsolation } from './oracles';
import { readLinuxProcess, sampleLinuxTree } from './processIdentity';

export const CALIBRATION_MACHINE_ID = 'cursor-cloud-agent-vm';
export const CALIBRATION_GENERATOR = 'swarm-calibrate';

const FIXTURE_REL = path.join(
  'packages',
  'reliability-bench',
  'src',
  'stdio',
  'calibrationFixtureMain.ts',
);
const CAL_DIR = path.join('reproductions', 'swarm-study', 'calibration');

export type CalibrationId = 'M011' | 'M012' | 'M013';

interface TranscriptEvent {
  workerId: string;
  pid: number;
  startId: string;
  method: string;
  atMs: number;
}

interface ProcessSample {
  workerId: string;
  pid: number;
  startId: string;
  rssKib: number;
}

interface FixtureHandle {
  workerId: string;
  child: ChildProcessWithoutNullStreams;
  pid: number;
  startId: string;
  startedAt: number;
  buffer: { text: string };
  transcript: TranscriptEvent[];
}

export interface CalibrationPacket {
  workOrder: CalibrationId;
  kind: 'calibration';
  label: 'calibration';
  campaign: 'fixture-calibration';
  publicCampaign: false;
  machineId: typeof CALIBRATION_MACHINE_ID;
  runId: string;
  generator: typeof CALIBRATION_GENERATOR;
  metricSource: 'generated';
  fixture: {
    kind: 'scripted';
    entry: string;
  };
  mcpTranscript: TranscriptEvent[];
  processSamples: ProcessSample[];
  samples: Record<string, unknown>;
  metrics: Record<string, unknown>;
  notes: string[];
}

function rssKib(pid: number): number {
  try {
    const status = fs.readFileSync(path.join('/proc', String(pid), 'status'), 'utf8');
    const match = /^VmRSS:\s+(\d+)\s+kB$/m.exec(status);
    return match ? Number(match[1]) : 0;
  } catch {
    return 0;
  }
}

function encode(message: unknown): string {
  return `${JSON.stringify(message)}\n`;
}

async function readMessage(
  handle: FixtureHandle,
  timeoutMs: number,
): Promise<Record<string, unknown>> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const newline = handle.buffer.text.indexOf('\n');
    if (newline >= 0) {
      const line = handle.buffer.text.slice(0, newline).trim();
      handle.buffer.text = handle.buffer.text.slice(newline + 1);
      if (line.length > 0) {
        return JSON.parse(line) as Record<string, unknown>;
      }
      continue;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`timeout waiting for fixture ${handle.workerId}`);
}

function tsxCli(repoRoot: string): string {
  return path.join(repoRoot, 'node_modules', 'tsx', 'dist', 'cli.mjs');
}

async function startFixture(
  repoRoot: string,
  workerId: string,
  memoryPath: string,
  extraEnv: Record<string, string> = {},
): Promise<FixtureHandle> {
  const startedAt = Date.now();
  const child = spawn(process.execPath, [tsxCli(repoRoot), path.join(repoRoot, FIXTURE_REL)], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: childEnv({
      extra: {
        CALIBRATION_WORKER_ID: workerId,
        CALIBRATION_MEMORY_PATH: memoryPath,
        ...extraEnv,
      },
    }),
  }) as ChildProcessWithoutNullStreams;
  if (child.pid === undefined) {
    throw new Error(`fixture ${workerId} did not start`);
  }
  const identity = readLinuxProcess(child.pid);
  if (identity === null) {
    child.kill('SIGKILL');
    throw new Error(`fixture ${workerId} has no process identity`);
  }
  const handle: FixtureHandle = {
    workerId,
    child,
    pid: child.pid,
    startId: identity.startId,
    startedAt,
    buffer: { text: '' },
    transcript: [],
  };
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => {
    handle.buffer.text += chunk;
  });
  child.stdin.write(
    encode({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'mcp-watchdog-calibration', version: '0.6.1' },
      },
    }),
  );
  await readMessage(handle, 8_000);
  handle.transcript.push({
    workerId,
    pid: handle.pid,
    startId: handle.startId,
    method: 'initialize',
    atMs: Date.now(),
  });
  child.stdin.write(encode({ jsonrpc: '2.0', method: 'notifications/initialized' }));
  return handle;
}

async function listTools(
  handle: FixtureHandle,
  timeoutMs: number,
): Promise<{ listed: boolean; spawnToListMs: number }> {
  handle.child.stdin.write(encode({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }));
  try {
    await readMessage(handle, timeoutMs);
    handle.transcript.push({
      workerId: handle.workerId,
      pid: handle.pid,
      startId: handle.startId,
      method: 'tools/list',
      atMs: Date.now(),
    });
    return { listed: true, spawnToListMs: Math.max(1, Date.now() - handle.startedAt) };
  } catch {
    return { listed: false, spawnToListMs: Math.max(1, Date.now() - handle.startedAt) };
  }
}

async function callTool(
  handle: FixtureHandle,
  name: string,
  args: Record<string, unknown>,
  timeoutMs = 5_000,
): Promise<string> {
  handle.child.stdin.write(
    encode({
      jsonrpc: '2.0',
      id: Date.now(),
      method: 'tools/call',
      params: { name, arguments: args },
    }),
  );
  const message = await readMessage(handle, timeoutMs);
  handle.transcript.push({
    workerId: handle.workerId,
    pid: handle.pid,
    startId: handle.startId,
    method: `tools/call:${name}`,
    atMs: Date.now(),
  });
  const result = message.result as { content?: Array<{ text?: string }> } | undefined;
  return result?.content?.[0]?.text ?? '';
}

function sampleHandle(handle: FixtureHandle): ProcessSample {
  return {
    workerId: handle.workerId,
    pid: handle.pid,
    startId: handle.startId,
    rssKib: rssKib(handle.pid),
  };
}

function stopFixture(handle: FixtureHandle): void {
  if (!handle.child.killed) {
    handle.child.kill('SIGTERM');
  }
}

function writePacket(repoRoot: string, fileName: string, packet: CalibrationPacket): string {
  const dir = path.join(repoRoot, CAL_DIR);
  fs.mkdirSync(dir, { recursive: true });
  const abs = path.join(dir, fileName);
  fs.writeFileSync(abs, `${JSON.stringify(packet, null, 2)}\n`);
  return abs;
}

function basePacket(
  workOrder: CalibrationId,
  runId: string,
  transcript: TranscriptEvent[],
  samples: ProcessSample[],
  raw: Record<string, unknown>,
  metrics: Record<string, unknown>,
  notes: string[],
): CalibrationPacket {
  return {
    workOrder,
    kind: 'calibration',
    label: 'calibration',
    campaign: 'fixture-calibration',
    publicCampaign: false,
    machineId: CALIBRATION_MACHINE_ID,
    runId,
    generator: CALIBRATION_GENERATOR,
    metricSource: 'generated',
    fixture: { kind: 'scripted', entry: FIXTURE_REL },
    mcpTranscript: transcript,
    processSamples: samples,
    samples: raw,
    metrics: {
      metricSource: 'generated',
      generator: CALIBRATION_GENERATOR,
      ...metrics,
    },
    notes,
  };
}

export async function calibrateAmplification(repoRoot: string): Promise<CalibrationPacket> {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-cal-amp-'));
  const transcript: TranscriptEvent[] = [];
  const processSamples: ProcessSample[] = [];
  const one = await startFixture(repoRoot, 'amp-one', path.join(tmp, 'one.json'));
  const oneList = await listTools(one, 5_000);
  if (!oneList.listed) {
    stopFixture(one);
    throw new Error('one-worker fixture never listed tools');
  }
  const oneSample = sampleHandle(one);
  processSamples.push(oneSample);
  transcript.push(...one.transcript);
  stopFixture(one);

  const workers: FixtureHandle[] = [];
  for (let i = 0; i < 4; i += 1) {
    workers.push(await startFixture(repoRoot, `amp-${i}`, path.join(tmp, `w${i}.json`)));
  }
  const listed = await Promise.all(workers.map((worker) => listTools(worker, 5_000)));
  for (const worker of workers) {
    processSamples.push(sampleHandle(worker));
    transcript.push(...worker.transcript);
  }
  const failed = await startFixture(repoRoot, 'amp-fail', path.join(tmp, 'fail.json'), {
    CALIBRATION_FAIL_LIST: '1',
  });
  const failedList = await listTools(failed, 400);
  processSamples.push(sampleHandle(failed));
  transcript.push(...failed.transcript);

  const workerSamples = [
    ...listed.map((row) => ({ listedTools: row.listed, spawnToListMs: row.spawnToListMs })),
    { listedTools: failedList.listed, spawnToListMs: failedList.spawnToListMs },
  ];
  const startup = successfulStartupAmplification({
    oneWorkerSpawnToListMs: oneList.spawnToListMs,
    workers: workerSamples,
  });
  const peakOwnedProcessCount = workers.length;
  const peakRss = workers.reduce((sum, worker) => sum + rssKib(worker.pid), 0);
  const resources = resourceAmplification({
    peakOwnedProcessCount,
    peakRssKibSumUpperBound: Math.max(1, peakRss),
    oneWorkerProcessCount: 1,
    oneWorkerRssKibSumUpperBound: Math.max(1, oneSample.rssKib),
  });

  for (const worker of workers) {
    stopFixture(worker);
  }
  stopFixture(failed);

  return basePacket(
    'M011',
    `m011-${Date.now()}`,
    transcript,
    processSamples,
    {
      oneWorkerSpawnToListMs: oneList.spawnToListMs,
      workers: workerSamples,
      peakOwnedProcessCount,
      peakRssKibSumUpperBound: Math.max(1, peakRss),
      oneWorkerProcessCount: 1,
      oneWorkerRssKibSumUpperBound: Math.max(1, oneSample.rssKib),
    },
    {
      formula: startup.formula,
      observationBoundary: startup.observationBoundary,
      missingDataRule: startup.missingDataRule,
      successfulStartupAmplification: startup.successfulStartupAmplification,
      startupFailureRate: startup.startupFailureRate,
      wastedStartupWorkMs: startup.wastedStartupWorkMs,
      processAmplification: resources.processAmplification,
      rssAmplification: resources.rssAmplification,
      rssLabel: resources.rssLabel,
    },
    [
      'Scripted fixture calibration for amplification.',
      'Measurements were generated from live fixture spawn-to-tools/list timings and RSS samples.',
    ],
  );
}

async function isolationCase(
  repoRoot: string,
  tmp: string,
  name: string,
  sharing: 'private' | 'shared',
  shareStore: boolean,
): Promise<{
  sharing: 'private' | 'shared';
  writes: Array<{ workerId: string; key: string; value: string }>;
  reads: Array<{ workerId: string; key: string; value: string | null }>;
  transcript: TranscriptEvent[];
  processSamples: ProcessSample[];
}> {
  const storeA = path.join(tmp, `${name}-a.json`);
  const storeB = shareStore ? storeA : path.join(tmp, `${name}-b.json`);
  const a = await startFixture(repoRoot, `${name}-a`, storeA);
  const b = await startFixture(repoRoot, `${name}-b`, storeB);
  await listTools(a, 5_000);
  await listTools(b, 5_000);
  const value = `${name}-secret`;
  await callTool(a, 'write', { key: 'token', value });
  const readB = await callTool(b, 'read', { key: 'token' });
  const readA = await callTool(a, 'read', { key: 'token' });
  const result = {
    sharing,
    writes: [{ workerId: a.workerId, key: 'token', value }],
    reads: [
      { workerId: a.workerId, key: 'token', value: readA === 'null' ? null : readA },
      { workerId: b.workerId, key: 'token', value: readB === 'null' ? null : readB },
    ],
    transcript: [...a.transcript, ...b.transcript],
    processSamples: [sampleHandle(a), sampleHandle(b)],
  };
  stopFixture(a);
  stopFixture(b);
  return result;
}

export async function calibrateIsolation(repoRoot: string): Promise<CalibrationPacket> {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-cal-iso-'));
  const privateCase = await isolationCase(repoRoot, tmp, 'private', 'private', false);
  const sharedCase = await isolationCase(repoRoot, tmp, 'shared', 'shared', true);
  const leakCase = await isolationCase(repoRoot, tmp, 'leak', 'private', true);
  const scored = {
    private: scoreWorkerIsolation(privateCase),
    shared: scoreWorkerIsolation(sharedCase),
    leak: scoreWorkerIsolation(leakCase),
  };
  return basePacket(
    'M012',
    `m012-${Date.now()}`,
    [...privateCase.transcript, ...sharedCase.transcript, ...leakCase.transcript],
    [...privateCase.processSamples, ...sharedCase.processSamples, ...leakCase.processSamples],
    {
      private: {
        sharing: privateCase.sharing,
        writes: privateCase.writes,
        reads: privateCase.reads,
      },
      shared: {
        sharing: sharedCase.sharing,
        writes: sharedCase.writes,
        reads: sharedCase.reads,
      },
      leak: {
        sharing: leakCase.sharing,
        writes: leakCase.writes,
        reads: leakCase.reads,
      },
    },
    {
      formula:
        'if the configuration requested sharing, record shared; if the configuration requested privacy and a private write is visible to another worker, record FAIL',
      observationBoundary: 'private or shared fixture write through sibling read',
      missingDataRule: 'documented sharing is not scored as a private-state leak',
      privateVerdict: scored.private.verdict,
      privateApplied: scored.private.applied,
      sharedVerdict: scored.shared.verdict,
      sharedApplied: scored.shared.applied,
      leakVerdict: scored.leak.verdict,
      leakApplied: scored.leak.applied,
    },
    [
      'Scripted fixture calibration for isolation.',
      'Private, documented sharing, and miswired leak cases were run on live fixtures.',
    ],
  );
}

async function runSiblings(
  repoRoot: string,
  tmp: string,
  prefix: string,
  killOwner: boolean,
): Promise<{
  owner: FixtureHandle;
  siblings: FixtureHandle[];
  outcomes: Array<{
    workerId: string;
    sharedFailedResource: boolean;
    outcomeChanged: boolean;
    stalled: boolean;
  }>;
  transcript: TranscriptEvent[];
  processSamples: ProcessSample[];
}> {
  const owner = await startFixture(
    repoRoot,
    `${prefix}-owner`,
    path.join(tmp, `${prefix}-owner.json`),
    {
      CALIBRATION_HOLD_WORK: killOwner ? '1' : '0',
    },
  );
  const independentA = await startFixture(
    repoRoot,
    `${prefix}-sib-a`,
    path.join(tmp, `${prefix}-a.json`),
  );
  const independentB = await startFixture(
    repoRoot,
    `${prefix}-sib-b`,
    path.join(tmp, `${prefix}-b.json`),
  );
  const shared = await startFixture(
    repoRoot,
    `${prefix}-shared`,
    path.join(tmp, `${prefix}-owner.json`),
  );
  const siblings = [independentA, independentB, shared];
  await listTools(owner, 5_000);
  for (const sibling of siblings) {
    await listTools(sibling, 5_000);
  }
  if (killOwner) {
    owner.child.stdin.write(
      encode({
        jsonrpc: '2.0',
        id: 9,
        method: 'tools/call',
        params: { name: 'work', arguments: {} },
      }),
    );
    await new Promise((resolve) => setTimeout(resolve, 50));
    owner.child.kill('SIGKILL');
  } else {
    await callTool(owner, 'work', {});
  }
  const outcomes = [];
  for (const sibling of siblings) {
    let completed = false;
    try {
      const text = await callTool(sibling, 'work', {}, 2_000);
      completed = text.startsWith('ok:');
    } catch {
      completed = false;
    }
    outcomes.push({
      workerId: sibling.workerId,
      sharedFailedResource: sibling.workerId.endsWith('-shared'),
      outcomeChanged: !completed,
      stalled: !completed,
    });
  }
  const handles = [owner, ...siblings];
  return {
    owner,
    siblings,
    outcomes,
    transcript: handles.flatMap((handle) => handle.transcript),
    processSamples: handles.map((handle) => sampleHandle(handle)),
  };
}

export async function calibrateFault(repoRoot: string): Promise<CalibrationPacket> {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-cal-fault-'));
  const control = await runSiblings(repoRoot, tmp, 'control', false);
  const fault = await runSiblings(repoRoot, tmp, 'fault', true);
  const blast = failureBlastRadius({
    siblings: fault.outcomes,
    controlSiblings: control.outcomes,
  });
  const containment = scoreFailureContainment({
    faultOwnerId: fault.owner.workerId,
    siblings: fault.outcomes,
    controlSiblings: control.outcomes,
  });

  const retained = fault.siblings.map((handle) => handle.workerId);
  const retainedPids = new Set(fault.siblings.map((handle) => handle.pid));
  const reclaimTargets = [fault.owner.workerId];
  const gracePeriodMs = 300;
  const reclaimSamples = [];
  const reclaimStart = Date.now();
  for (const atMs of [0, 100, 200, 300]) {
    const wait = reclaimStart + atMs - Date.now();
    if (wait > 0) {
      await new Promise((resolve) => setTimeout(resolve, wait));
    }
    const ownerNow = readLinuxProcess(fault.owner.pid);
    const ownerAlive = ownerNow !== null && ownerNow.startId === fault.owner.startId;
    const ownedDescendants = ownerAlive
      ? sampleLinuxTree(fault.owner.pid).filter(
          (sample) => sample.pid !== fault.owner.pid && !retainedPids.has(sample.pid),
        )
      : [];
    const countedWorkerIds = [
      ...(ownerAlive ? [fault.owner.workerId] : []),
      ...ownedDescendants.map((sample) => `fault-owner-desc-${sample.pid}`),
    ];
    const retainedAlive = fault.siblings.filter((handle) => {
      const now = readLinuxProcess(handle.pid);
      return now !== null && now.startId === handle.startId;
    }).length;
    reclaimSamples.push({
      atMs,
      ownedAlive: countedWorkerIds.length,
      retainedAlive,
      countedWorkerIds,
    });
  }
  const reclamation = resourceReclamation({
    gracePeriodMs,
    samples: reclaimSamples,
    retained,
  });

  for (const handle of [...control.siblings, control.owner, ...fault.siblings]) {
    stopFixture(handle);
  }

  return basePacket(
    'M013',
    `m013-${Date.now()}`,
    [...control.transcript, ...fault.transcript],
    [...control.processSamples, ...fault.processSamples],
    {
      siblings: fault.outcomes,
      controlSiblings: control.outcomes,
      gracePeriodMs,
      reclamationSamples: reclaimSamples,
      reclaimTargets,
      retained,
    },
    {
      formula: blast.formula,
      observationBoundary: blast.observationBoundary,
      missingDataRule: blast.missingDataRule,
      blastRadius: blast.blastRadius,
      controlBlastRadius: blast.controlBlastRadius,
      sharedDependencyWorkers: blast.sharedDependencyWorkers,
      containmentVerdict: containment.verdict,
      containmentApplied: containment.applied,
      timeToReclamationMs: reclamation.timeToReclamationMs,
      survivingOwnedProcessCount: reclamation.survivingOwnedProcessCount,
      retained: reclamation.retained,
      reclamationFormula: reclamation.formula,
    },
    [
      'Scripted fixture calibration for fault injection.',
      'A matched no-fault control ran on the same machine before the injected owner fault.',
    ],
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nearlyEqual(left: unknown, right: unknown): boolean {
  return typeof left === 'number' && typeof right === 'number' && Math.abs(left - right) < 1e-9;
}

export function checkCalibrationPacket(id: CalibrationId, packet: unknown): void {
  if (!isRecord(packet)) {
    throw new Error('calibration packet must be an object');
  }
  if (packet.kind !== 'calibration' || packet.label !== 'calibration') {
    throw new Error('packet is not labelled calibration');
  }
  if (packet.publicCampaign !== false || packet.campaign !== 'fixture-calibration') {
    throw new Error('packet is labelled as the public campaign');
  }
  if (packet.machineId !== CALIBRATION_MACHINE_ID) {
    throw new Error('packet machineId is missing');
  }
  if (packet.metricSource !== 'generated' || packet.generator !== CALIBRATION_GENERATOR) {
    throw new Error('packet uses a hand-typed metric');
  }
  if (!Array.isArray(packet.mcpTranscript) || packet.mcpTranscript.length === 0) {
    throw new Error('packet is missing a fixture transcript');
  }
  if (!Array.isArray(packet.processSamples) || packet.processSamples.length === 0) {
    throw new Error('packet is missing process samples');
  }
  if (!isRecord(packet.samples) || !isRecord(packet.metrics)) {
    throw new Error('packet is missing measurements');
  }
  if (packet.metrics.metricSource !== 'generated') {
    throw new Error('packet uses a hand-typed metric');
  }

  if (id === 'M011') {
    const one = packet.samples.oneWorkerSpawnToListMs;
    const workers = packet.samples.workers;
    if (typeof one !== 'number' || !Array.isArray(workers)) {
      throw new Error('amplification samples are missing');
    }
    const startup = successfulStartupAmplification({
      oneWorkerSpawnToListMs: one,
      workers: workers as Array<{ listedTools: boolean; spawnToListMs: number }>,
    });
    if (
      !nearlyEqual(
        packet.metrics.successfulStartupAmplification,
        startup.successfulStartupAmplification,
      ) ||
      !nearlyEqual(packet.metrics.startupFailureRate, startup.startupFailureRate) ||
      !nearlyEqual(packet.metrics.wastedStartupWorkMs, startup.wastedStartupWorkMs)
    ) {
      throw new Error('amplification measurements do not match the fixture samples');
    }
    const peakOwned = packet.samples.peakOwnedProcessCount;
    const peakRss = packet.samples.peakRssKibSumUpperBound;
    const oneCount = packet.samples.oneWorkerProcessCount;
    const oneRss = packet.samples.oneWorkerRssKibSumUpperBound;
    if (
      typeof peakOwned !== 'number' ||
      typeof peakRss !== 'number' ||
      typeof oneCount !== 'number' ||
      typeof oneRss !== 'number'
    ) {
      throw new Error('resource amplification samples are missing');
    }
    const resources = resourceAmplification({
      peakOwnedProcessCount: peakOwned,
      peakRssKibSumUpperBound: peakRss,
      oneWorkerProcessCount: oneCount,
      oneWorkerRssKibSumUpperBound: oneRss,
    });
    if (
      !nearlyEqual(packet.metrics.processAmplification, resources.processAmplification) ||
      !nearlyEqual(packet.metrics.rssAmplification, resources.rssAmplification)
    ) {
      throw new Error('resource amplification measurements do not match the fixture samples');
    }
    return;
  }

  if (id === 'M012') {
    for (const name of ['private', 'shared', 'leak'] as const) {
      const row = packet.samples[name];
      if (!isRecord(row)) {
        throw new Error(`isolation ${name} samples are missing`);
      }
      const scored = scoreWorkerIsolation({
        sharing: row.sharing as 'private' | 'shared',
        writes: row.writes as Array<{ workerId: string; key: string; value: string }>,
        reads: row.reads as Array<{ workerId: string; key: string; value: string | null }>,
      });
      if (packet.metrics[`${name}Verdict`] !== scored.verdict) {
        throw new Error(`isolation ${name} verdict does not match the fixture samples`);
      }
    }
    return;
  }

  const siblings = packet.samples.siblings;
  const control = packet.samples.controlSiblings;
  if (!Array.isArray(siblings) || !Array.isArray(control)) {
    throw new Error('fault samples are missing');
  }
  const blast = failureBlastRadius({
    siblings: siblings as Array<{
      workerId: string;
      sharedFailedResource: boolean;
      outcomeChanged: boolean;
      stalled: boolean;
    }>,
    controlSiblings: control as Array<{
      workerId: string;
      sharedFailedResource: boolean;
      outcomeChanged: boolean;
      stalled: boolean;
    }>,
  });
  if (
    !nearlyEqual(packet.metrics.blastRadius, blast.blastRadius) ||
    !nearlyEqual(packet.metrics.controlBlastRadius, blast.controlBlastRadius)
  ) {
    throw new Error('fault measurements do not match the fixture samples');
  }
  const retained = packet.samples.retained;
  const reclaimSamples = packet.samples.reclamationSamples;
  const gracePeriodMs = packet.samples.gracePeriodMs;
  if (!Array.isArray(retained) || retained.length === 0) {
    throw new Error('documented retained processes are missing');
  }
  if (!Array.isArray(reclaimSamples) || typeof gracePeriodMs !== 'number') {
    throw new Error('reclamation samples are missing');
  }
  const retainedIds = retained.map((id) => {
    if (typeof id !== 'string' || id.trim() === '') {
      throw new Error('documented retained processes are missing');
    }
    return id;
  });
  for (const sample of reclaimSamples) {
    if (!isRecord(sample) || !Array.isArray(sample.countedWorkerIds)) {
      throw new Error('reclamation samples must name the processes counted as survivors');
    }
    const counted = sample.countedWorkerIds.filter((id): id is string => typeof id === 'string');
    if (counted.some((id) => retainedIds.includes(id))) {
      throw new Error('retained processes are counted as survivors');
    }
    if (sample.ownedAlive !== counted.length) {
      throw new Error('surviving owned-process count includes processes outside the reclaim set');
    }
  }
  const reclamation = resourceReclamation({
    gracePeriodMs,
    samples: reclaimSamples as Array<{ atMs: number; ownedAlive: number }>,
    retained: retainedIds,
  });
  if (
    !nearlyEqual(packet.metrics.timeToReclamationMs, reclamation.timeToReclamationMs) ||
    !nearlyEqual(packet.metrics.survivingOwnedProcessCount, reclamation.survivingOwnedProcessCount)
  ) {
    throw new Error('reclamation measurements do not match the fixture samples');
  }
  if (
    typeof packet.metrics.survivingOwnedProcessCount === 'number' &&
    packet.metrics.survivingOwnedProcessCount >= retainedIds.length &&
    reclaimSamples.some((sample) => isRecord(sample) && sample.retainedAlive === retainedIds.length)
  ) {
    throw new Error('retained processes are counted as survivors');
  }
}

export async function calibrate(repoRoot: string, id: CalibrationId): Promise<CalibrationPacket> {
  if (id === 'M011') {
    const packet = await calibrateAmplification(repoRoot);
    writePacket(repoRoot, 'amplification.json', packet);
    return packet;
  }
  if (id === 'M012') {
    const packet = await calibrateIsolation(repoRoot);
    writePacket(repoRoot, 'isolation.json', packet);
    return packet;
  }
  const packet = await calibrateFault(repoRoot);
  writePacket(repoRoot, 'fault-injection.json', packet);
  return packet;
}

export function calibrationPacketPath(id: CalibrationId): string {
  if (id === 'M011') {
    return path.join(CAL_DIR, 'amplification.json');
  }
  if (id === 'M012') {
    return path.join(CAL_DIR, 'isolation.json');
  }
  return path.join(CAL_DIR, 'fault-injection.json');
}
