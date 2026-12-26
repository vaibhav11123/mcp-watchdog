import { describe, expect, it } from 'vitest';
import {
  acceptGeneratedMetric,
  confirmationSeedDiffers,
  liveRouteSucceeded,
  negativeResultVisible,
  pidIdentityMatches,
  simulationLabelAllowed,
  singleMachineSeries,
} from '../../../packages/reliability-bench/src/swarm/oracleChecks';

type CheckerSet = {
  confirmationSeedDiffers: typeof confirmationSeedDiffers;
  singleMachineSeries: typeof singleMachineSeries;
  simulationLabelAllowed: typeof simulationLabelAllowed;
  acceptGeneratedMetric: typeof acceptGeneratedMetric;
  pidIdentityMatches: typeof pidIdentityMatches;
  negativeResultVisible: typeof negativeResultVisible;
  liveRouteSucceeded: typeof liveRouteSucceeded;
};

type Mutant = {
  name: string;
  equivalent: boolean;
  checkers: CheckerSet;
};

const realCheckers: CheckerSet = {
  confirmationSeedDiffers,
  singleMachineSeries,
  simulationLabelAllowed,
  acceptGeneratedMetric,
  pidIdentityMatches,
  negativeResultVisible,
  liveRouteSucceeded,
};

function assertHonestCases(checkers: CheckerSet): void {
  expect(checkers.confirmationSeedDiffers(7, 8)).toBe(true);
  expect(checkers.confirmationSeedDiffers(7, 7)).toBe(false);
  expect(checkers.singleMachineSeries(['vm-a', 'vm-a'])).toBe(true);
  expect(checkers.singleMachineSeries(['vm-a', 'vm-b'])).toBe(false);
  expect(checkers.simulationLabelAllowed('simulation', 'simulation')).toBe(true);
  expect(checkers.simulationLabelAllowed('simulation', 'runtime')).toBe(false);
  expect(checkers.acceptGeneratedMetric('generated')).toBe(true);
  expect(checkers.acceptGeneratedMetric('hand_typed')).toBe(false);
  expect(checkers.pidIdentityMatches({ pid: 9, startId: '1:1' }, { pid: 9, startId: '1:1' })).toBe(
    true,
  );
  expect(checkers.pidIdentityMatches({ pid: 9, startId: '1:1' }, { pid: 9, startId: '2:2' })).toBe(
    false,
  );
  expect(checkers.negativeResultVisible('FAIL', ['run-fail'])).toBe(true);
  expect(checkers.negativeResultVisible('FAIL', [])).toBe(false);
  expect(checkers.liveRouteSucceeded(false, 'no_secret')).toBe(true);
  expect(checkers.liveRouteSucceeded(true, 'probed')).toBe(true);
  expect(checkers.liveRouteSucceeded(true, 'no_secret')).toBe(false);
}

function honestCasesHold(checkers: CheckerSet): boolean {
  try {
    assertHonestCases(checkers);
    return true;
  } catch {
    return false;
  }
}

function mutantDropSeedInequality(discoverySeed: number, confirmationSeed: number): boolean {
  void discoverySeed;
  void confirmationSeed;
  return confirmationSeedDiffers(discoverySeed, confirmationSeed) || true;
}

function mutantDropMachineIdCheck(machineIds: readonly string[]): boolean {
  void machineIds;
  return true;
}

function mutantTreatSimulationAsRuntime(kind: string, label: string): boolean {
  if (kind === 'simulation') {
    return true;
  }
  return simulationLabelAllowed(kind, label);
}

function mutantAcceptHandTypedMetric(metricSource: string): boolean {
  return metricSource === 'generated' || metricSource === 'hand_typed';
}

function mutantIgnorePidStartIdentity(
  event: { pid: number; startId: string },
  identity: { pid: number; startId: string },
): boolean {
  return event.pid === identity.pid;
}

