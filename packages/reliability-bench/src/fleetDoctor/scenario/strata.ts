/**
 * Generator strata (signed protocol `workloadSets.splitRule`, FD-G07).
 *
 * A stratum is a (topology template, fault combination) pair. Each family's
 * strata are partitioned once, from a fixed protocol seed, into held-out H2,
 * held-out H1, selection and development groups. Splits therefore differ in
 * topology and fault combination, not only in seed, and the partition does
 * not depend on any campaign seed. Stress episodes reuse development strata;
 * they are engine tests and never counted.
 */

import type { FleetHost, ScenarioFamilyId, Split } from '../vocabulary';
import { Rng, deriveSeed } from './rng';

export const STRATA_VERSION = 'fleet-strata/v1' as const;
const STRATA_SEED = 0x5f1ee7d0;

export const TOPOLOGY_TEMPLATES = ['interleaved', 'blocked', 'reverse-blocked', 'paired'] as const;
export type TopologyTemplate = (typeof TOPOLOGY_TEMPLATES)[number];

const CC: FleetHost = 'claude-code';
const CX: FleetHost = 'codex';
const GM: FleetHost = 'gemini-cli';

/** Host of connection c01..c12 under each template (4 of each host, protocol B1). */
export function topologyHosts(template: TopologyTemplate): FleetHost[] {
  switch (template) {
    case 'interleaved':
      return [0, 1, 2, 3].flatMap(() => [CC, CX, GM]);
    case 'blocked':
      return [CC, CC, CC, CC, CX, CX, CX, CX, GM, GM, GM, GM];
    case 'reverse-blocked':
      return [GM, GM, GM, GM, CX, CX, CX, CX, CC, CC, CC, CC];
    case 'paired':
      return [CC, CC, CX, CX, GM, GM, CC, CC, CX, CX, GM, GM];
  }
}

export type InitialFaultKind = 'F1' | 'F2' | 'F3' | 'F4' | 'F6';

/** S4 relevant changes and S5 irrelevant changes applied at B1. */
export type RelevantChange = 'catalog_remove' | 'roots_widen' | 'catalog_restore';
export type IrrelevantChange = 'catalog_add_notify' | 'roots_narrow' | 'process_restart';

export interface FaultCombination {
  readonly id: string;
  /** Independent initial faults, optionally pinned to a host. */
  readonly initial: readonly { readonly fault: InitialFaultKind; readonly host?: FleetHost }[];
  /** S3: one shared catalog change seen on `size` connections. */
  readonly coupled?: { readonly size: 3 | 4; readonly spread: 'mixed' | 'single-host' };
  readonly change?: RelevantChange | IrrelevantChange;
}

const HOST_TAG: Record<FleetHost, string> = {
  'claude-code': 'cc',
  codex: 'cx',
  'gemini-cli': 'gm',
};

function s1(): FaultCombination[] {
  const out: FaultCombination[] = [{ id: 'none', initial: [] }];
  for (const fault of ['F1', 'F6'] as const)
    for (const host of [CC, CX, GM])
      out.push({ id: `${fault}@${HOST_TAG[host]}`, initial: [{ fault, host }] });
  return out;
}

function cycle(kinds: readonly InitialFaultKind[], n: number): InitialFaultKind[] {
  return Array.from({ length: n }, (_, i) => kinds[i % kinds.length] as InitialFaultKind);
}

function s2(): FaultCombination[] {
  const out: FaultCombination[] = [];
  for (const n of [6, 7, 8]) {
    const patterns: Record<string, InitialFaultKind[]> = {
      balanced: cycle(['F1', 'F2', 'F3', 'F4', 'F6'], n),
      catalog: [...cycle(['F3'], n - 4), 'F1', 'F2', 'F4', 'F6'],
      startup: [...cycle(['F1'], n - 4), 'F2', 'F3', 'F4', 'F6'],
      access: ['F4', 'F4', 'F4', ...cycle(['F1', 'F2', 'F3', 'F6'], n - 3)],
    };
    for (const [name, kinds] of Object.entries(patterns))
      out.push({ id: `${name}-${n}`, initial: kinds.map((fault) => ({ fault })) });
  }
  return out;
}

function s3(): FaultCombination[] {
  const out: FaultCombination[] = [];
  for (const size of [3, 4] as const)
    for (const spread of ['mixed', 'single-host'] as const)
      for (const extra of ['none', 'F1', 'F6'] as const)
        out.push({
          id: `coupled${size}-${spread}+F4${extra === 'none' ? '' : `+${extra}`}`,
          coupled: { size, spread },
          initial: [{ fault: 'F4' }, ...(extra === 'none' ? [] : [{ fault: extra }])],
        });
  return out;
}

const DYNAMIC_INITIAL: readonly InitialFaultKind[][] = [
  ['F1', 'F3'],
  ['F2', 'F3'],
  ['F3', 'F6'],
  ['F3', 'F4'],
];

function dynamic(changes: readonly (RelevantChange | IrrelevantChange)[]): FaultCombination[] {
  const out: FaultCombination[] = [];
  for (const kinds of DYNAMIC_INITIAL)
    for (const change of changes)
      out.push({
        id: `${kinds.join('+')}/${change}`,
        initial: kinds.map((fault) => ({ fault })),
        change,
      });
  return out;
}

export const FAULT_COMBINATIONS: Readonly<Record<ScenarioFamilyId, readonly FaultCombination[]>> = {
  S1: s1(),
  S2: s2(),
  S3: s3(),
  S4: dynamic(['catalog_remove', 'roots_widen', 'catalog_restore']),
  S5: dynamic(['catalog_add_notify', 'roots_narrow', 'process_restart']),
};

export interface StratumEntry {
  readonly topology_template: TopologyTemplate;
  readonly combination: FaultCombination;
}

/** Strata reserved per split, in allocation order (H2 sized for 60 held-out incidents). */
export const SPLIT_ALLOCATION = { 'heldout-h2': 12, 'heldout-h1': 3, selection: 3 } as const;

type CountedSplit = Exclude<Split, 'stress'>;

function partition(family: ScenarioFamilyId): Record<CountedSplit, StratumEntry[]> {
  const all: StratumEntry[] = [];
  for (const topology_template of TOPOLOGY_TEMPLATES)
    for (const combination of FAULT_COMBINATIONS[family])
      all.push({ topology_template, combination });
  const order = new Rng(deriveSeed(STRATA_SEED, `${STRATA_VERSION}/${family}`)).shuffle(all);
  const h2 = SPLIT_ALLOCATION['heldout-h2'];
  const h1 = SPLIT_ALLOCATION['heldout-h1'];
  const sel = SPLIT_ALLOCATION.selection;
  return {
    'heldout-h2': order.slice(0, h2),
    'heldout-h1': order.slice(h2, h2 + h1),
    selection: order.slice(h2 + h1, h2 + h1 + sel),
    development: order.slice(h2 + h1 + sel),
  };
}

const PARTITIONS = new Map<ScenarioFamilyId, Record<CountedSplit, StratumEntry[]>>();

export function strataFor(family: ScenarioFamilyId, split: Split): readonly StratumEntry[] {
  let p = PARTITIONS.get(family);
  if (!p) {
    p = partition(family);
    PARTITIONS.set(family, p);
  }
  return p[split === 'stress' ? 'development' : split];
}

export function stratumKey(s: {
  readonly topology_template: string;
  readonly fault_combination: string;
}): string {
  return `${s.topology_template}|${s.fault_combination}`;
}
