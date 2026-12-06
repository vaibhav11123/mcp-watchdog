/**
 * FailureBench scenario catalog — compound/misleading faults prioritized.
 * Ground truth comes from the fixture controller, never from Watchdog output.
 */

import type { CauseId } from '../../probe-core/src/diagnostics/index';

export type TransportKind = 'stdio' | 'http' | 'sse';
export type FaultTiming = 'startup' | 'steady' | 'recovery';
export type FaultDuration = 'transient' | 'intermittent' | 'persistent';

export interface BenchScenario {
  id: string;
  name: string;
  transport: TransportKind;
  timing: FaultTiming;
  duration: FaultDuration;
  compound: boolean;
  /** Independent ground-truth labels (fixture controller). */
  groundTruth: {
    ping: 'success' | 'failure' | 'not_tested';
    discovery: 'success' | 'failure' | 'not_tested';
    auth: 'ok' | 'rejected' | 'missing' | 'not_tested';
    execution: 'success' | 'failure' | 'not_tested';
  };
  /** When set, selectiveCorrect compares diagnosed cause to this id. */
  expectedCauseId?: CauseId;
  heldOut?: boolean;
  description: string;
}

/** Dev set — used for iteration. */
export const DEV_SCENARIOS: BenchScenario[] = [
  {
    id: 'ping-ok-discovery-fail',
    name: 'Ping succeeds, discovery fails',
    transport: 'stdio',
    timing: 'steady',
    duration: 'persistent',
    compound: true,
    groundTruth: {
      ping: 'success',
      discovery: 'failure',
      auth: 'not_tested',
      execution: 'not_tested',
    },
    description: 'Protocol liveness is misleading — listed≠working precursor',
  },
  {
    id: 'auth-after-connect',
    name: 'Auth fails after initial connection',
    transport: 'http',
    timing: 'steady',
    duration: 'persistent',
    compound: true,
    groundTruth: {
      ping: 'success',
      discovery: 'not_tested',
      auth: 'rejected',
      execution: 'not_tested',
    },
    expectedCauseId: 'auth.rejected',
    description: 'Credentials change over time',
  },
  {
    id: 'stale-generation',
    name: 'Old probe succeeds after reconnect',
    transport: 'stdio',
    timing: 'recovery',
    duration: 'transient',
    compound: true,
    groundTruth: {
      ping: 'success',
      discovery: 'success',
      auth: 'not_tested',
      execution: 'not_tested',
    },
    description: 'Stale generation must not overwrite newer state',
  },
  {
    id: 'retry-exhaust-abstain',
    name: 'Bare retry exhaustion — diagnosis abstains',
    transport: 'stdio',
    timing: 'startup',
    duration: 'persistent',
    compound: false,
    groundTruth: {
      ping: 'failure',
      discovery: 'not_tested',
      auth: 'not_tested',
      execution: 'not_tested',
    },
    description: 'Symptom ≠ spawn.closed cause',
  },
];

/** Held-out — never tune classifier against these in the same commit series. */
export const HELD_OUT_SCENARIOS: BenchScenario[] = [
  {
    id: 'hold-intermittent-hang',
    name: 'Intermittent hang',
    transport: 'http',
    timing: 'steady',
    duration: 'intermittent',
    compound: false,
    heldOut: true,
    groundTruth: {
      ping: 'failure',
      discovery: 'not_tested',
      auth: 'not_tested',
      execution: 'not_tested',
    },
    description: 'Noise vs failure',
  },
];

export const ALL_SCENARIOS = [...DEV_SCENARIOS, ...HELD_OUT_SCENARIOS];
