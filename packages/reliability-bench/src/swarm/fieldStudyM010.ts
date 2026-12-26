/**
 * M010 field-study split. Importable without the vscode module.
 * Installs a fixed subset once, launches the installed binary, and changes one
 * variable at a time. The packet does not prove a cause.
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { childEnv } from '../hygiene/childEnv';
import { syntheticWorkRoot } from '../hygiene/workDirs';
import { probeAvailability } from '../../../detection-harness/src/probes/availability';
import type { CorpusEntry } from '../../../detection-harness/src/types';

export const M010_MACHINE_ID = 'cursor-cloud-agent-vm';
export const M010_GENERATOR = 'swarm-m010';
export const M010_TIMEOUT_HOLD_MS = 45_000;
export const M010_TIMEOUT_SHORT_MS = 15_000;
export const M010_CONCURRENCY_LOW = 1;
export const M010_CONCURRENCY_HIGH = 8;

const NODE24 = '/home/ubuntu/.nvm/versions/node/v24.24.0/bin/node';
const STUDY_REL = path.join('docs', 'engineering', 'field-study', 'field-study-2026-12-18.json');
const PACKET_REL = 'reports/swarm-study/field-study-split.json';

/** Fixed npm subset: first four first-pass answers and first four reprobe answers, by id. */
export const M010_SUBSET_IDS = [
  'reg-000',
  'reg-001',
  'reg-011',
  'reg-013',
  'reg-017',
  'reg-018',
  'reg-020',
  'reg-026',
] as const;

interface StudyRow {
  id: string;
  name: string;
  registryType: string;
  package: string;
  version: string;
  install?: { ok?: boolean };
  verdict?: string;
}

interface SubsetServer {
  id: string;
  name: string;
  registryType: 'npm';
  package: string;
  version: string;
  historicalVerdict: string;
}

interface LaunchSpec {
  command: string;
  args: string[];
  kind: 'installed-binary';
}

interface InstallRow {
  id: string;
  package: string;
  version: string;
  ok: boolean;
  ms: number;
  prefix: string;
  error?: string;
}

interface ProbeRow {
  id: string;
  conditionId: string;
  timeoutMs: number;
  concurrency: number;
  launch: LaunchSpec;
  state?: string;
  causeId?: string;
  toolCount?: number;
  ms: number;
  answered: boolean;
}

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

function run(
  cmd: string,
  args: string[],
  timeoutMs: number,
): Promise<{ ok: boolean; ms: number; error?: string }> {
  return new Promise((resolve) => {
    const started = Date.now();
    const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], env: childEnv() });
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
    }, timeoutMs);
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
      if (stderr.length > 4000) {
        stderr = stderr.slice(-4000);
      }
    });
    child.on('error', (error) => {
      clearTimeout(timer);
      resolve({ ok: false, ms: Date.now() - started, error: error.message });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) {
        resolve({ ok: true, ms: Date.now() - started });
        return;
      }
      resolve({
        ok: false,
        ms: Date.now() - started,
        error: `exit ${code}: ${stderr.split('\n').filter(Boolean).slice(-2).join(' | ').slice(0, 300)}`,
      });
    });
  });
}

function loadSubset(repoRoot: string): SubsetServer[] {
  const study = JSON.parse(fs.readFileSync(path.join(repoRoot, STUDY_REL), 'utf8')) as {
    rows?: StudyRow[];
  };
  const byId = new Map((study.rows ?? []).map((row) => [row.id, row]));
  return M010_SUBSET_IDS.map((id) => {
    const row = byId.get(id);
    if (row === undefined) {
      throw new Error(`subset server ${id} is missing from the field study`);
    }
    const answered = row.verdict === 'answered' || row.verdict === 'answered-on-reprobe';
    if (row.registryType !== 'npm' || row.install?.ok !== true || !answered) {
      throw new Error(`subset server ${id} did not install and later answer`);
    }
    return {
      id: row.id,
      name: row.name,
      registryType: 'npm',
      package: row.package,
      version: row.version,
      historicalVerdict: row.verdict ?? 'answered',
    };
  });
}

