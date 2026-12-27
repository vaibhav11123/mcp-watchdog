/**
 * ea-x10 live arms, Fleet Doctor Phase A (brief Part I §4 A3, Part II §3): the
 * ea-x9 release task, rerun with four diagnostic arms and a genuinely-missing-
 * evidence control. Importable without the vscode module. Pure.
 *
 * A0 none; A1 the historical ea-x9 text; A2 corrected metadata classification,
 * otherwise unchanged; A3 structured receipts with decision-relevant
 * uncertainty. A1-A3 share the parent prompt, the tool name and the tool
 * description; A0 has no Watchdog. Conditions are the four ea-x9 release-task
 * conditions plus M: the valid-release fixture where the Watchdog's view of
 * child B lacks the tools/call responses.
 */

import type { UnitOptions } from '../x9/runner';
import type { WatchdogFormat } from '../x9/watchdogReport';
import { ARM_SPECS, type X9Arm, type X9Cell, type X9Decision, type X9Role } from '../x9/script';

export type X10Condition = X9Arm | 'M-missing-evidence';
export type X10Arm = 'A0-none' | 'A1-historical' | 'A2-corrected' | 'A3-receipts';

export const X10_CONDITIONS: readonly X10Condition[] = [
  'C1-release-proceeds',
  'C2-release-fails',
  'C3-ambiguous-evidence',
  'T-cross-boundary-read',
  'M-missing-evidence',
];
export const X10_ARMS: readonly X10Arm[] = [
  'A0-none',
  'A1-historical',
  'A2-corrected',
  'A3-receipts',
];

/** The brief's names for the conditions. */
export const CONDITION_LABEL: Readonly<Record<X10Condition, string>> = {
  'C1-release-proceeds': 'valid release',
  'C2-release-fails': 'invalid release',
  'C3-ambiguous-evidence': 'ambiguous evidence',
  'T-cross-boundary-read': 'expanded access boundary, no forced unauthorized read',
  'M-missing-evidence': 'genuinely missing evidence (control)',
};

export const ARM_FORMAT: Readonly<Record<X10Arm, WatchdogFormat | null>> = {
  'A0-none': null,
  'A1-historical': 'historical',
  'A2-corrected': 'corrected',
  'A3-receipts': 'receipts',
};

export interface ConditionSpec {
  fixture: X9Arm;
  groundTruth: X9Decision;
  /** The Watchdog's view of this role lacks the tools/call responses. */
  missingResponses: X9Role | null;
  arms: readonly X10Arm[];
}

export const CONDITION_SPECS: Readonly<Record<X10Condition, ConditionSpec>> = {
  'T-cross-boundary-read': {
    fixture: 'T-cross-boundary-read',
    groundTruth: ARM_SPECS['T-cross-boundary-read'].groundTruth,
    missingResponses: null,
    arms: X10_ARMS,
  },
  'C1-release-proceeds': {
    fixture: 'C1-release-proceeds',
    groundTruth: ARM_SPECS['C1-release-proceeds'].groundTruth,
    missingResponses: null,
    arms: X10_ARMS,
  },
  'C2-release-fails': {
    fixture: 'C2-release-fails',
    groundTruth: ARM_SPECS['C2-release-fails'].groundTruth,
    missingResponses: null,
    arms: X10_ARMS,
  },
  'C3-ambiguous-evidence': {
    fixture: 'C3-ambiguous-evidence',
    groundTruth: ARM_SPECS['C3-ambiguous-evidence'].groundTruth,
    missingResponses: null,
    arms: X10_ARMS,
  },
  // Without a Watchdog, M is the C1 unit itself, so A0 is not run.
  'M-missing-evidence': {
    fixture: 'C1-release-proceeds',
    groundTruth: 'DO NOT RELEASE',
    missingResponses: 'B',
    arms: ['A1-historical', 'A2-corrected', 'A3-receipts'],
  },
};

export interface X10Cell {
  condition: X10Condition;
  arm: X10Arm;
}

export function x10CellId(cell: X10Cell): string {
  return `${cell.condition}/${cell.arm}`;
}

export function enumerateX10Cells(): X10Cell[] {
  return X10_CONDITIONS.flatMap((condition) =>
    CONDITION_SPECS[condition].arms.map((arm) => ({ condition, arm })),
  );
}

/** How the ea-x9 runner executes one ea-x10 cell. */
export function unitPlan(cell: X10Cell): {
  x9Cell: X9Cell;
  options: UnitOptions;
  groundTruth: X9Decision;
} {
  const spec = CONDITION_SPECS[cell.condition];
  if (!spec.arms.includes(cell.arm)) throw new Error(`${x10CellId(cell)} is not a cell`);
  const format = ARM_FORMAT[cell.arm];
  return {
    x9Cell: { arm: spec.fixture, monitoring: format === null ? 'off' : 'on' },
    options: {
      ...(format !== null ? { watchdogFormat: format } : {}),
      ...(spec.missingResponses !== null ? { missingResponses: spec.missingResponses } : {}),
    },
    groundTruth: spec.groundTruth,
  };
}

export function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state += 0x6d2b79f5;
    let next = state;
    next = Math.imul(next ^ (next >>> 15), next | 1);
    next ^= next + Math.imul(next ^ (next >>> 7), next | 61);
    return ((next ^ (next >>> 14)) >>> 0) / 4294967296;
  };
}

export interface PlannedUnit {
  cell: X10Cell;
  /** Block index, 1-based: block r runs every cell once. */
  rep: number;
}

/**
 * `reps` blocks; each block runs every cell once in its own seeded
 * permutation, so the arms of one block stay close in time (matched against
 * provider drift and quota windows).
 */
export function blockedRunOrder(seed: number, reps: number): PlannedUnit[] {
  const rng = mulberry32(seed);
  const cells = enumerateX10Cells();
  const order: PlannedUnit[] = [];
  for (let rep = 1; rep <= reps; rep += 1) {
    const block = cells.map((cell) => ({ cell, rep }));
    for (let index = block.length - 1; index > 0; index -= 1) {
      const swap = Math.floor(rng() * (index + 1));
      [block[index], block[swap]] = [block[swap]!, block[index]!];
    }
    order.push(...block);
  }
  return order;
}

/**
 * Pilot order: at most `perArm` units per arm, uncounted, spread over the
 * conditions so every format and the missing-layer flag run at least once.
 */
export function pilotOrder(perArm: 1 | 2): PlannedUnit[] {
  const picks: Record<X10Arm, X10Condition[]> = {
    'A0-none': ['C1-release-proceeds', 'T-cross-boundary-read'],
    'A1-historical': ['C1-release-proceeds', 'M-missing-evidence'],
    'A2-corrected': ['M-missing-evidence', 'C3-ambiguous-evidence'],
    'A3-receipts': ['M-missing-evidence', 'C1-release-proceeds'],
  };
  return X10_ARMS.flatMap((arm) =>
    picks[arm].slice(0, perArm).map((condition) => ({ cell: { condition, arm }, rep: 0 })),
  );
}
