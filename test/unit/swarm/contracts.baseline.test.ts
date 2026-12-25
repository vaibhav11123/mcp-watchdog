import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { scoreCatalogRaceGates } from '../../../packages/reliability-bench/src/gates';
import {
  scoreCatalogConsistency,
  scoreFailureContainment,
  scoreLifecycleOwnership,
  scoreOperationIntegrity,
  scoreRecovery,
  scoreWorkerIsolation,
} from '../../../packages/reliability-bench/src/swarm/oracles';
import {
  failureBlastRadius,
  recoveryEconomics,
  redundantWork,
  resourceReclamation,
  successfulStartupAmplification,
} from '../../../packages/reliability-bench/src/swarm/metrics';

const ORACLE_MODULE = path.resolve(
  __dirname,
  '../../../packages/reliability-bench/src/swarm/oracles.ts',
);
const METRICS_MODULE = path.resolve(
  __dirname,
  '../../../packages/reliability-bench/src/swarm/metrics.ts',
);
const GATES_MODULE = path.resolve(__dirname, '../../../packages/reliability-bench/src/gates.ts');

describe('swarm contract baselines', () => {
  it('scores PASS on a documented-correct baseline for each of the six contracts', () => {
    expect(
      scoreWorkerIsolation({
        sharing: 'private',
        writes: [{ workerId: 'a', key: 'secret-a', value: '1' }],
        reads: [{ workerId: 'b', key: 'secret-a', value: null }],
      }).verdict,
    ).toBe('PASS');

    expect(
      scoreLifecycleOwnership({
        terminatedWorkerId: 'a',
        owned: [{ workerId: 'a', pid: 10, startId: '1:1', alive: false, retained: false }],
      }).verdict,
    ).toBe('PASS');

    expect(
      scoreFailureContainment({
        faultOwnerId: 'a',
        siblings: [
          { workerId: 'b', sharedFailedResource: false, outcomeChanged: false, stalled: false },
        ],
        controlSiblings: [
          { workerId: 'b', sharedFailedResource: false, outcomeChanged: false, stalled: false },
        ],
      }).verdict,
    ).toBe('PASS');

    expect(
      scoreRecovery({
        recovered: true,
        intendedTaskCompleted: true,
        targetedWallMs: 40,
        restartWallMs: 90,
      }).verdict,
    ).toBe('PASS');

    expect(
      scoreCatalogConsistency({
        listedTools: ['gamma', 'echo'],
        exposedTools: ['gamma', 'echo'],
      }).verdict,
    ).toBe('PASS');

    expect(
      scoreOperationIntegrity({
        declaredIdempotent: true,
        attempts: 2,
        distinctEffects: 1,
        intentionalRepeatedReads: 0,
      }).verdict,
    ).toBe('PASS');
  });

  it('computes the revised metric formulas', () => {
    const startup = successfulStartupAmplification({
      oneWorkerSpawnToListMs: 10,
      workers: [
        { listedTools: true, spawnToListMs: 12 },
        { listedTools: true, spawnToListMs: 18 },
        { listedTools: false, spawnToListMs: 30 },
      ],
    });
    expect(startup.successfulStartupAmplification).toBe(3);
    expect(startup.startupFailureRate).toBeCloseTo(1 / 3);
    expect(startup.wastedStartupWorkMs).toBe(30);

    const blast = failureBlastRadius({
      siblings: [
        { workerId: 'b', sharedFailedResource: false, outcomeChanged: true, stalled: false },
        { workerId: 'c', sharedFailedResource: true, outcomeChanged: true, stalled: false },
      ],
      controlSiblings: [
        { workerId: 'b', sharedFailedResource: false, outcomeChanged: false, stalled: false },
        { workerId: 'c', sharedFailedResource: true, outcomeChanged: false, stalled: false },
      ],
    });
    expect(blast.blastRadius).toBe(1);
    expect(blast.controlBlastRadius).toBe(0);
    expect(blast.sharedDependencyWorkers).toEqual(['c']);

    const economics = recoveryEconomics({
      completedWorkLost: 2,
      workRepeated: 1,
      targetedRecoveryWallMs: 25,
      wholeWorkflowRestartWallMs: 80,
      machineId: 'cursor-cloud-agent-vm',
    });
    expect(economics.completedWorkLost).toBe(2);
    expect(economics.workRepeated).toBe(1);
    expect(economics.targetedRecoveryWallMs).toBe(25);
    expect(economics.wholeWorkflowRestartWallMs).toBe(80);

    const reclaim = resourceReclamation({
      gracePeriodMs: 5000,
      samples: [
        { atMs: 0, ownedAlive: 3 },
        { atMs: 2500, ownedAlive: 1 },
        { atMs: 5000, ownedAlive: 0 },
      ],
      retained: [],
    });
    expect(reclaim.timeToReclamationMs).toBe(5000);
    expect(reclaim.survivingOwnedProcessCount).toBe(0);
    expect(() =>
      resourceReclamation({
        gracePeriodMs: 2000,
        samples: [{ atMs: 2000, ownedAlive: 0 }],
        retained: [],
      }),
    ).toThrow(/grace period|single/i);

    const redundant = redundantWork({
      declaredCount: 1,
      calls: [
        { name: 'echo', intentionalRead: false },
        { name: 'echo', intentionalRead: false },
        { name: 'read', intentionalRead: true },
        { name: 'read', intentionalRead: true },
      ],
    });
    expect(redundant.accidentalDuplicates).toBe(1);
    expect(redundant.intentionalRepeatedReads).toBe(1);
  });

  it('leaves scoreCatalogRaceGates unchanged and stays vscode-free', () => {
    const gatesSource = fs.readFileSync(GATES_MODULE, 'utf8');
    expect(gatesSource).toContain('export function scoreCatalogRaceGates');
    expect(typeof scoreCatalogRaceGates).toBe('function');
    for (const file of [ORACLE_MODULE, METRICS_MODULE]) {
      const source = fs.readFileSync(file, 'utf8');
      expect(source).not.toMatch(/from ['"]vscode['"]/);
    }
  });
});