function resolveInstalledLaunch(prefix: string, identifier: string): LaunchSpec {
  const pkgPath = path.join(prefix, 'node_modules', identifier, 'package.json');
  if (!fs.existsSync(pkgPath)) {
    throw new Error(`installed package ${identifier} is missing`);
  }
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as {
    bin?: string | Record<string, string>;
    name?: string;
  };
  let binRel: string | undefined;
  if (typeof pkg.bin === 'string') {
    binRel = pkg.bin;
  } else if (isRecord(pkg.bin)) {
    const values = Object.values(pkg.bin).filter(
      (item): item is string => typeof item === 'string',
    );
    binRel = values[0];
  }
  if (binRel === undefined) {
    throw new Error(`installed package ${identifier} has no binary`);
  }
  const binPath = path.join(prefix, 'node_modules', identifier, binRel);
  if (!fs.existsSync(binPath)) {
    throw new Error(`installed binary for ${identifier} is missing`);
  }
  return { command: NODE24, args: [binPath], kind: 'installed-binary' };
}

async function installOnce(
  repoRoot: string,
  server: SubsetServer,
): Promise<{ install: InstallRow; launch: LaunchSpec | null }> {
  const prefix = syntheticWorkRoot(`wd-m010-${server.id}-`, repoRoot);
  const result = await run(
    'npm',
    [
      'install',
      '--prefix',
      prefix,
      '--no-audit',
      '--no-fund',
      '--loglevel',
      'error',
      `${server.package}@${server.version}`,
    ],
    180_000,
  );
  const install: InstallRow = {
    id: server.id,
    package: server.package,
    version: server.version,
    ok: result.ok,
    ms: result.ms,
    prefix,
    error: result.error,
  };
  if (!result.ok) {
    return { install, launch: null };
  }
  return { install, launch: resolveInstalledLaunch(prefix, server.package) };
}

async function probeOne(
  server: SubsetServer,
  launch: LaunchSpec,
  conditionId: string,
  timeoutMs: number,
  concurrency: number,
): Promise<ProbeRow> {
  const entry = {
    id: server.id,
    label: 'healthy',
    probe: 'availability',
    server: { type: 'stdio', command: launch.command, args: launch.args },
    timeoutMs,
  } as CorpusEntry;
  const started = Date.now();
  const outcome = await probeAvailability(entry as never, { timeoutMs });
  const evidence = (outcome.evidence ?? {}) as Record<string, unknown>;
  const state = typeof evidence.state === 'string' ? evidence.state : undefined;
  return {
    id: server.id,
    conditionId,
    timeoutMs,
    concurrency,
    launch,
    state,
    causeId: outcome.causeId,
    toolCount: typeof evidence.toolCount === 'number' ? evidence.toolCount : undefined,
    ms: Date.now() - started,
    answered: state === 'healthy',
  };
}

async function probeCondition(
  servers: SubsetServer[],
  launches: Map<string, LaunchSpec | null>,
  conditionId: string,
  timeoutMs: number,
  concurrency: number,
): Promise<ProbeRow[]> {
  const rows: ProbeRow[] = [];
  let index = 0;
  async function worker(): Promise<void> {
    while (index < servers.length) {
      const current = index;
      index += 1;
      const server = servers[current];
      const launch = launches.get(server.id) ?? null;
      if (launch === null) {
        rows.push({
          id: server.id,
          conditionId,
          timeoutMs,
          concurrency,
          launch: { command: '', args: [], kind: 'installed-binary' },
          state: 'not_run',
          ms: 0,
          answered: false,
        });
        continue;
      }
      rows.push(await probeOne(server, launch, conditionId, timeoutMs, concurrency));
    }
  }
  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  return rows.sort((left, right) => left.id.localeCompare(right.id));
}

function countAnswered(rows: ProbeRow[]): number {
  return rows.filter((row) => row.answered).length;
}

function countCause(rows: ProbeRow[], causeId: string): number {
  return rows.filter((row) => row.causeId === causeId).length;
}

