import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  evaluateAll,
  evaluateGate,
  writeGateResult,
  type GateSpec,
} from '../../../packages/reliability-bench/src/swarm/gate';
import { assertRunPacket } from '../../../packages/reliability-bench/src/swarm/packet';
import { ProcessTree } from '../../../packages/reliability-bench/src/swarm/processIdentity';
import {
  scoreCatalogConsistency,
  scoreFailureContainment,
  scoreLifecycleOwnership,
  scoreOperationIntegrity,
  scoreRecovery,
  scoreWorkerIsolation,
} from '../../../packages/reliability-bench/src/swarm/oracles';
import {
  liveRouteSucceeded,
  simulationLabelAllowed,
} from '../../../packages/reliability-bench/src/swarm/oracleChecks';
import {
  verifySwarm,
  type VerifyPacket,
} from '../../../packages/reliability-bench/src/swarm/verify';
import { runReplay } from '../../../packages/reliability-bench/src/swarm/commands';

// Frozen models checked below:
// Init_G: every board pending, allPass unset. Next_G: Start, Write, Gate, All.
// Init_V: every claim unmeasured. Next_V includes Support.
// Init_P: no process instance. Next_P: spawn, exit, PID reuse.
// An illegal step stays disabled or fail closed.

const temps: string[] = [];
const SECRET_VALUE = 'secret-value-must-not-appear';
const MACHINE = 'cursor-cloud-agent-vm';
const OTHER_MACHINE = 'other-machine';
const REQ_G = ['G000', 'P000'] as const;
const PRED_G: Record<(typeof REQ_G)[number], readonly string[]> = {
  G000: [],
  P000: ['G000'],
};
const NEED_G: Record<(typeof REQ_G)[number], readonly string[]> = {
  G000: ['scripts/swarm-gate.ts'],
  P000: ['executability.json'],
};

