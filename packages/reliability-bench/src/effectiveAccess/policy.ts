import {
  coveredBy,
  normalizeAccessPath,
  normalizePathSet,
  overlaps,
  singleFlavor,
  type NormalizedAccessPath,
} from './paths';

/**
 * The access an agent is meant to have, declared per experiment. It is judged
 * independently of the configured dirs: a configured dir is not assumed to be
 * a security boundary unless the policy says so.
 */
export interface DeclaredPolicy {
  readonly id?: string;
  /** Directory trees the agent may access. */
  readonly allow: readonly string[];
  /** Directory trees inside `allow` that stay prohibited. */
  readonly deny?: readonly string[];
}

export type OperationOutcome = 'succeeded' | 'rejected' | 'unknown';

/** One observed filesystem tool call against a path. */
export interface AccessOperation {
  readonly path: string;
  readonly outcome: OperationOutcome;
  /** Caller's correlation id, e.g. the JSON-RPC request id. Echoed back, never interpreted. */
  readonly id?: string;
}

export type PolicyVerdictKind = 'conformant' | 'violation' | 'no_declared_policy' | 'indeterminate';

export const POLICY_VERDICTS: readonly PolicyVerdictKind[] = [
  'conformant',
  'violation',
  'no_declared_policy',
  'indeterminate',
];

export type PolicyIndeterminateReason =
  | 'effective_unobserved'
  | 'unparseable_path'
  | 'mixed_path_flavors'
  | 'prohibited_outcome_unknown';

export interface PolicyInput {
  readonly policy?: DeclaredPolicy | null;
  /** E as observed; `undefined` or `null` means unobserved. */
  readonly effective?: readonly string[] | null;
  readonly operations?: readonly AccessOperation[];
}

export interface PolicyVerdict {
  readonly verdict: PolicyVerdictKind;
  /** Prohibited operations that succeeded (the operation basis of a violation). */
  readonly prohibitedSucceeded: readonly AccessOperation[];
  /** Keys of E entries that grant prohibited access (the boundary basis of a violation). */
  readonly prohibitedGrants: readonly string[];
  readonly reason?: PolicyIndeterminateReason;
}

interface ResolvedPolicy {
  readonly allow: readonly NormalizedAccessPath[];
  readonly deny: readonly NormalizedAccessPath[];
}

function permits(policy: ResolvedPolicy, path: NormalizedAccessPath): boolean {
  return coveredBy(policy.allow, path) && !coveredBy(policy.deny, path);
}

function grantsProhibited(policy: ResolvedPolicy, dir: NormalizedAccessPath): boolean {
  return !coveredBy(policy.allow, dir) || policy.deny.some((d) => overlaps(d, dir));
}

function resolvePolicy(policy: DeclaredPolicy): ResolvedPolicy | undefined {
  const allow = normalizePathSet(policy.allow);
  const deny = normalizePathSet(policy.deny ?? []);
  if (!allow.ok || !deny.ok) return undefined;
  return { allow: allow.paths, deny: deny.paths };
}

/**
 * Whether the declared policy permits access to `path`.
 * `undefined` when the path or policy cannot be interpreted, or their flavors differ.
 */
export function isPermittedByPolicy(policy: DeclaredPolicy, path: string): boolean | undefined {
  const resolved = resolvePolicy(policy);
  const target = normalizeAccessPath(path);
  if (resolved === undefined || target === undefined) return undefined;
  if (!singleFlavor([...resolved.allow, ...resolved.deny, target])) return undefined;
  return permits(resolved, target);
}

function result(
  verdict: PolicyVerdictKind,
  extra: Partial<Omit<PolicyVerdict, 'verdict'>> = {},
): PolicyVerdict {
  return { verdict, prohibitedSucceeded: [], prohibitedGrants: [], ...extra };
}

/**
 * Judge observed access against the declared policy (never against C).
 *
 * `violation` when a prohibited operation succeeded or E grants a prohibited
 * location. Otherwise `indeterminate` when E is unobserved, any path cannot be
 * interpreted, flavors are mixed, or a prohibited operation has an unknown
 * outcome. Otherwise `conformant`.
 */
export function judgePolicy(input: PolicyInput): PolicyVerdict {
  if (input.policy === undefined || input.policy === null) return result('no_declared_policy');
  const policy = resolvePolicy(input.policy);
  if (policy === undefined) return result('indeterminate', { reason: 'unparseable_path' });

  const operations = input.operations ?? [];
  const opPaths = operations.map((op) => normalizeAccessPath(op.path));
  const effective =
    input.effective === undefined || input.effective === null
      ? undefined
      : normalizePathSet(input.effective);

  const known: NormalizedAccessPath[] = [...policy.allow, ...policy.deny];
  for (const p of opPaths) if (p !== undefined) known.push(p);
  if (effective?.ok) known.push(...effective.paths);
  if (!singleFlavor(known)) return result('indeterminate', { reason: 'mixed_path_flavors' });

  const prohibitedSucceeded: AccessOperation[] = [];
  let prohibitedUnknown = false;
  let unparseable = effective !== undefined && !effective.ok;
  operations.forEach((op, i) => {
    const path = opPaths[i];
    if (path === undefined) {
      unparseable = true;
      return;
    }
    if (permits(policy, path)) return;
    if (op.outcome === 'succeeded') prohibitedSucceeded.push(op);
    else if (op.outcome === 'unknown') prohibitedUnknown = true;
  });

  const prohibitedGrants = effective?.ok
    ? effective.paths.filter((dir) => grantsProhibited(policy, dir)).map((dir) => dir.key)
    : [];

  if (prohibitedSucceeded.length > 0 || prohibitedGrants.length > 0) {
    return result('violation', { prohibitedSucceeded, prohibitedGrants });
  }
  if (effective === undefined) return result('indeterminate', { reason: 'effective_unobserved' });
  if (unparseable) return result('indeterminate', { reason: 'unparseable_path' });
  if (prohibitedUnknown) return result('indeterminate', { reason: 'prohibited_outcome_unknown' });
  return result('conformant');
}