export async function runFieldStudyM010(repoRoot: string): Promise<Record<string, unknown>> {
  const subset = loadSubset(repoRoot);
  const launches = new Map<string, LaunchSpec | null>();
  const installs: InstallRow[] = [];
  for (const server of subset) {
    const installed = await installOnce(repoRoot, server);
    installs.push(installed.install);
    launches.set(server.id, installed.launch);
  }

  const timeoutHoldConcurrencyLow = await probeCondition(
    subset,
    launches,
    'timeout-45-concurrency-1',
    M010_TIMEOUT_HOLD_MS,
    M010_CONCURRENCY_LOW,
  );
  const timeoutHoldConcurrencyHigh = await probeCondition(
    subset,
    launches,
    'timeout-45-concurrency-8',
    M010_TIMEOUT_HOLD_MS,
    M010_CONCURRENCY_HIGH,
  );
  const timeoutShortConcurrencyLow = await probeCondition(
    subset,
    launches,
    'timeout-15-concurrency-1',
    M010_TIMEOUT_SHORT_MS,
    M010_CONCURRENCY_LOW,
  );

  const packet = {
    workOrder: 'M010',
    machineId: M010_MACHINE_ID,
    generator: M010_GENERATOR,
    metricSource: 'generated',
    provesCause: false,
    label: 'not a cause',
    sourceStudy: STUDY_REL,
    subsetRule:
      'Fixed npm servers from the 2026-12-18 study that installed and later answered: first four first-pass answers and first four reprobe answers, by id.',
    subset,
    launch: 'installed-binary',
    installs,
    conditions: [
      {
        id: 'timeout-45-concurrency-1',
        timeoutMs: M010_TIMEOUT_HOLD_MS,
        concurrency: M010_CONCURRENCY_LOW,
        rows: timeoutHoldConcurrencyLow,
      },
      {
        id: 'timeout-45-concurrency-8',
        timeoutMs: M010_TIMEOUT_HOLD_MS,
        concurrency: M010_CONCURRENCY_HIGH,
        rows: timeoutHoldConcurrencyHigh,
      },
      {
        id: 'timeout-15-concurrency-1',
        timeoutMs: M010_TIMEOUT_SHORT_MS,
        concurrency: M010_CONCURRENCY_LOW,
        rows: timeoutShortConcurrencyLow,
      },
    ],
    comparisons: [
      {
        id: 'concurrency-split',
        held: { timeoutMs: M010_TIMEOUT_HOLD_MS },
        changed: 'concurrency',
        left: 'timeout-45-concurrency-1',
        right: 'timeout-45-concurrency-8',
      },
      {
        id: 'timeout-split',
        held: { concurrency: M010_CONCURRENCY_LOW },
        changed: 'timeoutMs',
        left: 'timeout-15-concurrency-1',
        right: 'timeout-45-concurrency-1',
      },
    ],
    counts: {
      subset: subset.length,
      installed: installs.filter((row) => row.ok).length,
      timeout45Concurrency1Answered: countAnswered(timeoutHoldConcurrencyLow),
      timeout45Concurrency8Answered: countAnswered(timeoutHoldConcurrencyHigh),
      timeout15Concurrency1Answered: countAnswered(timeoutShortConcurrencyLow),
      timeout45Concurrency1Timeouts: countCause(timeoutHoldConcurrencyLow, 'transport.timeout'),
      timeout45Concurrency8Timeouts: countCause(timeoutHoldConcurrencyHigh, 'transport.timeout'),
      timeout15Concurrency1Timeouts: countCause(timeoutShortConcurrencyLow, 'transport.timeout'),
    },
  };
  writeJson(path.join(repoRoot, PACKET_REL), packet);
  return packet;
}

function conditionRows(packet: Record<string, unknown>, id: string): Record<string, unknown>[] {
  if (!Array.isArray(packet.conditions)) {
    throw new Error('probe rows are missing');
  }
  const condition = packet.conditions.find((item) => isRecord(item) && item.id === id);
  if (!isRecord(condition) || !Array.isArray(condition.rows) || condition.rows.length === 0) {
    throw new Error(`probe rows for ${id} are missing`);
  }
  return condition.rows.filter(isRecord);
}

function launchIsNpx(launch: unknown): boolean {
  if (!isRecord(launch)) {
    return true;
  }
  const command = typeof launch.command === 'string' ? launch.command : '';
  const args = Array.isArray(launch.args)
    ? launch.args.filter((item): item is string => typeof item === 'string')
    : [];
  const base = path.basename(command);
  return (
    base === 'npx' ||
    base === 'uvx' ||
    command.includes('npx') ||
    args.includes('-y') ||
    args.some((item) => item === 'npx' || item.startsWith('npx '))
  );
}