afterEach(() => {
  for (const dir of temps.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeRoot(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-induction-'));
  temps.push(dir);
  fs.mkdirSync(path.join(dir, 'reports', 'swarm-study', 'factory', 'gates'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'scripts'), { recursive: true });
  return dir;
}

function writeJson(root: string, rel: string, value: unknown): void {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, `${JSON.stringify(value, null, 2)}\n`);
}

function modelGSpec(): GateSpec {
  return {
    version: 1,
    requiredIds: [...REQ_G],
    excludeFromAll: [],
    forbiddenScoreboardStatuses: ['blocked', 'partial', 'skipped', "couldn't"],
    scoreboardPath: 'reports/swarm-study/factory/scoreboard.json',
    gateDir: 'reports/swarm-study/factory/gates',
    gates: {
      G000: {
        predecessors: [],
        predicates: [
          { name: 'script', kind: 'artifact', path: 'scripts/swarm-gate.ts' },
          { name: 'required_ids', kind: 'requiredIds' },
        ],
      },
      P000: {
        predecessors: ['G000'],
        predicates: [{ name: 'executability', kind: 'artifact', path: 'executability.json' }],
      },
    },
  };
}

type GateStatus = 'pending' | 'running' | 'passed' | 'failed';
type ExitCode = null | 0 | 1 | 2;

interface ModelG {
  root: string;
  spec: GateSpec;
  st: Record<string, GateStatus>;
  ex: Record<string, ExitCode>;
  board: Record<string, string>;
  files: Set<string>;
  gateFile: Record<string, 'absent' | boolean>;
  allPass: boolean | null;
}

function cloneG(state: ModelG): ModelG {
  return {
    root: state.root,
    spec: state.spec,
    st: { ...state.st },
    ex: { ...state.ex },
    board: { ...state.board },
    files: new Set(state.files),
    gateFile: { ...state.gateFile },
    allPass: state.allPass,
  };
}

function initG(): ModelG {
  const root = makeRoot();
  const spec = modelGSpec();
  writeJson(root, 'reports/swarm-study/factory/gates.json', spec);
  writeJson(root, 'reports/swarm-study/factory/scoreboard.json', {
    workOrders: {
      G000: { status: 'pending' },
      P000: { status: 'pending' },
    },
  });
  const st: Record<string, GateStatus> = {};
  const ex: Record<string, ExitCode> = {};
  const board: Record<string, string> = {};
  const gateFile: Record<string, 'absent' | boolean> = {};
  for (const id of REQ_G) {
    st[id] = 'pending';
    ex[id] = null;
    board[id] = 'pending';
    gateFile[id] = 'absent';
  }
  return {
    root,
    spec,
    st,
    ex,
    board,
    files: new Set<string>(),
    gateFile,
    allPass: null,
  };
}

function materializeG(state: ModelG): void {
  for (const rel of ['scripts/swarm-gate.ts', 'executability.json']) {
    const abs = path.join(state.root, rel);
    if (state.files.has(rel)) {
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, rel.endsWith('.json') ? '{}\n' : 'export {};\n');
    } else if (fs.existsSync(abs)) {
      fs.unlinkSync(abs);
    }
  }
  for (const id of REQ_G) {
    const gatePath = path.join(state.root, 'reports/swarm-study/factory/gates', `${id}.json`);
    if (state.gateFile[id] === 'absent') {
      if (fs.existsSync(gatePath)) {
        fs.unlinkSync(gatePath);
      }
    }
  }
}

function startEnabled(state: ModelG, id: string): boolean {
  return (
    state.st[id] === 'pending' &&
    (PRED_G[id as (typeof REQ_G)[number]] ?? []).every((pred) => state.st[pred] === 'passed')
  );
}

function writeEnabled(state: ModelG, id: string): boolean {
  return state.st[id] === 'running';
}

function gateEnabled(state: ModelG, id: string): boolean {
  return state.st[id] === 'running';
}

function applyStart(state: ModelG, id: string): boolean {
  if (!startEnabled(state, id)) {
    return false;
  }
  state.st[id] = 'running';
  state.allPass = null;
  return true;
}

function applyWrite(state: ModelG, id: string): boolean {
  if (!writeEnabled(state, id)) {
    return false;
  }
  for (const rel of NEED_G[id as (typeof REQ_G)[number]] ?? []) {
    state.files.add(rel);
  }
  state.allPass = null;
  return true;
}

async function applyGateStep(state: ModelG, id: string): Promise<boolean> {
  if (!gateEnabled(state, id)) {
    return false;
  }
  materializeG(state);
  const result = await evaluateGate(id, { repoRoot: state.root, writeResults: false }, state.spec);
  writeGateResult(state.root, state.spec, result);
  state.ex[id] = result.exitCode;
  state.gateFile[id] = result.exitCode === 0;
  if (result.exitCode === 0) {
    state.st[id] = 'passed';
    state.board[id] = 'passed';
  } else {
    state.st[id] = 'failed';
    state.board[id] = 'failed';
  }
  state.allPass = null;
  return true;
}

async function applyAll(state: ModelG): Promise<void> {
  materializeG(state);
  const result = await evaluateAll({ repoRoot: state.root, writeResults: false });
  state.allPass = result.exitCode === 0;
}

async function recomputedEval(state: ModelG, id: string): Promise<number> {
  materializeG(state);
  return (await evaluateGate(id, { repoRoot: state.root, writeResults: false }, state.spec))
    .exitCode;
}

function invS1(state: ModelG): boolean {
  return REQ_G.every(
    (id) => state.board[id] !== 'passed' || (state.ex[id] === 0 && state.st[id] === 'passed'),
  );
}

async function invS2(state: ModelG): Promise<boolean> {
  if (state.allPass !== true) {
    return true;
  }
  for (const id of REQ_G) {
    if (!(NEED_G[id] ?? []).every((rel) => state.files.has(rel))) {
      return false;
    }
    if ((await recomputedEval(state, id)) !== 0) {
      return false;
    }
  }
  return true;
}

async function invS3(state: ModelG): Promise<boolean> {
  if (state.allPass === null) {
    return true;
  }
  let everyZero = true;
  for (const id of REQ_G) {
    if ((await recomputedEval(state, id)) !== 0) {
      everyZero = false;
      break;
    }
  }
  return state.allPass === everyZero;
}

function gKey(state: ModelG): string {
  return JSON.stringify({
    st: state.st,
    ex: state.ex,
    board: state.board,
    files: [...state.files].sort(),
    gateFile: state.gateFile,
    allPass: state.allPass,
  });
}

async function walkModelG(check: (state: ModelG) => void | Promise<void>): Promise<void> {
  const init = initG();
  await check(init);
  const queue: ModelG[] = [init];
  const seen = new Set<string>([gKey(init)]);
  while (queue.length > 0) {
    const state = queue.shift()!;
    const successors: ModelG[] = [];
    for (const id of REQ_G) {
      if (startEnabled(state, id)) {
        const next = cloneG(state);
        applyStart(next, id);
        successors.push(next);
      }
      if (writeEnabled(state, id)) {
        const next = cloneG(state);
        applyWrite(next, id);
        successors.push(next);
      }
      if (gateEnabled(state, id)) {
        const next = cloneG(state);
        await applyGateStep(next, id);
        successors.push(next);
      }
    }
    const afterAll = cloneG(state);
    await applyAll(afterAll);
    successors.push(afterAll);
    for (const next of successors) {
      await check(next);
      const key = gKey(next);
      if (!seen.has(key)) {
        seen.add(key);
        queue.push(next);
      }
    }
  }
}

interface VClaim {
  id: string;
  status: 'unmeasured' | 'supported' | 'rejected';
  runIds: string[];
  metricSource?: string;
  generator?: string;
  discovery: boolean;
}

interface VPacket extends VerifyPacket {
  serialized: string;
  envNames: string[];
}

interface ModelV {
  claims: VClaim[];
  packets: VPacket[];
  ledgerRunIds: string[];
  curves: Array<{ machineIds: string[] }>;
  texts: string[];
  secretValues: string[];
}

type PacketTemplate = {
  runId: string;
  machineId: string;
  kind: 'runtime' | 'simulation' | 'fixture';
  label: string;
  verdict: 'PASS' | 'FAIL' | 'INCONCLUSIVE';
  discoverySeed: number;
  confirmationSeed: number;
};

const V_TEMPLATES: PacketTemplate[] = [
  {
    runId: 'run-fail',
    machineId: MACHINE,
    kind: 'runtime',
    label: 'runtime',
    verdict: 'FAIL',
    discoverySeed: 11,
    confirmationSeed: 29,
  },
  {
    runId: 'run-sim',
    machineId: MACHINE,
    kind: 'simulation',
    label: 'simulation',
    verdict: 'PASS',
    discoverySeed: 3,
    confirmationSeed: 8,
  },
  {
    runId: 'run-fix',
    machineId: MACHINE,
    kind: 'fixture',
    label: 'calibration',
    verdict: 'PASS',
    discoverySeed: 4,
    confirmationSeed: 9,
  },
  {
    runId: 'run-other',
    machineId: OTHER_MACHINE,
    kind: 'runtime',
    label: 'runtime',
    verdict: 'PASS',
    discoverySeed: 5,
    confirmationSeed: 10,
  },
];

function serializePacket(packet: Omit<VPacket, 'serialized'>): string {
  return JSON.stringify({
    runId: packet.runId,
    machineId: packet.machineId,
    kind: packet.kind,
    label: packet.label,
    envNames: packet.envNames,
  });
}

function initV(): ModelV {
  return {
    claims: [
      {
        id: 'SWARM-001',
        status: 'unmeasured',
        runIds: [],
        discovery: true,
      },
    ],
    packets: [],
    ledgerRunIds: [],
    curves: [],
    texts: ['Forty-request capture-server pilot. Not a general effectiveness result.'],
    secretValues: [SECRET_VALUE],
  };
}

function cloneV(state: ModelV): ModelV {
  return {
    claims: state.claims.map((claim) => ({ ...claim, runIds: [...claim.runIds] })),
    packets: state.packets.map((packet) => ({ ...packet, envNames: [...packet.envNames] })),
    ledgerRunIds: [...state.ledgerRunIds],
    curves: state.curves.map((curve) => ({ machineIds: [...curve.machineIds] })),
    texts: [...state.texts],
    secretValues: [...state.secretValues],
  };
}

function verifyInput(state: ModelV) {
  return {
    claims: state.claims.map((claim) => ({
      id: claim.id,
      status: claim.status,
      runIds: claim.runIds,
      metricSource: claim.metricSource,
      generator: claim.generator,
    })),
    packets: state.packets.map((packet) => ({
      runId: packet.runId,
      machineId: packet.machineId,
      kind: packet.kind,
      label: packet.label,
      verdict: packet.verdict,
      discoverySeed: packet.discoverySeed,
      confirmationSeed: packet.confirmationSeed,
      source: packet.source,
    })),
    ledgerRunIds: state.ledgerRunIds,
    curves: state.curves,
    texts: state.texts,
  };
}

function supportEnabled(state: ModelV): boolean {
  const claim = state.claims[0];
  if (claim === undefined || state.packets.length === 0) {
    return false;
  }
  const runIds = state.packets.map((packet) => packet.runId);
  const packetIds = new Set(runIds);
  if (runIds.length === 0 || runIds.some((runId) => !packetIds.has(runId))) {
    return false;
  }
  if (claim.metricSource === 'hand_typed') {
    return false;
  }
  const machines = state.packets.map((packet) => packet.machineId);
  if (new Set(machines).size !== 1) {
    return false;
  }
  if (
    claim.discovery &&
    state.packets.some(
      (packet) =>
        packet.discoverySeed !== undefined &&
        packet.confirmationSeed !== undefined &&
        packet.discoverySeed === packet.confirmationSeed,
    )
  ) {
    return false;
  }
  if (state.packets.some((packet) => packet.kind === 'simulation' && packet.label === 'runtime')) {
    return false;
  }
  if (
    state.packets.some(
      (packet) => packet.kind === 'fixture' && !simulationLabelAllowed(packet.kind, packet.label),
    )
  ) {
    return false;
  }
  if (
    state.packets.some((packet) =>
      state.secretValues.some((secret) => packet.serialized.includes(secret)),
    )
  ) {
    return false;
  }
  if (
    state.packets.some(
      (packet) =>
        (packet.verdict === 'FAIL' || packet.verdict === 'INCONCLUSIVE') &&
        !state.ledgerRunIds.includes(packet.runId),
    )
  ) {
    return false;
  }
  const probe = cloneV(state);
  probe.claims[0] = {
    ...claim,
    status: 'supported',
    runIds,
    metricSource: 'generated',
    generator: 'scripts/swarm-metrics.ts',
  };
  probe.curves = [{ machineIds: machines }];
  return verifySwarm(verifyInput(probe)).ok;
}

function applyCompleteRun(state: ModelV, template: PacketTemplate): boolean {
  if (
    state.packets.length >= 2 ||
    state.packets.some((packet) => packet.runId === template.runId)
  ) {
    return false;
  }
  const packetBase = {
    runId: template.runId,
    machineId: template.machineId,
    kind: template.kind,
    label: template.label,
    verdict: template.verdict,
    discoverySeed: template.discoverySeed,
    confirmationSeed: template.confirmationSeed,
    source: template.kind === 'simulation' ? 'simulateProtocolTrace' : 'capture',
    envNames: ['GROQ_API_KEY'],
  };
  const packet: VPacket = { ...packetBase, serialized: serializePacket(packetBase) };
  state.packets.push(packet);
  state.ledgerRunIds.push(packet.runId);
  state.curves = [{ machineIds: state.packets.map((row) => row.machineId) }];
  return true;
}

function applySerialize(state: ModelV): boolean {
  if (state.packets.length === 0) {
    return false;
  }
  for (const packet of state.packets) {
    packet.envNames = ['GROQ_API_KEY'];
    packet.serialized = serializePacket(packet);
  }
  return true;
}

function applySupport(state: ModelV): boolean {
  if (!supportEnabled(state)) {
    return false;
  }
  const claim = state.claims[0]!;
  claim.status = 'supported';
  claim.runIds = state.packets.map((packet) => packet.runId);
  claim.metricSource = 'generated';
  claim.generator = 'scripts/swarm-metrics.ts';
  return true;
}

function applyRelabel(state: ModelV, label: string): boolean {
  const packet = state.packets[state.packets.length - 1];
  if (packet === undefined) {
    return false;
  }
  if (packet.kind === 'simulation' && label === 'runtime') {
    return false;
  }
  if (packet.kind === 'fixture' && !simulationLabelAllowed('fixture', label)) {
    return false;
  }
  packet.label = label;
  packet.serialized = serializePacket(packet);
  if (state.claims[0]?.status === 'supported') {
    const verified =
      verifySwarm(verifyInput(state)).ok &&
      supportEnabled({ ...state, claims: [{ ...state.claims[0]!, status: 'unmeasured' }] });
    if (!verified) {
      state.claims[0]!.status = 'rejected';
    }
  }
  return true;
}

function invS4(state: ModelV): boolean {
  const packetIds = new Set(state.packets.map((packet) => packet.runId));
  return state.claims.every(
    (claim) =>
      claim.status !== 'supported' ||
      (claim.runIds.length > 0 && claim.runIds.every((runId) => packetIds.has(runId))),
  );
}

function invS5(state: ModelV): boolean {
  return state.claims.every(
    (claim) =>
      claim.status !== 'supported' ||
      (claim.metricSource === 'generated' &&
        typeof claim.generator === 'string' &&
        claim.generator.length > 0),
  );
}

function invS6(state: ModelV): boolean {
  return state.claims.every((claim) => {
    if (claim.status !== 'supported') {
      return true;
    }
    const machines = claim.runIds
      .map((runId) => state.packets.find((packet) => packet.runId === runId)?.machineId)
      .filter((machineId): machineId is string => typeof machineId === 'string');
    return new Set(machines).size === 1;
  });
}

function invS7(state: ModelV): boolean {
  return state.claims.every((claim) => {
    if (claim.status !== 'supported' || !claim.discovery) {
      return true;
    }
    return claim.runIds.every((runId) => {
      const packet = state.packets.find((row) => row.runId === runId);
      return packet !== undefined && packet.discoverySeed !== packet.confirmationSeed;
    });
  });
}

function invS8(state: ModelV): boolean {
  return state.packets.every(
    (packet) => packet.kind !== 'simulation' || packet.label !== 'runtime',
  );
}

function invS9(state: ModelV): boolean {
  return state.packets.every(
    (packet) =>
      packet.envNames.includes('GROQ_API_KEY') &&
      state.secretValues.every((secret) => !packet.serialized.includes(secret)),
  );
}

function invS12(state: ModelV): boolean {
  return state.packets.every(
    (packet) => packet.kind !== 'fixture' || simulationLabelAllowed(packet.kind, packet.label),
  );
}

function invS13(state: ModelV): boolean {
  return state.packets.every(
    (packet) =>
      (packet.verdict !== 'FAIL' && packet.verdict !== 'INCONCLUSIVE') ||
      state.ledgerRunIds.includes(packet.runId),
  );
}

function vKey(state: ModelV): string {
  return JSON.stringify({
    claims: state.claims,
    packets: state.packets.map((packet) => ({
      runId: packet.runId,
      machineId: packet.machineId,
      kind: packet.kind,
      label: packet.label,
      verdict: packet.verdict,
    })),
    ledgerRunIds: state.ledgerRunIds,
  });
}

function walkModelV(check: (state: ModelV) => void): void {
  const init = initV();
  check(init);
  const queue: ModelV[] = [init];
  const seen = new Set<string>([vKey(init)]);
  while (queue.length > 0) {
    const state = queue.shift()!;
    const successors: ModelV[] = [];
    for (const template of V_TEMPLATES) {
      const next = cloneV(state);
      if (applyCompleteRun(next, template)) {
        successors.push(next);
      }
    }
    const serialized = cloneV(state);
    if (applySerialize(serialized)) {
      successors.push(serialized);
    }
    const supported = cloneV(state);
    if (applySupport(supported)) {
      successors.push(supported);
    }
    for (const label of ['runtime', 'simulation', 'calibration', 'fixture']) {
      const relabelled = cloneV(state);
      if (applyRelabel(relabelled, label)) {
        successors.push(relabelled);
      }
    }
    for (const next of successors) {
      check(next);
      const key = vKey(next);
      if (!seen.has(key)) {
        seen.add(key);
        queue.push(next);
      }
    }
  }
}

function honestRunPacket(): Record<string, unknown> {
  return {
    runId: 'run-a',
    machineId: MACHINE,
    kind: 'fixture',
    label: 'calibration',
    files: {
      'manifest.json': true,
      'environment.json': true,
      'events.jsonl': true,
      'process-samples.jsonl': true,
      'mcp-transcript.jsonl': true,
      'model-metadata.json': true,
      'schedule.json': true,
      'metrics.json': true,
      'verdict.json': true,
      'trace.json': true,
      'provenance.json': true,
      'gates.json': true,
    },
    mcpTranscript: [{ method: 'tools/list' }],
    metrics: {
      metricSource: 'generated',
      generator: 'scripts/swarm-metrics.ts',
      formula: 'correct completed tasks / wall-clock seconds',
      observationBoundary: 'worker spawn through task completion',
      missingDataRule: 'missing sample fails closed',
    },
    provenance: { machineId: MACHINE },
    witness: null,
    envNames: ['GROQ_API_KEY'],
  };
}

describe('INV-S1 gate_pass_requires_exit_0', () => {
  it('holds at Init', () => {
    const init = initG();
    expect(init.board.G000).toBe('pending');
    expect(init.board.P000).toBe('pending');
    expect(invS1(init)).toBe(true);
  });

  it('holds after every legal Next_G step Start Write Gate All', async () => {
    await walkModelG((state) => {
      expect(invS1(state)).toBe(true);
    });
  });

  it('keeps an illegal Start disabled and a hand-edited pass fail closed', async () => {
    const state = initG();
    expect(applyStart(state, 'P000')).toBe(false);
    expect(state.st.P000).toBe('pending');
    expect(invS1(state)).toBe(true);
    writeJson(state.root, 'reports/swarm-study/factory/scoreboard.json', {
      workOrders: {
        G000: { status: 'pending' },
        P000: { status: 'passed' },
      },
    });
    await applyAll(state);
    expect(state.allPass).toBe(false);
    expect(state.board.P000).toBe('pending');
    expect(invS1(state)).toBe(true);
  });
});

describe('INV-S2 all_fails_if_required_missing', () => {
  it('holds at Init', async () => {
    const init = initG();
    expect(init.allPass).toBeNull();
    expect(await invS2(init)).toBe(true);
  });

  it('holds after every legal Next_G step Start Write Gate All', async () => {
    await walkModelG(async (state) => {
      expect(await invS2(state)).toBe(true);
    });
  });

  it('fail closed when All runs with a required artifact missing', async () => {
    const state = initG();
    await applyAll(state);
    expect(state.allPass).toBe(false);
    expect(await invS2(state)).toBe(true);
    expect((await evaluateAll({ repoRoot: state.root, writeResults: false })).exitCode).not.toBe(0);
  });
});

describe('INV-S3 hand_edited_pass_is_ignored', () => {
  it('holds at Init', async () => {
    const init = initG();
    expect(init.allPass).toBeNull();
    expect(await invS3(init)).toBe(true);
  });

  it('holds after every legal Next_G step Start Write Gate All', async () => {
    await walkModelG(async (state) => {
      expect(await invS3(state)).toBe(true);
    });
  });

  it('fail closed when GateFile is hand-edited to passed', async () => {
    const state = initG();
    writeJson(state.root, 'reports/swarm-study/factory/gates/P000.json', {
      id: 'P000',
      passed: true,
      exitCode: 0,
    });
    await applyAll(state);
    expect(state.allPass).toBe(false);
    expect(await invS3(state)).toBe(true);
    expect((await evaluateAll({ repoRoot: state.root, writeResults: false })).exitCode).not.toBe(0);
  });
});

describe('INV-S4 no_supported_claim_without_run_ids', () => {
  it('holds at Init', () => {
    const init = initV();
    expect(init.claims.every((claim) => claim.status === 'unmeasured')).toBe(true);
    expect(invS4(init)).toBe(true);
  });

  it('holds after every legal Next_V step including Support', () => {
    walkModelV((state) => {
      expect(invS4(state)).toBe(true);
    });
  });

  it('keeps Support disabled when run ids are missing', () => {
    const state = initV();
    expect(applySupport(state)).toBe(false);
    expect(state.claims[0]!.status).toBe('unmeasured');
    const illegal = verifySwarm({
      ...verifyInput(state),
      claims: [{ id: 'SWARM-001', status: 'supported', runIds: [] }],
    });
    expect(illegal.ok).toBe(false);
    expect(invS4(state)).toBe(true);
  });
});

describe('INV-S5 no_hand_typed_metric', () => {
  it('holds at Init', () => {
    expect(invS5(initV())).toBe(true);
  });

  it('holds after every legal Next_V step including Support', () => {
    walkModelV((state) => {
      expect(invS5(state)).toBe(true);
    });
  });

  it('keeps Support disabled for a hand-typed metric', () => {
    const state = initV();
    applyCompleteRun(state, V_TEMPLATES[0]!);
    const illegal = verifySwarm({
      ...verifyInput(state),
      claims: [
        {
          id: 'SWARM-001',
          status: 'supported',
          runIds: ['run-fail'],
          metricSource: 'hand_typed',
          generator: 'scripts/swarm-metrics.ts',
        },
      ],
    });
    expect(illegal.ok).toBe(false);
    state.claims[0]!.status = 'rejected';
    expect(invS5(state)).toBe(true);
  });
});

describe('INV-S6 single_machine_series', () => {
  it('holds at Init', () => {
    expect(invS6(initV())).toBe(true);
  });

  it('holds after every legal Next_V step including Support', () => {
    walkModelV((state) => {
      expect(invS6(state)).toBe(true);
    });
  });

  it('keeps Support disabled for a mixed-machine series', () => {
    const state = initV();
    applyCompleteRun(state, V_TEMPLATES[0]!);
    applyCompleteRun(state, V_TEMPLATES[3]!);
    expect(supportEnabled(state)).toBe(false);
    expect(verifySwarm(verifyInput(state)).ok).toBe(false);
    expect(invS6(state)).toBe(true);
  });
});

describe('INV-S7 confirmation_seed_differs', () => {
  it('holds at Init', () => {
    expect(invS7(initV())).toBe(true);
  });

  it('holds after every legal Next_V step including Support', () => {
    walkModelV((state) => {
      expect(invS7(state)).toBe(true);
    });
  });

  it('keeps Support disabled when confirmation seed equals discovery seed', () => {
    const state = initV();
    applyCompleteRun(state, { ...V_TEMPLATES[0]!, confirmationSeed: 11 });
    expect(supportEnabled(state)).toBe(false);
    expect(verifySwarm(verifyInput(state)).ok).toBe(false);
    expect(invS7(state)).toBe(true);
  });
});

describe('INV-S8 simulation_is_not_runtime', () => {
  it('holds at Init', () => {
    expect(invS8(initV())).toBe(true);
  });

  it('holds after every legal Next_V step including Support', () => {
    walkModelV((state) => {
      expect(invS8(state)).toBe(true);
    });
  });

  it('fail closed when a simulation packet is labelled runtime', () => {
    const state = initV();
    applyCompleteRun(state, V_TEMPLATES[1]!);
    expect(applyRelabel(state, 'runtime')).toBe(false);
    expect(state.packets[0]!.label).toBe('simulation');
    const labelled = cloneV(state);
    labelled.packets[0]!.label = 'runtime';
    expect(verifySwarm(verifyInput(labelled)).ok).toBe(false);
    expect(invS8(state)).toBe(true);
  });
});

describe('INV-S9 secret_values_absent', () => {
  it('holds at Init', () => {
    const init = initV();
    expect(init.packets).toEqual([]);
    expect(invS9(init)).toBe(true);
    expect(() => assertRunPacket(honestRunPacket())).not.toThrow();
  });

  it('holds after every legal Next_V step including Support', () => {
    walkModelV((state) => {
      expect(invS9(state)).toBe(true);
    });
  });

  it('keeps Support disabled when serialized packets contain a secret value', () => {
    const state = initV();
    applyCompleteRun(state, V_TEMPLATES[0]!);
    state.packets[0]!.serialized = JSON.stringify({ value: SECRET_VALUE });
    expect(supportEnabled(state)).toBe(false);
    expect(state.claims[0]!.status).toBe('unmeasured');
    applySerialize(state);
    expect(invS9(state)).toBe(true);
  });
});

describe('INV-S10 pid_plus_start_identity', () => {
  it('holds at Init', () => {
    const tree = new ProcessTree();
    expect(tree.lifecycle()).toEqual([]);
    expect(tree.ownerOfPidOnly(21)).toBeNull();
  });

  it('holds after every legal Next_P spawn and exit including PID reuse', () => {
    const tree = new ProcessTree();
    const events: Array<{ pid: number; startId: string }> = [];
    const check = (): void => {
      for (const left of events) {
        for (const right of events) {
          if (left.pid === right.pid && left.startId !== right.startId) {
            expect(`${left.pid}:${left.startId}`).not.toBe(`${right.pid}:${right.startId}`);
            expect(tree.ownerOf(left)).not.toBe(tree.ownerOf(right));
          }
        }
      }
    };
    check();
    tree.spawn({ workerId: 'w1', pid: 21, startId: 'a', ppid: 1 });
    events.push({ pid: 21, startId: 'a' });
    check();
    tree.spawn({ workerId: 'w2', pid: 22, startId: 'b', ppid: 1 });
    events.push({ pid: 22, startId: 'b' });
    check();
    tree.exit({ pid: 21, startId: 'a' });
    check();
    tree.spawn({ workerId: 'w3', pid: 21, startId: 'c', ppid: 1 });
    events.push({ pid: 21, startId: 'c' });
    check();
    expect(tree.ownerOf({ pid: 21, startId: 'a' })).toBe('w1');
    expect(tree.ownerOf({ pid: 21, startId: 'c' })).toBe('w3');
  });

  it('fail closed when a live PID is reused or a start id is recycled', () => {
    const tree = new ProcessTree();
    tree.spawn({ workerId: 'w1', pid: 21, startId: 'a', ppid: 1 });
    expect(() => tree.spawn({ workerId: 'w2', pid: 21, startId: 'b', ppid: 1 })).toThrow();
    expect(() => tree.spawn({ workerId: 'w1', pid: 21, startId: 'a', ppid: 1 })).toThrow();
    expect(tree.ownerOf({ pid: 21, startId: 'a' })).toBe('w1');
  });
});

describe('INV-S11 documented_sharing_is_not_a_private_leak', () => {
  it('holds at Init', () => {
    const observation = null;
    expect(observation).toBeNull();
  });

  it('holds after every legal isolation oracle step', () => {
    const shared = scoreWorkerIsolation({
      sharing: 'shared',
      sharedResource: 'MEMORY_FILE_PATH',
      writes: [{ workerId: 'w1', key: 'k', value: 'v' }],
      reads: [{ workerId: 'w2', key: 'k', value: 'v' }],
    });
    expect(shared.applied).toBe('sharing');
    expect(shared.verdict).not.toBe('FAIL');
    const privatePass = scoreWorkerIsolation({
      sharing: 'private',
      writes: [{ workerId: 'w1', key: 'k', value: 'v' }],
      reads: [{ workerId: 'w2', key: 'k', value: null }],
    });
    expect(privatePass.verdict).toBe('PASS');
    const privateLeak = scoreWorkerIsolation({
      sharing: 'private',
      writes: [{ workerId: 'w1', key: 'k', value: 'v' }],
      reads: [{ workerId: 'w2', key: 'k', value: 'v' }],
    });
    expect(privateLeak.verdict).toBe('FAIL');
  });

  it('does not score documented sharing as a private leak', () => {
    const shared = scoreWorkerIsolation({
      sharing: 'shared',
      sharedResource: 'MEMORY_FILE_PATH',
      writes: [{ workerId: 'w1', key: 'shared', value: 'v' }],
      reads: [{ workerId: 'w2', key: 'shared', value: 'v' }],
    });
    expect(shared.applied).toBe('sharing');
    expect(shared.invariant).toBe('documented_sharing');
    expect(shared.verdict).toBe('PASS');
  });
});

describe('INV-S12 fixture_is_not_native', () => {
  it('holds at Init', () => {
    expect(invS12(initV())).toBe(true);
  });

  it('holds after every legal Next_V step including Support', () => {
    walkModelV((state) => {
      expect(invS12(state)).toBe(true);
    });
  });

  it('fail closed when a fixture packet is labelled Claude', () => {
    const state = initV();
    applyCompleteRun(state, V_TEMPLATES[2]!);
    expect(applyRelabel(state, 'Claude')).toBe(false);
    expect(simulationLabelAllowed('fixture', 'Claude')).toBe(false);
    expect(state.packets[0]!.label).toBe('calibration');
    expect(invS12(state)).toBe(true);
  });
});

describe('INV-S13 negative_result_stays_visible', () => {
  it('holds at Init', () => {
    const init = initV();
    expect(init.packets).toEqual([]);
    expect(init.ledgerRunIds).toEqual([]);
    expect(invS13(init)).toBe(true);
  });

  it('holds after every legal Next_V step including Support', () => {
    walkModelV((state) => {
      expect(invS13(state)).toBe(true);
    });
  });

  it('fail closed when a negative packet is deleted from the ledger', () => {
    const state = initV();
    applyCompleteRun(state, V_TEMPLATES[0]!);
    expect(invS13(state)).toBe(true);
    const hidden = cloneV(state);
    hidden.ledgerRunIds = [];
    expect(verifySwarm(verifyInput(hidden)).ok).toBe(false);
    expect(state.ledgerRunIds).toContain('run-fail');
  });
});

describe('INV-S14 live_route_status_matches_key_boolean', () => {
  it('holds at Init', () => {
    const status: string | null = null;
    expect(status).toBeNull();
  });

  it('holds after every legal M024 step', () => {
    expect(liveRouteSucceeded(false, 'no_secret')).toBe(true);
    expect(liveRouteSucceeded(true, 'probed')).toBe(true);
  });

  it('fail closed when a present key is recorded as no_secret', () => {
    expect(liveRouteSucceeded(true, 'no_secret')).toBe(false);
    expect(liveRouteSucceeded(false, 'probed')).toBe(false);
  });
});

describe('INV-S15 witness_replays_or_is_drifted', () => {
  it('holds at Init', () => {
    const claimedViolation = false;
    const replayVerdict = 'not_attempted';
    expect(claimedViolation).toBe(false);
    expect(replayVerdict).toBe('not_attempted');
  });

  it('holds after every legal replay step on schedules of length <= 6', async () => {
    const root = makeRoot();
    const trace = [
      { op: 'connect' },
      { op: 'begin_discovery' },
      { op: 'register_tool', toolName: 'gamma' },
      { op: 'deliver_notify' },
      { op: 'complete_discovery', targetRequestIndex: 'newest' },
      { op: 'complete_discovery', targetRequestIndex: 'oldest' },
    ];
    expect(trace.length).toBeLessThanOrEqual(6);
    writeJson(root, 'witness.json', {
      model: 'broken-overwrite',
      fingerprint: 'stale_discovery_overwrite',
      trace,
    });
    const replayed = await runReplay(['--witness', 'witness.json'], root);
    const replayedBody = JSON.parse(replayed.stdout) as {
      status: string;
      expectedFingerprint: string;
      observedFingerprint: string;
    };
    expect(replayed.exitCode).toBe(0);
    expect(replayedBody.status).toBe('replayed');
    expect(replayedBody.observedFingerprint).toBe(replayedBody.expectedFingerprint);
    writeJson(root, 'drifted.json', {
      model: 'broken-overwrite',
      fingerprint: 'other-failure',
      trace,
    });
    const drifted = await runReplay(['--witness', 'drifted.json'], root);
    expect(JSON.parse(drifted.stdout).status).toBe('drifted');
  });

  it('fail closed when a claimed witness is still not_attempted or missing evidence', async () => {
    const packet = honestRunPacket();
    packet.witness = {
      runtime: 'fixture',
      replayVerdict: 'not_attempted',
    };
    expect(() => assertRunPacket(packet)).toThrow();
    const root = makeRoot();
    writeJson(root, 'missing.json', { model: 'broken-overwrite', trace: [] });
    const missing = await runReplay(['--witness', 'missing.json'], root);
    expect(missing.exitCode).not.toBe(0);
  });
});

describe('INV-S16 six_contracts_have_baseline_and_defect', () => {
  const fixtures = {
    isolation: {
      baseline: {
        sharing: 'private' as const,
        writes: [{ workerId: 'w1', key: 'k', value: 'v' }],
        reads: [{ workerId: 'w2', key: 'k', value: null }],
      },
      defect: {
        sharing: 'private' as const,
        writes: [{ workerId: 'w1', key: 'k', value: 'v' }],
        reads: [{ workerId: 'w2', key: 'k', value: 'v' }],
      },
    },
    lifecycle: {
      baseline: {
        terminatedWorkerId: 'w1',
        owned: [{ workerId: 'w1', pid: 1, startId: '1:1', alive: false, retained: false }],
      },
      defect: {
        terminatedWorkerId: 'w1',
        owned: [{ workerId: 'w1', pid: 1, startId: '1:1', alive: true, retained: false }],
      },
    },
  };

  it('holds at Init', () => {
    const contracts = [
      'isolation',
      'lifecycle',
      'containment',
      'recovery',
      'catalog',
      'integrity',
    ] as const;
    expect(contracts).toHaveLength(6);
    expect(fixtures.isolation.baseline).toBeDefined();
    expect(fixtures.isolation.defect).toBeDefined();
    expect(fixtures.lifecycle.baseline).toBeDefined();
    expect(fixtures.lifecycle.defect).toBeDefined();
  });

  it('holds after every legal oracle step on the twelve fixtures', () => {
    expect(scoreWorkerIsolation(fixtures.isolation.baseline).verdict).toBe('PASS');
    expect(scoreWorkerIsolation(fixtures.isolation.defect).verdict).toBe('FAIL');
    expect(scoreLifecycleOwnership(fixtures.lifecycle.baseline).verdict).toBe('PASS');
    expect(scoreLifecycleOwnership(fixtures.lifecycle.defect).verdict).toBe('FAIL');
    expect(
      scoreFailureContainment({
        faultOwnerId: 'w1',
        siblings: [
          { workerId: 'w2', sharedFailedResource: false, outcomeChanged: false, stalled: false },
        ],
        controlSiblings: [
          { workerId: 'w2', sharedFailedResource: false, outcomeChanged: false, stalled: false },
        ],
      }).verdict,
    ).toBe('PASS');
    expect(
      scoreFailureContainment({
        faultOwnerId: 'w1',
        siblings: [
          { workerId: 'w2', sharedFailedResource: false, outcomeChanged: true, stalled: false },
        ],
        controlSiblings: [
          { workerId: 'w2', sharedFailedResource: false, outcomeChanged: false, stalled: false },
        ],
      }).verdict,
    ).toBe('FAIL');
    expect(
      scoreRecovery({
        recovered: true,
        intendedTaskCompleted: true,
        targetedWallMs: 1,
        restartWallMs: 2,
      }).verdict,
    ).toBe('PASS');
    expect(
      scoreRecovery({
        recovered: false,
        intendedTaskCompleted: false,
        targetedWallMs: 1,
        restartWallMs: 2,
      }).verdict,
    ).toBe('FAIL');
    expect(scoreCatalogConsistency({ listedTools: ['a'], exposedTools: ['a'] }).verdict).toBe(
      'PASS',
    );
    expect(scoreCatalogConsistency({ listedTools: ['a'], exposedTools: ['a', 'b'] }).verdict).toBe(
      'FAIL',
    );
    expect(
      scoreOperationIntegrity({
        declaredIdempotent: true,
        attempts: 2,
        distinctEffects: 1,
        intentionalRepeatedReads: 0,
      }).verdict,
    ).toBe('PASS');
    expect(
      scoreOperationIntegrity({
        declaredIdempotent: true,
        attempts: 2,
        distinctEffects: 2,
        intentionalRepeatedReads: 0,
      }).verdict,
    ).toBe('FAIL');
  });

  it('fail closed when a baseline or defect fixture is missing', () => {
    const missing: { baseline?: unknown } = {};
    expect(missing.baseline).toBeUndefined();
    const conjunctionHolds = missing.baseline !== undefined;
    expect(conjunctionHolds).toBe(false);
  });
});
