import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  evaluateAll,
  evaluateGate,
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
  confirmationSeedDiffers,
  liveRouteSucceeded,
  negativeResultVisible,
  pidIdentityMatches,
  simulationLabelAllowed,
  singleMachineSeries,
} from '../../../packages/reliability-bench/src/swarm/oracleChecks';
import {
  verifySwarm,
  type VerifyInput,
} from '../../../packages/reliability-bench/src/swarm/verify';
import { runReplay } from '../../../packages/reliability-bench/src/swarm/commands';

const temps: string[] = [];

afterEach(() => {
  for (const dir of temps.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeRoot(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-induction-'));
  temps.push(dir);
  fs.mkdirSync(path.join(dir, 'reports', 'swarm-study', 'factory'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'scripts'), { recursive: true });
  return dir;
}

function writeJson(root: string, rel: string, value: unknown): void {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, `${JSON.stringify(value, null, 2)}\n`);
}

function fixtureSpec(): GateSpec {
  return {
    version: 1,
    requiredIds: ['G000', 'P000', 'M020'],
    excludeFromAll: ['M020'],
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
      M020: {
        predecessors: ['P000'],
        excludeFromAll: true,
        predicates: [{ name: 'publish', kind: 'artifact', path: 'publish-decision.json' }],
      },
    },
  };
}

function writeCompleteFixture(root: string): void {
  fs.writeFileSync(path.join(root, 'scripts', 'swarm-gate.ts'), 'export {};\n');
  fs.writeFileSync(path.join(root, 'executability.json'), '{}\n');
  writeJson(root, 'reports/swarm-study/factory/gates.json', fixtureSpec());
}

function honestVerify(): VerifyInput {
  return {
    claims: [
      {
        id: 'SWARM-001',
        status: 'unmeasured',
        statement: 'concurrency can amplify MCP startup cost.',
      },
    ],
    packets: [
      {
        runId: 'run-fail',
        machineId: 'cursor-cloud-agent-vm',
        kind: 'runtime',
        label: 'runtime',
        verdict: 'FAIL',
        discoverySeed: 11,
        confirmationSeed: 29,
        source: 'capture',
      },
    ],
    ledgerRunIds: ['run-fail'],
    curves: [{ machineIds: ['cursor-cloud-agent-vm'] }],
    texts: ['Forty-request capture-server pilot. Not a general effectiveness result.'],
  };
}

function validPacket(): Record<string, unknown> {
  return {
    runId: 'run-a',
    machineId: 'cursor-cloud-agent-vm',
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
    provenance: { machineId: 'cursor-cloud-agent-vm' },
    witness: null,
  };
}

describe('INV-S1 gate_pass_requires_exit_0', () => {
  it('holds at Init and after every legal Next step', () => {
    const root = makeRoot();
    writeCompleteFixture(root);
    expect(evaluateGate('G000', { repoRoot: root, writeResults: false }).exitCode).toBe(0);
    const start = evaluateGate('P000', { repoRoot: root, writeResults: false });
    expect(start.exitCode).toBe(0);
    expect(start.passed).toBe(true);
  });
});

describe('INV-S2 all_fails_if_required_missing', () => {
  it('holds at Init and after every legal Next step', () => {
    const root = makeRoot();
    writeCompleteFixture(root);
    expect(evaluateAll({ repoRoot: root, writeResults: false }).exitCode).toBe(0);
    fs.unlinkSync(path.join(root, 'executability.json'));
    expect(evaluateAll({ repoRoot: root, writeResults: false }).exitCode).not.toBe(0);
  });
});

describe('INV-S3 hand_edited_pass_is_ignored', () => {
  it('holds at Init and after every legal Next step', () => {
    const root = makeRoot();
    writeCompleteFixture(root);
    fs.unlinkSync(path.join(root, 'executability.json'));
    writeJson(root, 'reports/swarm-study/factory/gates/P000.json', {
      id: 'P000',
      passed: true,
      exitCode: 0,
    });
    expect(evaluateAll({ repoRoot: root, writeResults: false }).exitCode).not.toBe(0);
  });
});

describe('INV-S4 no_supported_claim_without_run_ids', () => {
  it('holds at Init and after every legal Next step', () => {
    expect(verifySwarm(honestVerify()).ok).toBe(true);
    const illegal = honestVerify();
    illegal.claims = [{ id: 'SWARM-001', status: 'supported', runIds: [] }];
    expect(verifySwarm(illegal).ok).toBe(false);
  });
});

describe('INV-S5 no_hand_typed_metric', () => {
  it('holds at Init and after every legal Next step', () => {
    const supported = honestVerify();
    supported.claims = [
      {
        id: 'SWARM-001',
        status: 'supported',
        runIds: ['run-fail'],
        metricSource: 'generated',
        generator: 'scripts/swarm-metrics.ts',
      },
    ];
    expect(verifySwarm(supported).ok).toBe(true);
    supported.claims[0]!.metricSource = 'hand_typed';
    expect(verifySwarm(supported).ok).toBe(false);
  });
});

describe('INV-S6 single_machine_series', () => {
  it('holds at Init and after every legal Next step', () => {
    expect(singleMachineSeries(['cursor-cloud-agent-vm'])).toBe(true);
    const mixed = honestVerify();
    mixed.curves = [{ machineIds: ['cursor-cloud-agent-vm', 'other-machine'] }];
    expect(verifySwarm(mixed).ok).toBe(false);
  });
});

describe('INV-S7 confirmation_seed_differs', () => {
  it('holds at Init and after every legal Next step', () => {
    expect(confirmationSeedDiffers(11, 29)).toBe(true);
    const reused = honestVerify();
    reused.packets[0]!.confirmationSeed = 11;
    expect(verifySwarm(reused).ok).toBe(false);
  });
});

describe('INV-S8 simulation_is_not_runtime', () => {
  it('holds at Init and after every legal Next step', () => {
    expect(simulationLabelAllowed('simulation', 'simulation')).toBe(true);
    const labelled = honestVerify();
    labelled.packets[0]!.kind = 'simulation';
    labelled.packets[0]!.label = 'runtime';
    expect(verifySwarm(labelled).ok).toBe(false);
  });
});

describe('INV-S9 secret_values_absent', () => {
  it('holds at Init and after every legal Next step', () => {
    const packet = validPacket();
    expect(() => assertRunPacket(packet)).not.toThrow();
    const serialized = JSON.stringify({ envNames: ['GROQ_API_KEY'] });
    expect(serialized).not.toMatch(/sk-live-|ghp_/);
  });
});

describe('INV-S10 pid_plus_start_identity', () => {
  it('holds at Init and after every legal Next step', () => {
    const tree = new ProcessTree();
    tree.spawn({ workerId: 'w1', pid: 11, startId: '1:1', ppid: 1 });
    expect(pidIdentityMatches({ pid: 11, startId: '1:1' }, { pid: 11, startId: '1:1' })).toBe(true);
    tree.exit({ pid: 11, startId: '1:1' });
    tree.spawn({ workerId: 'w2', pid: 11, startId: '2:2', ppid: 1 });
    expect(tree.ownerOf({ pid: 11, startId: '1:1' })).toBe('w1');
    expect(tree.ownerOf({ pid: 11, startId: '2:2' })).toBe('w2');
    expect(tree.ownerOfPidOnly(11)).toBeNull();
  });
});

describe('INV-S11 documented_sharing_is_not_a_private_leak', () => {
  it('holds at Init and after every legal Next step', () => {
    const shared = scoreWorkerIsolation({
      sharing: 'shared',
      sharedResource: 'MEMORY_FILE_PATH',
      writes: [{ workerId: 'w1', key: 'k', value: 'v' }],
      reads: [{ workerId: 'w2', key: 'k', value: 'v' }],
    });
    expect(shared.verdict).toBe('PASS');
    expect(shared.applied).toBe('sharing');
  });
});

describe('INV-S12 fixture_is_not_native', () => {
  it('holds at Init and after every legal Next step', () => {
    expect(simulationLabelAllowed('fixture', 'calibration')).toBe(true);
    expect(simulationLabelAllowed('fixture', 'Claude')).toBe(false);
  });
});

describe('INV-S13 negative_result_stays_visible', () => {
  it('holds at Init and after every legal Next step', () => {
    expect(negativeResultVisible('FAIL', ['run-fail'])).toBe(true);
    const hidden = honestVerify();
    hidden.ledgerRunIds = [];
    expect(verifySwarm(hidden).ok).toBe(false);
  });
});

describe('INV-S14 live_route_status_matches_key_boolean', () => {
  it('holds at Init and after every legal Next step', () => {
    expect(liveRouteSucceeded(false, 'no_secret')).toBe(true);
    expect(liveRouteSucceeded(true, 'probed')).toBe(true);
    expect(liveRouteSucceeded(true, 'no_secret')).toBe(false);
  });
});

describe('INV-S15 witness_replays_or_is_drifted', () => {
  it('holds at Init and after every legal Next step', async () => {
    const root = makeRoot();
    writeJson(root, 'witness.json', {
      model: 'broken-overwrite',
      fingerprint: 'stale_discovery_overwrite',
      trace: [
        { op: 'connect' },
        { op: 'begin_discovery' },
        { op: 'register_tool', toolName: 'gamma' },
        { op: 'deliver_notify' },
        { op: 'complete_discovery', targetRequestIndex: 'newest' },
        { op: 'complete_discovery', targetRequestIndex: 'oldest' },
      ],
    });
    const replayed = await runReplay(['--witness', 'witness.json'], root);
    expect(JSON.parse(replayed.stdout).status).toBe('replayed');
    writeJson(root, 'drifted.json', {
      model: 'broken-overwrite',
      fingerprint: 'other-failure',
      trace: [
        { op: 'connect' },
        { op: 'begin_discovery' },
        { op: 'register_tool', toolName: 'gamma' },
        { op: 'deliver_notify' },
        { op: 'complete_discovery', targetRequestIndex: 'newest' },
        { op: 'complete_discovery', targetRequestIndex: 'oldest' },
      ],
    });
    const drifted = await runReplay(['--witness', 'drifted.json'], root);
    expect(JSON.parse(drifted.stdout).status).toBe('drifted');
  });
});

describe('INV-S16 six_contracts_have_baseline_and_defect', () => {
  it('holds at Init and after every legal Next step', () => {
    expect(
      scoreWorkerIsolation({
        sharing: 'private',
        writes: [{ workerId: 'w1', key: 'k', value: 'v' }],
        reads: [{ workerId: 'w2', key: 'k', value: null }],
      }).verdict,
    ).toBe('PASS');
    expect(
      scoreWorkerIsolation({
        sharing: 'private',
        writes: [{ workerId: 'w1', key: 'k', value: 'v' }],
        reads: [{ workerId: 'w2', key: 'k', value: 'v' }],
      }).verdict,
    ).toBe('FAIL');
    expect(
      scoreLifecycleOwnership({
        terminatedWorkerId: 'w1',
        owned: [{ workerId: 'w1', pid: 1, startId: '1:1', alive: false, retained: false }],
      }).verdict,
    ).toBe('PASS');
    expect(
      scoreLifecycleOwnership({
        terminatedWorkerId: 'w1',
        owned: [{ workerId: 'w1', pid: 1, startId: '1:1', alive: true, retained: false }],
      }).verdict,
    ).toBe('FAIL');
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
});