export function checkM010(repoRoot: string): void {
  const packet = requirePacket(repoRoot, PACKET_REL);
  if (packet.machineId !== M010_MACHINE_ID || packet.generator !== M010_GENERATOR) {
    throw new Error('M010 packet is not a generated Cloud VM result');
  }
  if (packet.metricSource !== 'generated') {
    throw new Error('M010 uses a hand-typed count');
  }
  if (packet.provesCause !== false || packet.label !== 'not a cause') {
    throw new Error('M010 packet claims a cause');
  }
  if (!Array.isArray(packet.subset) || packet.subset.length === 0) {
    throw new Error('subset is missing');
  }
  const subsetIds = packet.subset
    .filter(isRecord)
    .map((row) => row.id)
    .filter((id): id is string => typeof id === 'string');
  if (
    subsetIds.length !== M010_SUBSET_IDS.length ||
    M010_SUBSET_IDS.some((id) => !subsetIds.includes(id))
  ) {
    throw new Error('subset is missing');
  }
  if (!Array.isArray(packet.installs) || packet.installs.length !== packet.subset.length) {
    throw new Error('install rows are missing');
  }

  const conditions = [
    'timeout-45-concurrency-1',
    'timeout-45-concurrency-8',
    'timeout-15-concurrency-1',
  ] as const;
  const rowsByCondition = new Map<string, Record<string, unknown>[]>();
  for (const id of conditions) {
    const rows = conditionRows(packet, id);
    if (rows.length !== subsetIds.length) {
      throw new Error(`probe rows for ${id} do not cover the subset`);
    }
    for (const row of rows) {
      if (launchIsNpx(row.launch)) {
        throw new Error('npx launch where the binary launch was required');
      }
      if (!isRecord(row.launch) || row.launch.kind !== 'installed-binary') {
        throw new Error('npx launch where the binary launch was required');
      }
      if (typeof row.launch.command !== 'string' || row.launch.command === '') {
        throw new Error('npx launch where the binary launch was required');
      }
    }
    rowsByCondition.set(id, rows);
  }

  if (!Array.isArray(packet.comparisons) || packet.comparisons.length < 2) {
    throw new Error('one-variable comparisons are missing');
  }
  const concurrency = packet.comparisons.find(
    (item) => isRecord(item) && item.id === 'concurrency-split',
  );
  const timeout = packet.comparisons.find((item) => isRecord(item) && item.id === 'timeout-split');
  if (!isRecord(concurrency) || !isRecord(timeout)) {
    throw new Error('one-variable comparisons are missing');
  }
  const cLeft = rowsByCondition.get(String(concurrency.left)) ?? [];
  const cRight = rowsByCondition.get(String(concurrency.right)) ?? [];
  const tLeft = rowsByCondition.get(String(timeout.left)) ?? [];
  const tRight = rowsByCondition.get(String(timeout.right)) ?? [];
  if (
    cLeft.some((row) => row.timeoutMs !== M010_TIMEOUT_HOLD_MS) ||
    cRight.some((row) => row.timeoutMs !== M010_TIMEOUT_HOLD_MS) ||
    cLeft.some((row) => row.concurrency !== M010_CONCURRENCY_LOW) ||
    cRight.some((row) => row.concurrency !== M010_CONCURRENCY_HIGH)
  ) {
    throw new Error('mixed-variable comparison');
  }
  if (
    tLeft.some((row) => row.concurrency !== M010_CONCURRENCY_LOW) ||
    tRight.some((row) => row.concurrency !== M010_CONCURRENCY_LOW) ||
    tLeft.some((row) => row.timeoutMs !== M010_TIMEOUT_SHORT_MS) ||
    tRight.some((row) => row.timeoutMs !== M010_TIMEOUT_HOLD_MS)
  ) {
    throw new Error('mixed-variable comparison');
  }

  if (!isRecord(packet.counts)) {
    throw new Error('M010 uses a hand-typed count');
  }
  const expected = {
    subset: subsetIds.length,
    installed: Array.isArray(packet.installs)
      ? packet.installs.filter((row) => isRecord(row) && row.ok === true).length
      : 0,
    timeout45Concurrency1Answered: (rowsByCondition.get('timeout-45-concurrency-1') ?? []).filter(
      (row) => row.answered === true,
    ).length,
    timeout45Concurrency8Answered: (rowsByCondition.get('timeout-45-concurrency-8') ?? []).filter(
      (row) => row.answered === true,
    ).length,
    timeout15Concurrency1Answered: (rowsByCondition.get('timeout-15-concurrency-1') ?? []).filter(
      (row) => row.answered === true,
    ).length,
    timeout45Concurrency1Timeouts: (rowsByCondition.get('timeout-45-concurrency-1') ?? []).filter(
      (row) => row.causeId === 'transport.timeout',
    ).length,
    timeout45Concurrency8Timeouts: (rowsByCondition.get('timeout-45-concurrency-8') ?? []).filter(
      (row) => row.causeId === 'transport.timeout',
    ).length,
    timeout15Concurrency1Timeouts: (rowsByCondition.get('timeout-15-concurrency-1') ?? []).filter(
      (row) => row.causeId === 'transport.timeout',
    ).length,
  };
  for (const [key, value] of Object.entries(expected)) {
    if (packet.counts[key] !== value) {
      throw new Error('M010 uses a hand-typed count');
    }
  }
}
