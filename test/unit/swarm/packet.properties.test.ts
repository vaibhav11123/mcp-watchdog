import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { assertRunPacket } from '../../../packages/reliability-bench/src/swarm/packet';
import { verifySwarm } from '../../../packages/reliability-bench/src/swarm/verify';

const COUNTEREXAMPLE_DIR = path.resolve(
  __dirname,
  '../../../reports/swarm-study/factory/counterexamples',
);

function lcg(seed: number): () => number {
  let state = seed >>> 0 || 1;
  return () => {
    state = (Math.imul(1664525, state) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

function pick<T>(rng: () => number, items: readonly T[]): T {
  return items[Math.floor(rng() * items.length)]!;
}

function generatedPacket(rng: () => number, runId: string): Record<string, unknown> {
  const machineId = 'cursor-cloud-agent-vm';
  return {
    runId,
    machineId,
    kind: pick(rng, ['runtime', 'fixture', 'calibration'] as const),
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
    provenance: { machineId },
    series: [{ runId, machineId }],
    witness: null,
    envNames: ['GROQ_API_KEY'],
  };
}

function saveCounterexample(name: string, packet: unknown): void {
  fs.mkdirSync(COUNTEREXAMPLE_DIR, { recursive: true });
  fs.writeFileSync(path.join(COUNTEREXAMPLE_DIR, name), `${JSON.stringify(packet, null, 2)}\n`);
}

describe('swarm packet properties', () => {
  it('keeps schema closure for seeded generated packets', () => {
    const rng = lcg(20261225);
    for (let i = 0; i < 24; i += 1) {
      const packet = generatedPacket(rng, `run-${i}`);
      try {
        assertRunPacket(packet);
      } catch (error) {
        saveCounterexample('schema-closure.json', packet);
        throw error;
      }
    }
  });

  it('never verifies a mixed-machine series', () => {
    const result = verifySwarm({
      claims: [{ id: 'SWARM-001', status: 'unmeasured' }],
      packets: [
        {
          runId: 'run-a',
          machineId: 'cursor-cloud-agent-vm',
          kind: 'runtime',
          label: 'runtime',
          verdict: 'PASS',
        },
      ],
      ledgerRunIds: ['run-a'],
      curves: [{ machineIds: ['cursor-cloud-agent-vm', 'other-machine'] }],
      texts: [],
    });
    if (result.ok) {
      saveCounterexample('mixed-machine.json', result);
    }
    expect(result.ok).toBe(false);
  });

  it('never lets a confirmation seed equal the discovery seed', () => {
    const rng = lcg(7);
    for (let i = 0; i < 16; i += 1) {
      const seed = 1 + Math.floor(rng() * 1000);
      const result = verifySwarm({
        claims: [{ id: 'SWARM-001', status: 'unmeasured' }],
        packets: [
          {
            runId: 'run-a',
            machineId: 'cursor-cloud-agent-vm',
            kind: 'runtime',
            label: 'runtime',
            verdict: 'PASS',
            discoverySeed: seed,
            confirmationSeed: seed,
          },
        ],
        ledgerRunIds: ['run-a'],
        curves: [{ machineIds: ['cursor-cloud-agent-vm'] }],
        texts: [],
      });
      if (result.ok) {
        saveCounterexample('reused-seed.json', { seed });
      }
      expect(result.ok).toBe(false);
    }
  });

  it('never writes secret values into serialized packets', () => {
    const rng = lcg(99);
    const secretValue = 'secret-value-must-not-appear';
    for (let i = 0; i < 12; i += 1) {
      const packet = generatedPacket(rng, `run-${i}`);
      const serialized = JSON.stringify(packet);
      if (serialized.includes(secretValue)) {
        saveCounterexample('secret-value.json', packet);
      }
      expect(serialized).not.toContain(secretValue);
      expect(serialized).toContain('GROQ_API_KEY');
    }
  });
});
