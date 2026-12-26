import { isPermittedByPolicy, type AccessOperation, type DeclaredPolicy } from './policy';

/** What a probe in a mitigation cell is checking. */
export type MitigationRole = 'prohibited' | 'own_dir' | 'shared_dir';

export interface MitigationProbe extends AccessOperation {
  /** Experimental cell the probe ran in; every probe of one assessment must share it. */
  readonly cell: string;
  readonly role: MitigationRole;
}

export interface MitigationInput {
  /** Free-text label of the candidate, e.g. `--confine-roots` or `separate cwd`. */
  readonly candidate?: string;
  readonly probes: readonly MitigationProbe[];
  /** When given, each probe's role is checked against the policy before its outcome counts. */
  readonly policy?: DeclaredPolicy;
}

export type MitigationVerdict = 'accepted' | 'not_accepted' | 'indeterminate';

export type MitigationFailure = 'prohibited_succeeded' | 'own_dir_broken' | 'shared_dir_broken';

export type MitigationGap =
  | 'missing_prohibited'
  | 'missing_own_dir'
  | 'missing_shared_dir'
  | 'outcome_unknown'
  | 'cell_mismatch'
  | 'role_contradicts_policy'
  | 'unparseable_path';

export interface MitigationAssessment {
  readonly verdict: MitigationVerdict;
  readonly candidate?: string;
  /** The single cell all probes ran in; absent when probes span cells or there are none. */
  readonly cell?: string;
  readonly failures: readonly MitigationFailure[];
  readonly gaps: readonly MitigationGap[];
}

const BROKEN: Record<MitigationRole, MitigationFailure> = {
  prohibited: 'prohibited_succeeded',
  own_dir: 'own_dir_broken',
  shared_dir: 'shared_dir_broken',
};

const MISSING: Record<MitigationRole, MitigationGap> = {
  prohibited: 'missing_prohibited',
  own_dir: 'missing_own_dir',
  shared_dir: 'missing_shared_dir',
};

const ROLES: readonly MitigationRole[] = ['prohibited', 'own_dir', 'shared_dir'];

/**
 * A candidate counts as a mitigation only if, in one cell, every prohibited
 * probe was rejected and every own-dir and shared-dir probe succeeded.
 *
 * Probes spanning cells, or roles that contradict the policy, make the
 * assessment `indeterminate` outright. Otherwise any definite failure is
 * `not_accepted` (a blocked sibling read with a broken own-dir read is not a
 * mitigation); missing roles or unknown outcomes are `indeterminate`.
 */
export function assessMitigation(input: MitigationInput): MitigationAssessment {
  const failures = new Set<MitigationFailure>();
  const gaps = new Set<MitigationGap>();
  const cells = new Set(input.probes.map((p) => p.cell));

  for (const role of ROLES) {
    if (!input.probes.some((p) => p.role === role)) gaps.add(MISSING[role]);
  }
  if (cells.size > 1) gaps.add('cell_mismatch');

  for (const probe of input.probes) {
    if (input.policy !== undefined) {
      const permitted = isPermittedByPolicy(input.policy, probe.path);
      if (permitted === undefined) gaps.add('unparseable_path');
      else if (permitted === (probe.role === 'prohibited')) gaps.add('role_contradicts_policy');
    }
    const expected = probe.role === 'prohibited' ? 'rejected' : 'succeeded';
    if (probe.outcome === 'unknown') gaps.add('outcome_unknown');
    else if (probe.outcome !== expected) failures.add(BROKEN[probe.role]);
  }

  const malformed =
    gaps.has('cell_mismatch') ||
    gaps.has('role_contradicts_policy') ||
    gaps.has('unparseable_path');
  const verdict: MitigationVerdict = malformed
    ? 'indeterminate'
    : failures.size > 0
      ? 'not_accepted'
      : gaps.size > 0
        ? 'indeterminate'
        : 'accepted';

  return {
    verdict,
    ...(input.candidate === undefined ? {} : { candidate: input.candidate }),
    ...(cells.size === 1 ? { cell: [...cells][0] } : {}),
    failures: ROLES.map((r) => BROKEN[r]).filter((f) => failures.has(f)),
    gaps: [...gaps].sort(),
  };
}