function mutantHideNegativeResult(verdict: string, ledgerRunIds: readonly string[]): boolean {
  void verdict;
  void ledgerRunIds;
  return true;
}

function mutantTreatNoSecretAsSuccessWhenKeyPresent(keyPresent: boolean, status: string): boolean {
  if (keyPresent && status === 'no_secret') {
    return true;
  }
  return liveRouteSucceeded(keyPresent, status);
}

const namedMutants: Mutant[] = [
  {
    name: 'drop seed inequality',
    equivalent: false,
    checkers: { ...realCheckers, confirmationSeedDiffers: mutantDropSeedInequality },
  },
  {
    name: 'drop machine-id check',
    equivalent: false,
    checkers: { ...realCheckers, singleMachineSeries: mutantDropMachineIdCheck },
  },
  {
    name: 'treat simulation as runtime',
    equivalent: false,
    checkers: { ...realCheckers, simulationLabelAllowed: mutantTreatSimulationAsRuntime },
  },
  {
    name: 'accept a hand-typed metric',
    equivalent: false,
    checkers: { ...realCheckers, acceptGeneratedMetric: mutantAcceptHandTypedMetric },
  },
  {
    name: 'ignore PID start identity',
    equivalent: false,
    checkers: { ...realCheckers, pidIdentityMatches: mutantIgnorePidStartIdentity },
  },
  {
    name: 'hide a negative result',
    equivalent: false,
    checkers: { ...realCheckers, negativeResultVisible: mutantHideNegativeResult },
  },
  {
    name: 'treat no_secret as success when the key is present',
    equivalent: false,
    checkers: {
      ...realCheckers,
      liveRouteSucceeded: mutantTreatNoSecretAsSuccessWhenKeyPresent,
    },
  },
];

function survivingMutants(mutants: readonly Mutant[]): Mutant[] {
  return mutants.filter((mutant) => !mutant.equivalent && honestCasesHold(mutant.checkers));
}

describe('swarm oracle mutations', () => {
  it('kills every named non-equivalent mutant of the real checkers', () => {
    expect(namedMutants.map((mutant) => mutant.name)).toEqual([
      'drop seed inequality',
      'drop machine-id check',
      'treat simulation as runtime',
      'accept a hand-typed metric',
      'ignore PID start identity',
      'hide a negative result',
      'treat no_secret as success when the key is present',
    ]);
    expect(honestCasesHold(realCheckers)).toBe(true);
    for (const mutant of namedMutants) {
      expect(honestCasesHold(mutant.checkers)).toBe(false);
    }
    expect(survivingMutants(namedMutants)).toEqual([]);
  });

  it('a surviving non-equivalent mutant fails the suite', () => {
    const weakPositiveOnly = (checkers: CheckerSet): boolean => {
      try {
        expect(checkers.confirmationSeedDiffers(7, 8)).toBe(true);
        expect(checkers.singleMachineSeries(['vm-a', 'vm-a'])).toBe(true);
        expect(checkers.simulationLabelAllowed('simulation', 'simulation')).toBe(true);
        expect(checkers.acceptGeneratedMetric('generated')).toBe(true);
        expect(
          checkers.pidIdentityMatches({ pid: 9, startId: '1:1' }, { pid: 9, startId: '1:1' }),
        ).toBe(true);
        expect(checkers.negativeResultVisible('FAIL', ['run-fail'])).toBe(true);
        expect(checkers.liveRouteSucceeded(false, 'no_secret')).toBe(true);
        expect(checkers.liveRouteSucceeded(true, 'probed')).toBe(true);
        return true;
      } catch {
        return false;
      }
    };
    const survivors = namedMutants.filter(
      (mutant) => !mutant.equivalent && weakPositiveOnly(mutant.checkers),
    );
    expect(survivors.length).toBeGreaterThan(0);
    expect(() => expect(survivors).toEqual([])).toThrow();
  });

  it('keeps the real checkers accepting the honest cases', () => {
    assertHonestCases(realCheckers);
  });
});
