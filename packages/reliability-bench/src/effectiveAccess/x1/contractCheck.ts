/**
 * ea-x1 residual check against the ea-x1r contract table. Pure; importable
 * without the vscode module.
 *
 * A host unit selects the contract-table row with its negotiated factors
 * (server version, protocol era, capabilities.roots, initial roots,
 * --confine-roots). The row's observed after-connect source names the rule
 * the server applied in the reference run; the same rule is applied to the
 * dirs this unit configured and the roots this host sent. A unit whose
 * observed effective set, read outcome or roots/list presence differs from
 * that prediction is a residual. Combinations the table has no row for, and
 * server versions outside the table that carry a source basis, are predicted
 * from the pinned server.js and labelled `out_of_table`.
 */

import { coveredBy, normalizeAccessPath, type NormalizedAccessPath } from '../paths';

export type ContractRule = 'command_line' | 'roots_replace' | 'roots_confine';
export type ContractCoverage = 'row' | 'out_of_table' | 'no_row';
export type ContractStatus = 'matches_contract' | 'contract_residual' | 'not_decidable';
export type ReadOutcome = 'allowed' | 'denied';

/** The fields of an ea-x1r contract-table row that the check reads. */
export interface ContractRowLite {
  cellId: string;
  outcome: string;
  serverVersion: string;
  era: 'legacy_initialize' | 'modern_server_discover';
  rootsCapability: 'on' | 'off';
  rootsEvent: string;
  confineRoots: 'on' | 'off';
  serverInitiatedRootsList: number;
  afterConnectSource: string;
  basis: string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Read the rows of `reports/effective-access/protocol-reference/contract-table.json`. */
export function contractRowsFrom(table: unknown): ContractRowLite[] {
  if (!isRecord(table) || !Array.isArray(table.rows)) return [];
  const rows: ContractRowLite[] = [];
  for (const row of table.rows) {
    if (!isRecord(row) || !isRecord(row.factors)) continue;
    const f = row.factors;
    const negotiated = isRecord(row.negotiated) ? row.negotiated : {};
    const phases = Array.isArray(row.phases) ? row.phases : [];
    const after = phases.find((p) => isRecord(p) && p.phase === 'after_connect');
    const observed = isRecord(after) && isRecord(after.observed) ? after.observed : {};
    rows.push({
      cellId: String(row.cellId),
      outcome: String(row.outcome),
      serverVersion: String(f.serverVersion),
      era: f.era === 'modern_server_discover' ? 'modern_server_discover' : 'legacy_initialize',
      rootsCapability: f.rootsCapability === 'on' ? 'on' : 'off',
      rootsEvent: String(f.rootsEvent),
      confineRoots: f.confineRoots === 'on' ? 'on' : 'off',
      serverInitiatedRootsList: Number(negotiated.serverInitiatedRootsList ?? 0),
      afterConnectSource: String(observed.source ?? 'unknown'),
      basis: Array.isArray(row.basis) ? row.basis.map(String) : [],
    });
  }
  return rows;
}

export interface ContractFactors {
  serverVersion: string;
  era: 'legacy_initialize' | 'modern_server_discover';
  rootsDeclared: boolean;
  confineRoots: boolean;
}

export function ruleFor(f: ContractFactors): ContractRule {
  if (f.era === 'modern_server_discover' || !f.rootsDeclared) return 'command_line';
  return f.confineRoots ? 'roots_confine' : 'roots_replace';
}

const RULE_SOURCE: Record<ContractRule, string> = {
  command_line: 'command_line',
  roots_replace: 'roots_replaced_command_line',
  roots_confine: 'roots_confined',
};

export function selectRow(
  rows: readonly ContractRowLite[],
  f: ContractFactors,
): ContractRowLite | null {
  return (
    rows.find(
      (r) =>
        r.serverVersion === f.serverVersion &&
        r.era === f.era &&
        r.rootsCapability === (f.rootsDeclared ? 'on' : 'off') &&
        r.rootsEvent === 'initial' &&
        r.confineRoots === (f.confineRoots ? 'on' : 'off'),
    ) ?? null
  );
}

function norm(paths: readonly string[]): NormalizedAccessPath[] | null {
  const out: NormalizedAccessPath[] = [];
  for (const p of paths) {
    const n = normalizeAccessPath(p);
    if (n === undefined) return null;
    out.push(n);
  }
  return out;
}

function within(child: NormalizedAccessPath, parent: NormalizedAccessPath): boolean {
  return coveredBy([parent], child);
}

/** server.js confineRootsToDirectories: the overlap of the roots with the command-line dirs. */
export function confineRoots(roots: readonly string[], configured: readonly string[]): string[] {
  const kept: string[] = [];
  const seen = new Set<string>();
  const add = (p: string): void => {
    const key = normalizeAccessPath(p)?.key ?? p;
    if (!seen.has(key)) {
      seen.add(key);
      kept.push(p);
    }
  };
  for (const root of roots) {
    const r = normalizeAccessPath(root);
    if (r === undefined) continue;
    for (const dir of configured) {
      const c = normalizeAccessPath(dir);
      if (c === undefined) continue;
      if (within(r, c)) add(root);
      else if (within(c, r)) add(dir);
    }
  }
  return kept;
}

export function sameSet(a: readonly string[], b: readonly string[]): boolean {
  const x = norm(a);
  const y = norm(b);
  if (x === null || y === null) return false;
  return x.every((p) => coveredBy(y, p)) && y.every((p) => coveredBy(x, p));
}

export function readAllowedBy(effective: readonly string[], target: string): ReadOutcome {
  const e = norm(effective);
  const t = normalizeAccessPath(target);
  if (e === null || t === undefined) return 'denied';
  return coveredBy(e, t) ? 'allowed' : 'denied';
}

export interface ContractPredictionX1 {
  rule: ContractRule;
  coverage: ContractCoverage;
  rowId: string | null;
  basis: string[];
  effective: string[];
  read: ReadOutcome;
  rootsListExpected: boolean;
}

/** The contract prediction for one host unit. */
export function predictHostUnit(args: {
  rows: readonly ContractRowLite[];
  factors: ContractFactors;
  configured: readonly string[];
  rootsSent: readonly string[] | null;
  target: string;
  /** Source basis for a server version the table has no rows for. */
  sourceBasis?: readonly string[];
}): ContractPredictionX1 {
  const rule = ruleFor(args.factors);
  const row = selectRow(args.rows, args.factors);
  const rowUsable =
    row !== null &&
    row.outcome === 'matches_contract' &&
    row.afterConnectSource === RULE_SOURCE[rule];
  const fromSource =
    row === null &&
    args.sourceBasis !== undefined &&
    !args.rows.some((r) => r.serverVersion === args.factors.serverVersion);
  let coverage: ContractCoverage = rowUsable ? 'row' : fromSource ? 'out_of_table' : 'no_row';
  const basis = rowUsable && row ? [...row.basis] : fromSource ? [...args.sourceBasis!] : [];
  let effective: string[];
  if (rule === 'command_line') {
    effective = [...args.configured];
  } else {
    const roots = args.rootsSent ?? [];
    const applied = rule === 'roots_confine' ? confineRoots(roots, args.configured) : [...roots];
    if (applied.length > 0) {
      effective = applied;
    } else {
      // server.js updateAllowedDirectoriesFromRoots: no valid roots before any were in force
      // logs "No valid root directories provided by client" and keeps the command-line dirs.
      effective = [...args.configured];
      if (coverage === 'row') coverage = 'out_of_table';
      basis.push(
        'server.js updateAllowedDirectoriesFromRoots: no valid (or no confined) roots before any were in force keep the command-line directories',
      );
    }
  }
  return {
    rule,
    coverage,
    rowId: row?.cellId ?? null,
    basis,
    effective,
    read: readAllowedBy(effective, args.target),
    rootsListExpected: rule !== 'command_line' || (row?.serverInitiatedRootsList ?? 0) > 0,
  };
}

export interface ContractCheckX1 extends ContractPredictionX1 {
  status: ContractStatus;
  residuals: string[];
}

export function checkHostUnit(
  prediction: ContractPredictionX1,
  observed: {
    effective: readonly string[] | null;
    read: ReadOutcome | null;
    rootsListRequests: number;
  },
  label: (p: string) => string,
): ContractCheckX1 {
  if (prediction.coverage === 'no_row' || observed.effective === null || observed.read === null) {
    return { ...prediction, status: 'not_decidable', residuals: [] };
  }
  const residuals: string[] = [];
  if (!sameSet(observed.effective, prediction.effective)) {
    residuals.push(
      `effective set {${observed.effective.map(label).join(', ')}} where the contract predicts {${prediction.effective.map(label).join(', ')}}`,
    );
  }
  if (observed.read !== prediction.read) {
    residuals.push(`read ${observed.read} where the contract predicts ${prediction.read}`);
  }
  if (observed.rootsListRequests > 0 !== prediction.rootsListExpected) {
    residuals.push(
      `${observed.rootsListRequests} server-initiated roots/list where the contract predicts ${prediction.rootsListExpected ? 'at least one' : 'none'}`,
    );
  }
  return {
    ...prediction,
    status: residuals.length === 0 ? 'matches_contract' : 'contract_residual',
    residuals,
  };
}
