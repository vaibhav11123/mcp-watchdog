import {
  coveredBy,
  normalizePathSet,
  overlaps,
  singleFlavor,
  type NormalizedAccessPath,
  type PathSetResult,
} from './paths';

/**
 * How the effective set E relates to the configured set C, compared as the
 * directory trees they cover (a configured `/w` covers an effective `/w/b`).
 */
export type BoundaryClass =
  | 'exact_match'
  | 'scope_narrowing'
  | 'scope_expansion'
  | 'partial_overlap'
  | 'access_revoked'
  | 'indeterminate';

export const BOUNDARY_CLASSES: readonly BoundaryClass[] = [
  'exact_match',
  'scope_narrowing',
  'scope_expansion',
  'partial_overlap',
  'access_revoked',
  'indeterminate',
];

export type BoundaryIndeterminateReason =
  | 'effective_unobserved'
  | 'unparseable_path'
  | 'mixed_path_flavors';

/** Where the server contract that predicts a difference is written down upstream. */
export interface UpstreamSource {
  /** e.g. the filesystem server README section or a `server.ts` permalink. */
  readonly ref: string;
  /** Pinned revision the prediction was read from (tag, commit, or package version). */
  readonly revision?: string;
}

/** The effective set the server contract predicts for this cell, with its upstream source. */
export interface ContractPrediction {
  readonly effective: readonly string[];
  readonly source: UpstreamSource;
}

export interface BoundaryInput {
  /** C: directories the server was configured with (command-line args). */
  readonly configured: readonly string[];
  /** E: directories the server reported in force. `undefined` or `null` means unobserved. */
  readonly effective?: readonly string[] | null;
  /** True when roots had been applied earlier in this session; an empty E is then a revocation. */
  readonly rootsPreviouslyInForce?: boolean;
  readonly contract?: ContractPrediction;
}

export interface BoundaryComparison {
  readonly boundaryClass: BoundaryClass;
  /** Present only on `partial_overlap`: true when E and C share no location (e.g. cwd replacement). */
  readonly disjoint?: boolean;
  /** Keys of E entries outside every C directory. */
  readonly gained: readonly string[];
  /** Keys of C entries outside every E directory. */
  readonly lost: readonly string[];
  /** True only for a difference (not `exact_match` or `indeterminate`) that the contract predicts exactly. */
  readonly documented: boolean;
  /** Present only when `documented` is true. */
  readonly source?: UpstreamSource;
  readonly reason?: BoundaryIndeterminateReason;
}

const DIFFERENCE_CLASSES: ReadonlySet<BoundaryClass> = new Set([
  'scope_narrowing',
  'scope_expansion',
  'partial_overlap',
  'access_revoked',
]);

function indeterminate(reason: BoundaryIndeterminateReason): BoundaryComparison {
  return { boundaryClass: 'indeterminate', gained: [], lost: [], documented: false, reason };
}

function sameRegion(a: readonly NormalizedAccessPath[], b: readonly NormalizedAccessPath[]) {
  return a.every((p) => coveredBy(b, p)) && b.every((p) => coveredBy(a, p));
}

function contractMatches(
  contract: ContractPrediction,
  effective: readonly NormalizedAccessPath[],
): boolean {
  const predicted: PathSetResult = normalizePathSet(contract.effective);
  if (!predicted.ok) return false;
  if (!singleFlavor([...predicted.paths, ...effective])) return false;
  return sameRegion(predicted.paths, effective);
}

/**
 * Classify the effective boundary E against the configured set C.
 *
 * Precedence: unobserved or unparseable input is `indeterminate`; an empty E
 * after roots were in force is `access_revoked`; otherwise the classes follow
 * region containment, with `partial_overlap` carrying `disjoint`.
 */
export function classifyBoundary(input: BoundaryInput): BoundaryComparison {
  if (input.effective === undefined || input.effective === null) {
    return indeterminate('effective_unobserved');
  }
  const configured = normalizePathSet(input.configured);
  const effective = normalizePathSet(input.effective);
  if (!configured.ok || !effective.ok) return indeterminate('unparseable_path');
  const c = configured.paths;
  const e = effective.paths;
  if (!singleFlavor([...c, ...e])) return indeterminate('mixed_path_flavors');

  const gained = e.filter((p) => !coveredBy(c, p)).map((p) => p.key);
  const lost = c.filter((p) => !coveredBy(e, p)).map((p) => p.key);

  let boundaryClass: BoundaryClass;
  let disjoint: boolean | undefined;
  if (e.length === 0 && input.rootsPreviouslyInForce === true) {
    boundaryClass = 'access_revoked';
  } else if (gained.length === 0 && lost.length === 0) {
    boundaryClass = 'exact_match';
  } else if (gained.length === 0) {
    boundaryClass = 'scope_narrowing';
  } else if (lost.length === 0) {
    boundaryClass = 'scope_expansion';
  } else {
    boundaryClass = 'partial_overlap';
    disjoint = !e.some((p) => c.some((q) => overlaps(p, q)));
  }

  const documented =
    DIFFERENCE_CLASSES.has(boundaryClass) &&
    input.contract !== undefined &&
    contractMatches(input.contract, e);

  return {
    boundaryClass,
    ...(disjoint === undefined ? {} : { disjoint }),
    gained,
    lost,
    documented,
    ...(documented && input.contract ? { source: input.contract.source } : {}),
  };
}
