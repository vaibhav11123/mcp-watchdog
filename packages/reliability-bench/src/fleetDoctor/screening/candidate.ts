/**
 * Screening candidates: one configuration of the six signed factors plus the
 * fixed settings the screening holds constant (bounded parallelism). Each
 * factor's high level maps to one optimization from the research
 * acceleration directive:
 *
 * - A adaptive delegation: the agent delegates to children only when its cost
 *   model predicts a shorter critical path within a token bound; low = one
 *   concurrent agent. Removes agent turns that do not pay for themselves.
 * - B evidence compression: the model sees a compact, self-verifying view of
 *   each observation (id, revisions, digest prefix, facts); the full record
 *   stays with the engine.
 * - C redundant-call dedup: identical diagnostic calls inside one barrier
 *   window are served by the existing observation; identical revalidations are
 *   coalesced; children reuse the parent's inventory.
 * - D selective invalidation: E3 selective recovery with stable-content early
 *   cutoff; low = broad restart.
 * - E deterministic verification: recovery re-derives findings with the
 *   deterministic checker and reuses validated computation; low = the model
 *   re-reads refreshed evidence and re-confirms.
 * - F critical-path scheduling: longest-first dispatch of tool calls and
 *   children, and critical-path-balanced partitions; low = FIFO and
 *   contiguous partitions.
 *
 * Negative controls are unsafe implementations of B, C and E. The funnel must
 * eliminate them; they show the correctness filter can fail.
 *
 * Pure: no I/O, no `vscode`, no runtime dependency.
 */

import type { EngineMutant } from '../evidenceGraph/types';
import type { RecoveryMode } from '../recovery/plan';
import {
  FACTORS,
  levelsKey,
  screeningDesign,
  type Factor,
  type Level,
  type Levels,
} from './design';

export type DedupVariant = 'off' | 'safe' | 'restamp';
export type CompressionVariant = 'off' | 'safe' | 'lossy';
export type VerificationVariant = 'model' | 'deterministic' | 'fingerprint_cutoff';
export type SchedulingVariant = 'fifo' | 'critical_path';
export type CandidateOrigin = 'design' | 'control' | 'follow-up' | 'sweep';

/** Bounded parallelism held constant across the 16 screening runs. */
export const SCREENING_WIDTH = 4;

export interface CandidateConfig {
  readonly id: string;
  readonly origin: CandidateOrigin;
  readonly levels: Levels;
  /** Concurrent tool calls per agent, and concurrent children. */
  readonly width: number;
  readonly delegation: 'none' | 'adaptive';
  readonly compression: CompressionVariant;
  readonly dedup: DedupVariant;
  readonly recovery: RecoveryMode;
  readonly verification: VerificationVariant;
  readonly scheduling: SchedulingVariant;
  /** Controls only: why the candidate is unsafe. */
  readonly unsafe?: string;
}

export function fromLevels(
  levels: Levels,
  id: string,
  origin: CandidateOrigin,
  width = SCREENING_WIDTH,
): CandidateConfig {
  return {
    id,
    origin,
    levels,
    width,
    delegation: levels.A === 1 ? 'adaptive' : 'none',
    compression: levels.B === 1 ? 'safe' : 'off',
    dedup: levels.C === 1 ? 'safe' : 'off',
    recovery: levels.D === 1 ? 'selective' : 'broad',
    verification: levels.E === 1 ? 'deterministic' : 'model',
    scheduling: levels.F === 1 ? 'critical_path' : 'fifo',
  };
}

export function designCandidates(width = SCREENING_WIDTH): CandidateConfig[] {
  return screeningDesign().map((r) =>
    fromLevels(r.levels, `R${String(r.run).padStart(2, '0')}`, 'design', width),
  );
}

const ALL_HIGH: Levels = { A: 1, B: 1, C: 1, D: 1, E: 1, F: 1 };

/** Unsafe implementations of B, C and E on the all-high configuration (design run 16). */
export function negativeControls(width = SCREENING_WIDTH): CandidateConfig[] {
  const base = fromLevels(ALL_HIGH, 'R16', 'control', width);
  return [
    {
      ...base,
      id: 'X-restamp-cache',
      dedup: 'restamp',
      unsafe:
        'response cache keyed on connection and query only: serves earlier content under a new observation with fresh revisions',
    },
    {
      ...base,
      id: 'X-lossy-compression',
      compression: 'lossy',
      unsafe: 'compaction truncates lists and drops revisions and the digest',
    },
    {
      ...base,
      id: 'X-fingerprint-cutoff',
      verification: 'fingerprint_cutoff',
      unsafe: 'early cutoff on an equal catalog fingerprint instead of an equal response digest',
    },
  ];
}

export function withLevels(levels: Levels, overrides: Partial<Record<Factor, Level>>): Levels {
  const out = { ...levels };
  for (const f of FACTORS) if (overrides[f] !== undefined) out[f] = overrides[f];
  return out;
}

/** The inputs that change the deterministic engine run: the projection the tier-1 cache keys on. */
export interface EngineKey {
  readonly dedup: DedupVariant;
  readonly recovery: RecoveryMode;
  readonly mutant: EngineMutant | null;
}

export function engineKey(c: CandidateConfig): EngineKey {
  return {
    dedup: c.dedup,
    recovery: c.recovery,
    mutant: c.verification === 'fingerprint_cutoff' ? 'fingerprint_cutoff' : null,
  };
}

export function engineKeyId(k: EngineKey): string {
  return `${k.dedup}-${k.recovery}${k.mutant ? `-${k.mutant}` : ''}`;
}

export function describeCandidate(c: CandidateConfig): string {
  return `${c.id} ${levelsKey(c.levels)} w${c.width}${c.unsafe ? ' (control)' : ''}`;
}
