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

type Mutant = {
  name: string;
  equivalent: boolean;
  killed: () => boolean;
};

describe('swarm oracle mutations', () => {
  it('kills every named non-equivalent mutant', () => {
    const mutants: Mutant[] = [
      {
        name: 'drop seed inequality',
        equivalent: false,
        killed: () =>
          confirmationSeedDiffers(7, 7) === false &&
          ((discovery: number, confirmation: number) => discovery === confirmation || true)(
            7,
            7,
          ) === true,
      },
      {
        name: 'drop machine-id check',
        equivalent: false,
        killed: () =>
          singleMachineSeries(['vm-a', 'vm-b']) === false &&
          ((_ids: string[]) => true)(['vm-a', 'vm-b']) === true,
      },
      {
        name: 'treat simulation as runtime',
        equivalent: false,
        killed: () =>
          simulationLabelAllowed('simulation', 'runtime') === false &&
          ((_kind: string, _label: string) => true)('simulation', 'runtime') === true,
      },
      {
        name: 'accept a hand-typed metric',
        equivalent: false,
        killed: () =>
          acceptGeneratedMetric('hand_typed') === false &&
          ((_source: string) => true)('hand_typed') === true,
      },
      {
        name: 'ignore PID start identity',
        equivalent: false,
        killed: () =>
          pidIdentityMatches({ pid: 9, startId: '1:1' }, { pid: 9, startId: '2:2' }) === false &&
          ((event: { pid: number }, identity: { pid: number }) => event.pid === identity.pid)(
            { pid: 9 },
            { pid: 9 },
          ) === true,
      },
      {
        name: 'hide a negative result',
        equivalent: false,
        killed: () =>
          negativeResultVisible('FAIL', []) === false &&
          ((_verdict: string, _ledger: string[]) => true)('FAIL', []) === true,
      },
      {
        name: 'treat no_secret as success when the key is present',
        equivalent: false,
        killed: () =>
          liveRouteSucceeded(true, 'no_secret') === false &&
          ((_keyPresent: boolean, status: string) => status === 'no_secret' || status === 'probed')(
            true,
            'no_secret',
          ) === true,
      },
    ];

    const survivors = mutants.filter((mutant) => !mutant.equivalent && !mutant.killed());
    expect(mutants.map((mutant) => mutant.name)).toEqual([
      'drop seed inequality',
      'drop machine-id check',
      'treat simulation as runtime',
      'accept a hand-typed metric',
      'ignore PID start identity',
      'hide a negative result',
      'treat no_secret as success when the key is present',
    ]);
    expect(survivors).toEqual([]);
  });

  it('keeps the real checkers accepting the honest cases', () => {
    expect(confirmationSeedDiffers(7, 8)).toBe(true);
    expect(singleMachineSeries(['vm-a', 'vm-a'])).toBe(true);
    expect(simulationLabelAllowed('simulation', 'simulation')).toBe(true);
    expect(acceptGeneratedMetric('generated')).toBe(true);
    expect(pidIdentityMatches({ pid: 9, startId: '1:1' }, { pid: 9, startId: '1:1' })).toBe(true);
    expect(negativeResultVisible('FAIL', ['run-fail'])).toBe(true);
    expect(liveRouteSucceeded(false, 'no_secret')).toBe(true);
    expect(liveRouteSucceeded(true, 'probed')).toBe(true);
  });
});
