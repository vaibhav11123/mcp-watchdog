import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  assertClaimLedger,
  assertRunPacket,
} from '../../../packages/reliability-bench/src/swarm/packet';

const SCHEMA_MODULE = path.resolve(
  __dirname,
  '../../../packages/reliability-bench/src/swarm/packet.ts',
);

function validWitness(): Record<string, unknown> {
  return {
    runtime: 'codex',
    pinnedVersions: { client: '0.180.0' },
    intendedContract: 'worker_isolation',
    initialConfiguration: { workers: 2, sharing: 'private' },
    minimumRequiredWorkers: 2,
    minimumSequence: ['spawn', 'call_tool'],
    observedViolation: 'private write visible to sibling',
    evidence: {
      mcpTranscript: [{ method: 'tools/call' }],
      processTrace: [{ pid: 11, startId: 's1' }],
    },
    replayCommand: 'npm run swarm:replay -- --witness witness.json',
    reproductionRate: 'awaiting measurement',
    interventionResult: 'awaiting experiment',
    machineId: 'cursor-cloud-agent-vm',
  };
}

function validPacket(overrides: Record<string, unknown> = {}): Record<string, unknown> {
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
      values: { usefulGoodput: 1 },
    },
    provenance: {
      machineId: 'cursor-cloud-agent-vm',
      cpuCount: 4,
      memoryBytes: 16780632064,
    },
    series: [{ runId: 'run-a', machineId: 'cursor-cloud-agent-vm' }],
    witness: null,
    ...overrides,
  };
}

function validLedger(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    claims: {
      'SWARM-001': {
        status: 'unmeasured',
        statement: 'concurrency can amplify MCP startup cost.',
      },
    },
    packets: {
      'run-a': { machineId: 'cursor-cloud-agent-vm' },
    },
    series: [{ runIds: ['run-a'], machineIds: ['cursor-cloud-agent-vm'] }],
    ...overrides,
  };
}

describe('swarm packet schema', () => {
  it('accepts a complete packet and the frozen unmeasured claim ledger', () => {
    expect(() => assertRunPacket(validPacket())).not.toThrow();
    const frozen = JSON.parse(
      fs.readFileSync(path.resolve(__dirname, '../../../reports/swarm-study/claims.json'), 'utf8'),
    ) as unknown;
    expect(() => assertClaimLedger(frozen)).not.toThrow();
    expect(() => assertClaimLedger(validLedger())).not.toThrow();
  });

  it('rejects a missing transcript', () => {
    const packet = validPacket();
    delete packet.mcpTranscript;
    expect(() => assertRunPacket(packet)).toThrow(/transcript/i);

    const ledger = validLedger({
      packets: {
        'run-a': { machineId: 'cursor-cloud-agent-vm', mcpTranscript: null },
      },
    });
    expect(() => assertClaimLedger(ledger)).toThrow(/transcript/i);
  });

  it('rejects a supported claim without run ids', () => {
    const ledger = validLedger({
      claims: {
        'SWARM-001': {
          status: 'supported',
          statement: 'concurrency can amplify MCP startup cost.',
          runIds: [],
          metricSource: 'generated',
          generator: 'scripts/swarm-metrics.ts',
        },
      },
    });
    expect(() => assertClaimLedger(ledger)).toThrow(/run id/i);
    expect(() => assertRunPacket(validPacket({ claims: ledger.claims }))).toThrow(/run id/i);
  });

  it('rejects a hand-typed metric', () => {
    const packet = validPacket({
      metrics: {
        metricSource: 'hand_typed',
        generator: null,
        formula: 'typed by hand',
        observationBoundary: 'none',
        missingDataRule: 'none',
        values: { usefulGoodput: 42 },
      },
    });
    expect(() => assertRunPacket(packet)).toThrow(/hand-typed|hand_typed/i);

    const ledger = validLedger({
      claims: {
        'SWARM-001': {
          status: 'supported',
          statement: 'concurrency can amplify MCP startup cost.',
          runIds: ['run-a'],
          metricSource: 'hand_typed',
          generator: null,
        },
      },
    });
    expect(() => assertClaimLedger(ledger)).toThrow(/hand-typed|hand_typed/i);
  });

  it('rejects a mixed-machine series', () => {
    const packet = validPacket({
      series: [
        { runId: 'run-a', machineId: 'cursor-cloud-agent-vm' },
        { runId: 'run-b', machineId: 'other-machine' },
      ],
    });
    expect(() => assertRunPacket(packet)).toThrow(/mixed-machine|machine/i);

    const ledger = validLedger({
      packets: {
        'run-a': { machineId: 'cursor-cloud-agent-vm' },
        'run-b': { machineId: 'other-machine' },
      },
      series: [
        {
          runIds: ['run-a', 'run-b'],
          machineIds: ['cursor-cloud-agent-vm', 'other-machine'],
        },
      ],
    });
    expect(() => assertClaimLedger(ledger)).toThrow(/mixed-machine|machine/i);
  });

  it('rejects a witness missing a required evidence field', () => {
    const witness = validWitness();
    const evidence = { ...(witness.evidence as Record<string, unknown>) };
    delete evidence.processTrace;
    witness.evidence = evidence;
    expect(() => assertRunPacket(validPacket({ witness }))).toThrow(
      /evidence|processTrace|witness/i,
    );

    const ledger = validLedger({ witness });
    expect(() => assertClaimLedger(ledger)).toThrow(/evidence|processTrace|witness/i);
  });

  it('keeps the checker importable without the vscode module', () => {
    const source = fs.readFileSync(SCHEMA_MODULE, 'utf8');
    expect(source).not.toMatch(/from ['"]vscode['"]/);
    expect(source).not.toMatch(/require\(['"]vscode['"]\)/);
  });
});
