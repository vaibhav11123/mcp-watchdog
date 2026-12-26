import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { verifySwarm } from '../../../packages/reliability-bench/src/swarm/verify';
import { loadDefaultInput, main as swarmVerifyMain } from '../../../scripts/swarm-verify';

const VERIFY_MODULE = path.resolve(
  __dirname,
  '../../../packages/reliability-bench/src/swarm/verify.ts',
);

const MACHINE_A = {
  machineIdSha256: 'a'.repeat(64),
  bootId: 'boot-a',
  hostname: 'cursor',
  cpuModel: 'Intel(R) Xeon(R) Processor',
  vcpuCount: 4,
};
const MACHINE_B = { ...MACHINE_A, bootId: 'boot-b' };

function honestInput() {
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

describe('swarm verify', () => {
  it('accepts unmeasured claims and keeps authentic failed runs visible', () => {
    const result = verifySwarm(honestInput());
    expect(result.ok).toBe(true);
    expect(result.visibleFailedRunIds).toEqual(['run-fail']);
  });

  it('rejects a supported claim with run ids and no generator path', () => {
    const input = honestInput();
    input.claims = [
      {
        id: 'SWARM-001',
        status: 'supported',
        statement: 'concurrency can amplify MCP startup cost.',
        runIds: ['run-fail'],
      },
    ];
    const result = verifySwarm(input);
    expect(result.ok).toBe(false);
    expect(result.reasons.join(' ')).toMatch(/generator|unsupported claim/i);
  });

  it('rejects an unsupported claim', () => {
    const input = honestInput();
    input.claims = [
      {
        id: 'SWARM-001',
        status: 'supported',
        statement: 'concurrency can amplify MCP startup cost.',
        runIds: [],
      },
    ];
    const result = verifySwarm(input);
    expect(result.ok).toBe(false);
    expect(result.reasons.join(' ')).toMatch(/unsupported claim/i);
  });

  it('rejects a discovery seed reused as the confirmation seed', () => {
    const input = honestInput();
    input.packets[0]!.confirmationSeed = 11;
    const result = verifySwarm(input);
    expect(result.ok).toBe(false);
    expect(result.reasons.join(' ')).toMatch(/confirmation seed/i);
  });

  it('rejects a mixed-machine curve', () => {
    const input = honestInput();
    input.curves = [{ machineIds: ['cursor-cloud-agent-vm', 'other-machine'] }];
    const result = verifySwarm(input);
    expect(result.ok).toBe(false);
    expect(result.reasons.join(' ')).toMatch(/mixed-machine/i);
  });

  it('rejects a pilot labelled as a general effectiveness result', () => {
    const input = honestInput();
    input.texts = ['Forty-request pilot is a general effectiveness result.'];
    const result = verifySwarm(input);
    expect(result.ok).toBe(false);
    expect(result.reasons.join(' ')).toMatch(/pilot|general effectiveness/i);
  });

  it('rejects a claim that testing proved a third-party runtime cannot fail', () => {
    const input = honestInput();
    input.texts = ['The unit suite proved Claude cannot fail.'];
    const result = verifySwarm(input);
    expect(result.ok).toBe(false);
    expect(result.reasons.join(' ')).toMatch(/cannot fail/i);
  });

  it('rejects a simulateProtocolTrace result labelled as a runtime finding', () => {
    const input = honestInput();
    input.packets[0]!.source = 'simulateProtocolTrace';
    input.packets[0]!.label = 'runtime';
    const result = verifySwarm(input);
    expect(result.ok).toBe(false);
    expect(result.reasons.join(' ')).toMatch(/simulateProtocolTrace|runtime finding/i);
  });

  it('fails closed when an authentic failed run is hidden from the ledger', () => {
    const input = honestInput();
    input.ledgerRunIds = [];
    const result = verifySwarm(input);
    expect(result.ok).toBe(false);
    expect(result.reasons.join(' ')).toMatch(/failed run|visible/i);
  });

  it('rejects a supported claim that cites an inconclusive run', () => {
    const input = honestInput();
    input.packets[0]!.verdict = 'INCONCLUSIVE';
    input.claims = [
      {
        id: 'SWARM-001',
        status: 'supported',
        statement: 'concurrency can amplify MCP startup cost.',
        runIds: ['run-fail'],
        metricSource: 'generated',
        generator: 'swarm-station3',
      } as (typeof input.claims)[number],
    ];
    const result = verifySwarm(input);
    expect(result.ok).toBe(false);
    expect(result.reasons.join(' ')).toMatch(/inconclusive run run-fail/);
  });

  it('rejects a curve whose recorded machine identities differ', () => {
    const input = honestInput();
    input.curves = [
      { machineIds: ['cursor-cloud-agent-vm'], machineIdentities: [MACHINE_A, MACHINE_B] },
    ] as typeof input.curves;
    const result = verifySwarm(input);
    expect(result.ok).toBe(false);
    expect(result.reasons.join('\n')).toMatch(/machine identities differ/);
  });

  it('rejects a same-machine curve with an unproven identity and accepts a proven one', () => {
    const input = honestInput();
    input.curves = [
      {
        machineIds: ['cursor-cloud-agent-vm'],
        machineIdentities: ['unproven', MACHINE_A],
        sameMachineClaimed: true,
      },
    ] as typeof input.curves;
    expect(verifySwarm(input).reasons.join('\n')).toMatch(/same machine with unproven/);
    input.curves = [
      {
        machineIds: ['cursor-cloud-agent-vm'],
        machineIdentities: [MACHINE_A, { ...MACHINE_A }],
        sameMachineClaimed: true,
      },
    ] as typeof input.curves;
    expect(verifySwarm(input).ok).toBe(true);
  });

  it('rejects a run packet that claims the same machine without a proven identity', () => {
    const input = honestInput();
    input.packets = [
      { ...input.packets[0]!, machineIdentity: 'unproven', sameMachineClaimed: true },
    ] as typeof input.packets;
    expect(verifySwarm(input).reasons.join('\n')).toMatch(
      /run-fail claims the same machine with an unproven identity/,
    );
  });

  it('rejects a supported same-machine claim over unproven or mixed identities', () => {
    const base = honestInput();
    const packet = (runId: string, machineIdentity: unknown) => ({
      ...base.packets[0]!,
      runId,
      verdict: 'PASS',
      machineIdentity,
    });
    const claim = {
      id: 'SWARM-010',
      status: 'supported',
      runIds: ['run-a', 'run-b'],
      metricSource: 'generated',
      generator: 'swarm-station3',
      sameMachine: true,
    };
    const judge = (a: unknown, b: unknown, sameMachine = true) =>
      verifySwarm({
        ...base,
        claims: [{ ...claim, sameMachine }],
        packets: [packet('run-a', a), packet('run-b', b)],
        ledgerRunIds: [],
      });
    expect(judge('unproven', MACHINE_A).reasons.join('\n')).toMatch(
      /same machine claimed with unproven machine identity/,
    );
    expect(judge(MACHINE_A, MACHINE_B, false).reasons.join('\n')).toMatch(
      /mixed machine identities/,
    );
    expect(judge(MACHINE_A, { ...MACHINE_A }).ok).toBe(true);
  });

  it('keeps the verifier importable without the vscode module', () => {
    const source = fs.readFileSync(VERIFY_MODULE, 'utf8');
    expect(source).not.toMatch(/from ['"]vscode['"]/);
    expect(source).not.toMatch(/require\(['"]vscode['"]\)/);
  });
});

const temps: string[] = [];

afterEach(() => {
  for (const dir of temps.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function writeJson(root: string, rel: string, value: unknown): void {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, `${JSON.stringify(value, null, 2)}\n`);
}

function makeStudyRoot(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-verify-'));
  temps.push(root);
  writeJson(root, 'reports/swarm-study/claims.json', {
    claims: {
      'SWARM-001': {
        status: 'unmeasured',
        statement: 'concurrency can amplify MCP startup cost.',
      },
    },
  });
  writeJson(root, 'reports/swarm-study/ledger.json', { runIds: ['run-fail'] });
  writeJson(root, 'reports/swarm-study/curves.json', {
    curves: [{ machineIds: ['cursor-cloud-agent-vm'] }],
  });
  fs.mkdirSync(path.join(root, 'docs', 'engineering', 'swarm-study'), { recursive: true });
  fs.writeFileSync(
    path.join(root, 'docs', 'engineering', 'swarm-study', 'LIMITATIONS.md'),
    'A forty-request pilot is a pilot, not a general effectiveness conclusion.\n',
  );
  writeJson(root, 'reproductions/swarm-study/runs/run-fail/packet.json', {
    runId: 'run-fail',
    machineId: 'cursor-cloud-agent-vm',
    kind: 'runtime',
    label: 'runtime',
    verdict: 'FAIL',
    discoverySeed: 11,
    confirmationSeed: 29,
    source: 'capture',
  });
  return root;
}

describe('swarm verify CLI disk inputs', () => {
  it('loads claims, packets, ledger, curves, and study texts from disk', () => {
    const root = makeStudyRoot();
    const input = loadDefaultInput(root);
    expect(input.claims.map((claim) => claim.id)).toEqual(['SWARM-001']);
    expect(input.packets.map((packet) => packet.runId)).toEqual(['run-fail']);
    expect(input.ledgerRunIds).toEqual(['run-fail']);
    expect(input.curves).toEqual([
      {
        id: undefined,
        machineIds: ['cursor-cloud-agent-vm'],
        machineIdentities: [],
        sameMachineClaimed: false,
      },
    ]);
    expect(input.texts.join('\n')).toMatch(/not a general effectiveness/);
    expect(swarmVerifyMain([], root)).toBe(0);
  });

  it('fails closed when required study inputs are missing', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-verify-missing-'));
    temps.push(root);
    expect(swarmVerifyMain([], root)).toBe(1);
  });

  it('rejects a disk packet that reuses a confirmation seed', () => {
    const root = makeStudyRoot();
    writeJson(root, 'reproductions/swarm-study/runs/run-fail/packet.json', {
      runId: 'run-fail',
      machineId: 'cursor-cloud-agent-vm',
      kind: 'runtime',
      label: 'runtime',
      verdict: 'FAIL',
      discoverySeed: 11,
      confirmationSeed: 11,
      source: 'capture',
    });
    expect(swarmVerifyMain([], root)).toBe(1);
  });

  it('rejects a disk curve that mixes machines', () => {
    const root = makeStudyRoot();
    writeJson(root, 'reports/swarm-study/curves.json', {
      curves: [{ machineIds: ['cursor-cloud-agent-vm', 'other-machine'] }],
    });
    expect(swarmVerifyMain([], root)).toBe(1);
  });

  it('rejects a disk ledger that hides a failed run', () => {
    const root = makeStudyRoot();
    writeJson(root, 'reports/swarm-study/ledger.json', { runIds: [] });
    expect(swarmVerifyMain([], root)).toBe(1);
  });

  it('rejects a disk simulation labelled as runtime', () => {
    const root = makeStudyRoot();
    writeJson(root, 'reproductions/swarm-study/runs/run-fail/packet.json', {
      runId: 'run-fail',
      machineId: 'cursor-cloud-agent-vm',
      kind: 'simulation',
      label: 'runtime',
      verdict: 'FAIL',
      discoverySeed: 11,
      confirmationSeed: 29,
      source: 'simulateProtocolTrace',
    });
    expect(swarmVerifyMain([], root)).toBe(1);
  });

  it('fails closed when a disk run directory is missing packet files', () => {
    const root = makeStudyRoot();
    fs.rmSync(path.join(root, 'reproductions', 'swarm-study', 'runs', 'run-fail', 'packet.json'));
    expect(swarmVerifyMain([], root)).toBe(1);
  });

  it('rejects a schema-layout disk packet that reuses a confirmation seed', () => {
    const root = makeStudyRoot();
    const runDir = path.join(root, 'reproductions', 'swarm-study', 'runs', 'run-schema');
    fs.mkdirSync(runDir, { recursive: true });
    for (const name of [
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
    ]) {
      const abs = path.join(runDir, name);
      if (name.endsWith('.jsonl')) {
        fs.writeFileSync(abs, '{}\n');
      } else {
        fs.writeFileSync(abs, '{}\n');
      }
    }
    writeJson(root, 'reproductions/swarm-study/runs/run-schema/manifest.json', {
      runId: 'run-schema',
      kind: 'runtime',
      label: 'runtime',
      source: 'capture',
    });
    writeJson(root, 'reproductions/swarm-study/runs/run-schema/verdict.json', { verdict: 'PASS' });
    writeJson(root, 'reproductions/swarm-study/runs/run-schema/provenance.json', {
      machineId: 'cursor-cloud-agent-vm',
    });
    writeJson(root, 'reproductions/swarm-study/runs/run-schema/schedule.json', {
      discoverySeed: 4,
      confirmationSeed: 4,
    });
    writeJson(root, 'reports/swarm-study/ledger.json', { runIds: ['run-fail', 'run-schema'] });
    expect(swarmVerifyMain([], root)).toBe(1);
  });

  it('rejects a supported claim on disk with run ids and no generator', () => {
    const root = makeStudyRoot();
    writeJson(root, 'reports/swarm-study/claims.json', {
      claims: {
        'SWARM-001': {
          status: 'supported',
          statement: 'concurrency can amplify MCP startup cost.',
          runIds: ['run-fail'],
        },
      },
    });
    expect(swarmVerifyMain([], root)).toBe(1);
  });

  it('loads Station 3 run packets and rejects a run id in both run directories', () => {
    const root = makeStudyRoot();
    const station3 = {
      runId: 'run-station3',
      machineId: 'cursor-cloud-agent-vm',
      kind: 'runtime',
      label: 'runtime',
      verdict: 'PASS',
    };
    writeJson(root, 'reproductions/swarm-study/station3/runs/run-station3/packet.json', station3);
    expect(loadDefaultInput(root).packets.map((packet) => packet.runId)).toEqual([
      'run-fail',
      'run-station3',
    ]);
    writeJson(root, 'reproductions/swarm-study/station3/runs/run-fail/packet.json', {
      ...station3,
      runId: 'run-fail',
    });
    expect(swarmVerifyMain([], root)).toBe(1);
  });

  it('judges recomputed claims in place of the frozen ledger', () => {
    const root = makeStudyRoot();
    writeJson(root, 'reports/swarm-study/claims-recomputed.json', {
      claims: {
        'SWARM-001': {
          status: 'supported',
          statement: 'concurrency can amplify MCP startup cost.',
          runIds: ['run-fail'],
        },
      },
    });
    expect(loadDefaultInput(root).claims[0]!.status).toBe('supported');
    expect(swarmVerifyMain([], root)).toBe(1);
  });

  it('runs the Station 3 recompute once any Station 3 artifact exists', () => {
    const root = makeStudyRoot();
    expect(swarmVerifyMain([], root)).toBe(0);
    writeJson(root, 'reports/swarm-study/station3-verify.json', { workOrder: 'Station3' });
    expect(swarmVerifyMain([], root)).toBe(1);
  });

  it('rejects recomputed claims that change a frozen statement or id', () => {
    const root = makeStudyRoot();
    writeJson(root, 'reports/swarm-study/claims-recomputed.json', {
      claims: {
        'SWARM-001': { status: 'unmeasured', statement: 'concurrency always amplifies cost.' },
      },
    });
    expect(swarmVerifyMain([], root)).toBe(1);
    writeJson(root, 'reports/swarm-study/claims-recomputed.json', {
      claims: {
        'SWARM-001': {
          status: 'unmeasured',
          statement: 'concurrency can amplify MCP startup cost.',
        },
        'SWARM-099': { status: 'unmeasured', statement: 'an added claim.' },
      },
    });
    expect(swarmVerifyMain([], root)).toBe(1);
  });
});
