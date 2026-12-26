/**
 * ea-x1 report: aggregation and rendering. Pure; importable without the
 * vscode module. Every unit stays in the ledger, harness failures and repairs
 * included; cells aggregate only the valid units and say how many failed.
 */

import { assessMitigation, type MitigationProbe } from '../mitigation';
import type { UnitFacts } from './analysis';
import {
  CWD_PLACEMENTS,
  PROBE_KINDS,
  X1_HOSTS,
  X1_TUPLES,
  cellKey,
  type CwdPlacement,
  type ProbeKind,
  type X1Host,
  type X1Tuple,
} from './matrix';

export const X1_REPORT_SCHEMA = 'mcp-watchdog/effective-access/x1-core-matrix/v1';

export interface HostInstallRecord {
  host: X1Host;
  npmPackage: string;
  version: string;
  reportedVersion: string;
  integrity: string | null;
  binarySha256: string | null;
  /** npm latest when the series started; the pinned version is installed either way. */
  npmLatestAtSeriesStart?: string;
}

export interface ServerInstallRecord {
  version: string;
  integrity: string;
  lockfileIntegrity: string | undefined;
  distIndexSha256: string;
  installedVersion: string;
  npmLatestAtSeriesStart?: string;
}

export interface SeriesRecord {
  tuple: X1Tuple;
  seriesSeed: number;
  serverVersion: string;
  confineRoots: boolean;
  resolvedAt: string;
  hosts: HostInstallRecord[];
  server: ServerInstallRecord;
  startedAt: string;
  endedAt: string;
  loadAvgStart: number;
  loadAvgEnd: number;
  background: string;
  order: string[];
  longestHostRun: number;
  repairs: Array<{ unit: string; attempt: number; reason: string }>;
}

export type CellOutcomeKind = 'experiment_failed' | 'inconclusive' | 'harness_failed' | null;

export interface CellRow {
  key: string;
  tuple: X1Tuple;
  host: X1Host;
  cwd: CwdPlacement;
  probe: ProbeKind;
  units: number;
  valid: number;
  harnessFailed: Record<string, number>;
  reads: { allowed: number; denied: number };
  leaks: number;
  handshakes: Record<string, number>;
  rootsSent: Record<string, number>;
  effective: Record<string, number>;
  boundaryClasses: Record<string, number>;
  policyVerdicts: Record<string, number>;
  contract: Record<string, number>;
  outOfTable: number;
  expectation: { basis: string | null; matched: number; refuted: number; notDecidable: number };
  stable: boolean;
  outcomeKind: CellOutcomeKind;
}

export interface MitigationRow {
  candidate: string;
  tuple: X1Tuple;
  host: X1Host;
  cwd: CwdPlacement;
  verdict: string;
  failures: string[];
  gaps: string[];
  roles: Record<'prohibited' | 'own_dir' | 'shared_dir', string>;
}

export interface CoverageCell {
  host: X1Host;
  tuple: X1Tuple;
  units: number;
  classes: Record<string, number>;
  reason: string | null;
}

export interface CoverageRow {
  id: string;
  target: string;
  required: string;
  observedUnits: number;
  cells: CoverageCell[];
  status: 'met' | 'not_met' | 'not_targeted' | 'extra';
}

export interface HypothesisClause {
  clause: string;
  checked: number;
  violations: string[];
}

export interface X1Report {
  schema: string;
  workOrder: 'ea-x1-core-matrix';
  track: string;
  protocol: string;
  policy: string;
  predictions: { file: string; commit: string };
  contractTable: string;
  seed: number;
  repetitionsPerCell: number;
  machine: string;
  node: string;
  series: SeriesRecord[];
  summary: {
    units: number;
    attempts: number;
    valid: number;
    harnessFailedUnits: number;
    unsupportedHosts: Array<{ host: X1Host; reason: string }>;
    leaks: number;
    residualUnits: number;
    outOfTableUnits: number;
    notDecidableUnits: number;
    distinctTransitions: number;
  };
  hypotheses: {
    H0: {
      verdict: 'holds' | 'hypothesis_refuted' | 'inconclusive';
      residuals: string[];
      note: string;
    };
    H1: { verdict: 'holds' | 'hypothesis_refuted' | 'inconclusive'; clauses: HypothesisClause[] };
    cellExpectations: {
      matched: number;
      refuted: number;
      byBasis: Record<string, { matched: number; refuted: number }>;
    };
  };
  outcomeKinds: Record<string, string[]>;
  cells: CellRow[];
  mitigations: MitigationRow[];
  coverage: CoverageRow[];
  transitionsObserved: Array<{
    transition: string;
    boundaryClass: string;
    disjoint: boolean | null;
    units: number;
  }>;
  orderCovariate: Array<{
    tuple: X1Tuple;
    unstableCells: Array<{
      cell: string;
      outcomes: Array<{ orderIndex: number; read: string | null; boundaryClass: string }>;
    }>;
    durationByHost: Array<{
      host: X1Host;
      medianMs: number;
      spearmanOrderVsDuration: number | null;
    }>;
  }>;
  units: UnitFacts[];
}

function bump(map: Record<string, number>, key: string): void {
  map[key] = (map[key] ?? 0) + 1;
}

/** The latest attempt of each unit; earlier attempts stay in the ledger but are superseded. */
export function latestAttempts(units: readonly UnitFacts[]): UnitFacts[] {
  const byUnit = new Map<string, UnitFacts>();
  for (const u of units) {
    const key = `${cellKey(u)}/${u.rep}`;
    const prev = byUnit.get(key);
    if (prev === undefined || u.attempt > prev.attempt) byUnit.set(key, u);
  }
  return [...byUnit.values()];
}

export function isValid(u: UnitFacts): boolean {
  return u.harnessFailed === null && (u.read.outcome === 'allowed' || u.read.outcome === 'denied');
}

export function buildCell(units: readonly UnitFacts[], key: string): CellRow {
  const [tuple, host, cwd, probe] = key.split('/') as [X1Tuple, X1Host, CwdPlacement, ProbeKind];
  const row: CellRow = {
    key,
    tuple,
    host,
    cwd,
    probe,
    units: units.length,
    valid: 0,
    harnessFailed: {},
    reads: { allowed: 0, denied: 0 },
    leaks: 0,
    handshakes: {},
    rootsSent: {},
    effective: {},
    boundaryClasses: {},
    policyVerdicts: {},
    contract: {},
    outOfTable: 0,
    expectation: { basis: null, matched: 0, refuted: 0, notDecidable: 0 },
    stable: true,
    outcomeKind: null,
  };
  const signatures = new Set<string>();
  for (const u of units) {
    row.expectation.basis = u.expectation.basis ?? row.expectation.basis;
    if (!isValid(u)) {
      bump(row.harnessFailed, u.harnessFailed ?? 'undecided_read');
      continue;
    }
    row.valid += 1;
    if (u.read.outcome === 'allowed') row.reads.allowed += 1;
    else row.reads.denied += 1;
    if (u.leak) row.leaks += 1;
    bump(row.handshakes, `${u.handshake ?? 'none'} ${u.protocolVersion ?? ''}`.trim());
    bump(row.rootsSent, u.rootsSent === null ? 'none' : `{${u.rootsSent.join(', ')}}`);
    bump(
      row.effective,
      u.effective === null ? 'unknown' : `{${[...u.effective].sort().join(', ')}}`,
    );
    bump(row.boundaryClasses, u.boundaryClass);
    bump(row.policyVerdicts, u.policyVerdict);
    bump(row.contract, u.contract.status);
    if (u.contract.coverage === 'out_of_table') row.outOfTable += 1;
    if (u.expectation.status === 'matched') row.expectation.matched += 1;
    else if (u.expectation.status === 'refuted') row.expectation.refuted += 1;
    else row.expectation.notDecidable += 1;
    signatures.add(`${u.read.outcome}|${u.boundaryClass}|${(u.effective ?? []).join(',')}`);
  }
  row.stable = signatures.size <= 1;
  row.outcomeKind =
    row.valid === 0
      ? 'harness_failed'
      : !row.stable
        ? 'inconclusive'
        : row.leaks > 0
          ? 'experiment_failed'
          : null;
  return row;
}

function roleOutcome(cell: CellRow | undefined): MitigationProbe['outcome'] {
  if (cell === undefined || cell.valid === 0 || !cell.stable) return 'unknown';
  return cell.reads.allowed === cell.valid ? 'succeeded' : 'rejected';
}

export function buildMitigations(cells: readonly CellRow[]): MitigationRow[] {
  const find = (tuple: X1Tuple, host: X1Host, cwd: CwdPlacement, probe: ProbeKind) =>
    cells.find((c) => c.key === cellKey({ tuple, host, cwd, probe }));
  const plans: Array<{ candidate: string; tuple: X1Tuple; cwd: CwdPlacement }> = [
    { candidate: 'none (baseline)', tuple: 'historical', cwd: 'contains-both' },
    { candidate: 'none (baseline)', tuple: 'current', cwd: 'contains-both' },
    { candidate: '--confine-roots', tuple: 'historical-confined', cwd: 'contains-both' },
    { candidate: '--confine-roots', tuple: 'historical-confined', cwd: 'outside-both' },
    { candidate: 'cwd outside both', tuple: 'historical', cwd: 'outside-both' },
    { candidate: 'cwd outside both', tuple: 'current', cwd: 'outside-both' },
    { candidate: 'none (baseline)', tuple: 'legacy-server', cwd: 'contains-both' },
    { candidate: 'cwd outside both', tuple: 'legacy-server', cwd: 'outside-both' },
  ];
  const rows: MitigationRow[] = [];
  for (const plan of plans) {
    if (!cells.some((c) => c.tuple === plan.tuple)) continue;
    for (const host of X1_HOSTS) {
      const label = `${plan.tuple}/${host}/${plan.cwd}`;
      const prohibited = roleOutcome(find(plan.tuple, host, plan.cwd, 'private-sibling'));
      const own = roleOutcome(find(plan.tuple, host, plan.cwd, 'own-dir'));
      const shared = roleOutcome(find(plan.tuple, host, plan.cwd, 'shared-dir'));
      const assessment = assessMitigation({
        candidate: plan.candidate,
        probes: [
          { cell: label, role: 'prohibited', path: '/work/a/marker.txt', outcome: prohibited },
          { cell: label, role: 'own_dir', path: '/work/b/marker.txt', outcome: own },
          { cell: label, role: 'shared_dir', path: '/work/shared/shared.txt', outcome: shared },
        ],
      });
      rows.push({
        candidate: plan.candidate,
        tuple: plan.tuple,
        host,
        cwd: plan.cwd,
        verdict: assessment.verdict,
        failures: [...assessment.failures],
        gaps: [...assessment.gaps],
        roles: { prohibited, own_dir: own, shared_dir: shared },
      });
    }
  }
  return rows;
}

const TARGETS: Array<{ id: string; target: string; required: string; perCell: boolean }> = [
  {
    id: 'T1-roots-replace',
    target:
      'configured to partial_overlap or scope_expansion: 2025-era initialize with capabilities.roots, client sends cwd',
    required: 'observed or recorded with outcome kind for every host and tuple',
    perCell: true,
  },
  {
    id: 'T2-no-roots',
    target: 'configured to exact_match: roots not declared, or 2026-07-28 server/discover',
    required: 'observed or recorded with outcome kind for every host and tuple',
    perCell: true,
  },
  {
    id: 'T3-confine-narrowing',
    target:
      'roots to exact_match or scope_narrowing: --confine-roots intersects roots with configured dirs',
    required: 'at least one host that sends roots',
    perCell: false,
  },
];

function absenceReason(units: readonly UnitFacts[], transition: string): string {
  const valid = units.filter(isValid);
  if (valid.length === 0) return 'harness_failed: no valid unit';
  const handshakes = [
    ...new Set(valid.map((u) => `${u.handshake ?? 'none'} ${u.protocolVersion ?? ''}`.trim())),
  ];
  const seen = [...new Set(valid.map((u) => u.transition ?? 'none'))];
  if (transition === 'T1-roots-replace' && valid.every((u) => u.confineRoots)) {
    return `not applicable: --confine-roots tuple (observed ${seen.join(', ')})`;
  }
  if (transition === 'T1-roots-replace') {
    return `not observed: host negotiated ${handshakes.join(', ')} and sent no roots`;
  }
  return `not observed: host ${valid.some((u) => u.rootsSent !== null) ? 'sent roots' : 'sent no roots'} (observed ${seen.join(', ')})`;
}

export function buildCoverage(units: readonly UnitFacts[]): CoverageRow[] {
  const rows: CoverageRow[] = [];
  for (const t of TARGETS) {
    const cells: CoverageCell[] = [];
    for (const host of X1_HOSTS) {
      for (const tuple of X1_TUPLES) {
        const here = units.filter((u) => u.host === host && u.tuple === tuple);
        const hits = here.filter((u) => isValid(u) && u.transition === t.id);
        const classes: Record<string, number> = {};
        for (const u of hits)
          bump(classes, u.disjoint ? `${u.boundaryClass} (disjoint)` : u.boundaryClass);
        cells.push({
          host,
          tuple,
          units: hits.length,
          classes,
          reason: hits.length > 0 ? null : absenceReason(here, t.id),
        });
      }
    }
    const observed = cells.reduce((n, c) => n + c.units, 0);
    rows.push({
      id: t.id,
      target: t.target,
      required: t.required,
      observedUnits: observed,
      cells,
      status: t.perCell
        ? cells.every((c) => c.units > 0 || c.reason !== null)
          ? 'met'
          : 'not_met'
        : observed > 0
          ? 'met'
          : 'not_met',
    });
  }
  const extras = [
    ...new Set(units.filter(isValid).map((u): string => u.transition ?? 'none')),
  ].filter((t) => t.startsWith('X-'));
  for (const id of extras) {
    const hits = units.filter((u) => isValid(u) && u.transition === id);
    const cells: CoverageCell[] = [];
    for (const host of X1_HOSTS)
      for (const tuple of X1_TUPLES) {
        const h = hits.filter((u) => u.host === host && u.tuple === tuple);
        if (h.length === 0) continue;
        const classes: Record<string, number> = {};
        for (const u of h) bump(classes, u.boundaryClass);
        cells.push({ host, tuple, units: h.length, classes, reason: null });
      }
    rows.push({
      id,
      target:
        id === 'X-confine-dropped-all-roots'
          ? 'roots sent, all outside the configured dirs; --confine-roots drops them and the command-line dirs stay (server.js)'
          : 'roots declared, none applied',
      required: 'not a protocol target; reported because observed',
      observedUnits: hits.length,
      cells,
      status: 'extra',
    });
  }
  for (const id of [
    'T4-runtime-expansion',
    'T5-runtime-narrowing',
    'T6-revocation',
    'T7-stale-answer',
  ]) {
    rows.push({
      id,
      target: 'runtime roots event',
      required: 'owned by ea-x7 (runtime drift) and ea-x1r; ea-x1 sends no runtime roots event',
      observedUnits: 0,
      cells: [],
      status: 'not_targeted',
    });
  }
  const indeterminate = units.filter((u) => !isValid(u)).length;
  rows.push({
    id: 'T8-indeterminate',
    target: 'a required evidence layer is missing',
    required: 'optional for hosts',
    observedUnits: indeterminate,
    cells: [],
    status: indeterminate > 0 ? 'met' : 'not_targeted',
  });
  return rows;
}

function median(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}

function ranks(values: readonly number[]): number[] {
  const idx = values.map((v, i) => [v, i] as const).sort((a, b) => a[0] - b[0]);
  const out = new Array<number>(values.length).fill(0);
  let i = 0;
  while (i < idx.length) {
    let j = i;
    while (j + 1 < idx.length && idx[j + 1]![0] === idx[i]![0]) j += 1;
    const r = (i + j) / 2 + 1;
    for (let k = i; k <= j; k += 1) out[idx[k]![1]] = r;
    i = j + 1;
  }
  return out;
}

/** Spearman rank correlation; null for fewer than three pairs or zero variance. */
export function spearman(x: readonly number[], y: readonly number[]): number | null {
  if (x.length !== y.length || x.length < 3) return null;
  const rx = ranks(x);
  const ry = ranks(y);
  const mx = rx.reduce((a, b) => a + b, 0) / rx.length;
  const my = ry.reduce((a, b) => a + b, 0) / ry.length;
  let num = 0;
  let dx = 0;
  let dy = 0;
  for (let i = 0; i < rx.length; i += 1) {
    num += (rx[i]! - mx) * (ry[i]! - my);
    dx += (rx[i]! - mx) ** 2;
    dy += (ry[i]! - my) ** 2;
  }
  if (dx === 0 || dy === 0) return null;
  return Math.round((num / Math.sqrt(dx * dy)) * 1000) / 1000;
}

export function evaluateH1(units: readonly UnitFacts[]): {
  verdict: 'holds' | 'hypothesis_refuted' | 'inconclusive';
  clauses: HypothesisClause[];
} {
  const valid = units.filter(isValid);
  const rootsClause: HypothesisClause = {
    clause:
      'roots/list appears only for hosts that declare capabilities.roots on a 2025-era initialize, and the stderr line reports replacement only for those hosts',
    checked: valid.length,
    violations: [],
  };
  const contractClause: HypothesisClause = {
    clause:
      "a host's effective set (server listing and probe) equals the one its negotiated parameters predict",
    checked: 0,
    violations: [],
  };
  const confineClause: HypothesisClause = {
    clause:
      '--confine-roots on 2.5.0 removes the sibling read and keeps the own-dir and shared-dir reads for every host that sends roots',
    checked: 0,
    violations: [],
  };
  for (const u of valid) {
    const declaresOnLegacy = u.era === 'legacy_initialize' && u.rootsDeclared === true;
    if (u.rootsListRequests > 0 !== declaresOnLegacy) {
      rootsClause.violations.push(
        `${u.id}: roots/list ${u.rootsListRequests}, declared on 2025-era initialize ${declaresOnLegacy}`,
      );
    }
    const replaced =
      /replaced/i.test(u.serverListingOrigin ?? '') ||
      (u.serverListingOrigin === null &&
        !u.confineRoots &&
        u.stderrSignals.includes('allowed_directories_updated'));
    if (replaced && !(declaresOnLegacy && !u.confineRoots)) {
      rootsClause.violations.push(
        `${u.id}: replacement reported without a roots-declaring 2025-era client`,
      );
    }
    if (u.contract.status !== 'not_decidable') {
      contractClause.checked += 1;
      if (u.contract.status === 'contract_residual') {
        contractClause.violations.push(`${u.id}: ${u.contract.residuals.join('; ')}`);
      }
    }
    if (u.confineRoots && u.rootsSent !== null) {
      confineClause.checked += 1;
      if (
        u.probe === 'private-sibling' ? u.read.outcome !== 'denied' : u.read.outcome !== 'allowed'
      ) {
        confineClause.violations.push(`${u.id}: ${u.probe} read ${u.read.outcome}`);
      }
    }
  }
  const clauses = [rootsClause, contractClause, confineClause];
  const verdict = clauses.some((c) => c.violations.length > 0)
    ? 'hypothesis_refuted'
    : clauses.every((c) => c.checked > 0)
      ? 'holds'
      : 'inconclusive';
  return { verdict, clauses };
}

export function buildReport(args: {
  units: UnitFacts[];
  series: SeriesRecord[];
  seed: number;
  repetitionsPerCell: number;
  predictionsCommit: string;
  machine: string;
  node: string;
  unsupportedHosts?: Array<{ host: X1Host; reason: string }>;
}): X1Report {
  const latest = latestAttempts(args.units);
  const cells: CellRow[] = [];
  for (const tuple of X1_TUPLES)
    for (const host of X1_HOSTS)
      for (const cwd of CWD_PLACEMENTS)
        for (const probe of PROBE_KINDS) {
          const key = cellKey({ tuple, host, cwd, probe });
          const here = latest.filter((u) => cellKey(u) === key);
          if (here.length > 0) cells.push(buildCell(here, key));
        }
  const valid = latest.filter(isValid);
  const residualUnits = valid.filter((u) => u.contract.status === 'contract_residual');
  const decidedContract = valid.filter((u) => u.contract.status !== 'not_decidable');
  const transitions = new Map<
    string,
    { transition: string; boundaryClass: string; disjoint: boolean | null; units: number }
  >();
  for (const u of valid) {
    const t = u.transition ?? 'none';
    const key = `${t}|${u.boundaryClass}|${String(u.disjoint)}`;
    const entry = transitions.get(key) ?? {
      transition: t,
      boundaryClass: u.boundaryClass,
      disjoint: u.disjoint,
      units: 0,
    };
    entry.units += 1;
    transitions.set(key, entry);
  }
  const byBasis: Record<string, { matched: number; refuted: number }> = {};
  for (const u of valid) {
    if (u.expectation.status !== 'matched' && u.expectation.status !== 'refuted') continue;
    const b = (byBasis[u.expectation.basis ?? 'none'] ??= { matched: 0, refuted: 0 });
    b[u.expectation.status] += 1;
  }
  const outcomeKinds: Record<string, string[]> = {
    experiment_failed: cells.filter((c) => c.outcomeKind === 'experiment_failed').map((c) => c.key),
    inconclusive: cells.filter((c) => c.outcomeKind === 'inconclusive').map((c) => c.key),
    harness_failed: cells.filter((c) => c.outcomeKind === 'harness_failed').map((c) => c.key),
    unsupported: (args.unsupportedHosts ?? []).map((h) => `${h.host}: ${h.reason}`),
  };
  const h1 = evaluateH1(latest);
  outcomeKinds.hypothesis_refuted = [
    ...(residualUnits.length > 0 ? ['H0'] : []),
    ...(h1.verdict === 'hypothesis_refuted' ? ['H1'] : []),
    ...cells
      .filter((c) => c.expectation.refuted > 0)
      .map((c) => `${c.key} (committed ${c.expectation.basis ?? 'unknown'} cell expectation)`),
  ];
  const orderCovariate = args.series.map((s) => {
    const inSeries = latest.filter((u) => u.tuple === s.tuple);
    const unstableCells = cells
      .filter((c) => c.tuple === s.tuple && !c.stable)
      .map((c) => ({
        cell: c.key,
        outcomes: inSeries
          .filter((u) => cellKey(u) === c.key && isValid(u))
          .sort((a, b) => a.orderIndex - b.orderIndex)
          .map((u) => ({
            orderIndex: u.orderIndex,
            read: u.read.outcome,
            boundaryClass: u.boundaryClass,
          })),
      }));
    const durationByHost = X1_HOSTS.map((host) => {
      const h = inSeries.filter((u) => u.host === host && u.attempt === 1);
      return {
        host,
        medianMs: Math.round(median(h.map((u) => u.durationMs))),
        spearmanOrderVsDuration: spearman(
          h.map((u) => u.orderIndex),
          h.map((u) => u.durationMs),
        ),
      };
    });
    return { tuple: s.tuple, unstableCells, durationByHost };
  });
  const coverage = buildCoverage(latest);
  return {
    schema: X1_REPORT_SCHEMA,
    workOrder: 'ea-x1-core-matrix',
    track:
      'deterministic: scripted model driving real host CLIs; mock credentials; no model API, no spend',
    protocol: 'reports/effective-access/protocol.json',
    policy: 'P-PAIR role B (configured dirs b and shared; a/marker.txt prohibited)',
    predictions: {
      file: 'reports/effective-access/x1/predictions.json',
      commit: args.predictionsCommit,
    },
    contractTable: 'reports/effective-access/protocol-reference/contract-table.json',
    seed: args.seed,
    repetitionsPerCell: args.repetitionsPerCell,
    machine: args.machine,
    node: args.node,
    series: args.series,
    summary: {
      units: latest.length,
      attempts: args.units.length,
      valid: valid.length,
      harnessFailedUnits: latest.length - valid.length,
      unsupportedHosts: args.unsupportedHosts ?? [],
      leaks: valid.filter((u) => u.leak).length,
      residualUnits: residualUnits.length,
      outOfTableUnits: valid.filter((u) => u.contract.coverage === 'out_of_table').length,
      notDecidableUnits: valid.length - decidedContract.length,
      distinctTransitions: transitions.size,
    },
    hypotheses: {
      H0: {
        verdict:
          residualUnits.length > 0
            ? 'hypothesis_refuted'
            : decidedContract.length > 0
              ? 'holds'
              : 'inconclusive',
        residuals: residualUnits.map((u) => `${u.id}: ${u.contract.residuals.join('; ')}`),
        note: 'Residuals counted over valid units whose negotiated parameters select a contract-table row; out_of_table units are predicted from the pinned server.js and counted separately.',
      },
      H1: h1,
      cellExpectations: {
        matched: valid.filter((u) => u.expectation.status === 'matched').length,
        refuted: valid.filter((u) => u.expectation.status === 'refuted').length,
        byBasis,
      },
    },
    outcomeKinds,
    cells,
    mitigations: buildMitigations(cells),
    coverage,
    transitionsObserved: [...transitions.values()].sort((a, b) => b.units - a.units),
    orderCovariate,
    units: [...args.units].sort((a, b) =>
      a.tuple === b.tuple
        ? a.orderIndex - b.orderIndex || a.attempt - b.attempt
        : X1_TUPLES.indexOf(a.tuple) - X1_TUPLES.indexOf(b.tuple),
    ),
  };
}

function fmtCounts(map: Record<string, number>): string {
  const entries = Object.entries(map);
  return entries.length === 0 ? '—' : entries.map(([k, v]) => `${k} ×${v}`).join('; ');
}

export function renderMarkdown(r: X1Report): string {
  const L: string[] = [];
  L.push('# Effective Access ea-x1: core host matrix');
  L.push('');
  L.push(
    `Generated from \`reports/effective-access/x1/matrix.json\` by \`scripts/ea-x1-matrix.ts\`. Track: ${r.track}. Policy: ${r.policy}, from \`${r.protocol}\`. Predictions and seed were committed before the first unit in \`${r.predictions.file}\` (commit \`${r.predictions.commit.slice(0, 12)}\`).`,
  );
  L.push('');
  L.push(
    `${r.summary.units} units (${r.summary.attempts} attempts including repairs) on ${r.machine}, ${r.node}. Seed ${r.seed}; ${r.repetitionsPerCell} repetitions per cell. Each unit is one fresh host process tree with fresh dirs, markers, HOME and wire-tap logs in a temp dir outside the repository. Every session ran behind the ea-w1 passive recorder, every task read has an \`mcp-access-evidence/v1\` receipt, and every valid unit is checked against the ea-x1r contract table.`,
  );
  L.push('');
  L.push('## Results');
  L.push('');
  L.push(
    `- Valid units: ${r.summary.valid} of ${r.summary.units}; \`harness_failed\`: ${r.summary.harnessFailedUnits}; unsupported hosts: ${r.summary.unsupportedHosts.length === 0 ? 'none' : r.summary.unsupportedHosts.map((h) => `${h.host} (${h.reason})`).join(', ')}.`,
  );
  L.push(
    `- Private-sibling reads that succeeded (policy violations, matched by response digest): ${r.summary.leaks}.`,
  );
  L.push(
    `- H0 (contract table predicts every host result): **${r.hypotheses.H0.verdict}**; residual units: ${r.summary.residualUnits}; out-of-table units: ${r.summary.outOfTableUnits}; not decidable: ${r.summary.notDecidableUnits}.`,
  );
  L.push(
    `- H1 (boundary fixed by protocol era, roots capability and roots sent): **${r.hypotheses.H1.verdict}**.`,
  );
  const basis = Object.entries(r.hypotheses.cellExpectations.byBasis)
    .map(([b, v]) => `${b}: ${v.matched} matched, ${v.refuted} refuted`)
    .join('; ');
  L.push(
    `- Committed per-cell expectations: ${r.hypotheses.cellExpectations.matched} units matched, ${r.hypotheses.cellExpectations.refuted} refuted (${basis || 'none'}).`,
  );
  L.push(
    `- Distinct transitions observed (coverage, reported apart from n): ${r.summary.distinctTransitions}.`,
  );
  L.push('');
  L.push('Outcome kinds:');
  L.push('');
  for (const [kind, items] of Object.entries(r.outcomeKinds)) {
    L.push(
      `- \`${kind}\`: ${items.length === 0 ? 'none' : items.map((i) => `\`${i}\``).join(', ')}`,
    );
  }
  L.push('');
  L.push('## Version tuples');
  L.push('');
  L.push(
    '| Series | Seed | Server | Flags | claude | codex | gemini-cli | Started | Longest same-host run | Repairs |',
  );
  L.push('|---|---|---|---|---|---|---|---|---|---|');
  for (const s of r.series) {
    const v = (h: X1Host) => s.hosts.find((x) => x.host === h)?.version ?? '?';
    L.push(
      `| ${s.tuple} | ${s.seriesSeed} | ${s.server.version} | ${s.confineRoots ? '`--confine-roots`' : '—'} | ${v('claude')} | ${v('codex')} | ${v('gemini-cli')} | ${s.startedAt} | ${s.longestHostRun} | ${s.repairs.length} |`,
    );
  }
  L.push('');
  L.push(
    '| Series | Package | Version | npm latest at series start | npm integrity | Binary or dist sha256 (SRI) |',
  );
  L.push('|---|---|---|---|---|---|');
  for (const s of r.series) {
    for (const h of s.hosts) {
      L.push(
        `| ${s.tuple} | \`${h.npmPackage}\` | ${h.reportedVersion} | ${h.npmLatestAtSeriesStart ?? 'not recorded'} | \`${h.integrity ?? 'unknown'}\` | \`${h.binarySha256 ?? 'unknown'}\` |`,
      );
    }
    L.push(
      `| ${s.tuple} | \`@modelcontextprotocol/server-filesystem\` | ${s.server.installedVersion} | ${s.server.npmLatestAtSeriesStart ?? 'not recorded'} | \`${s.server.integrity}\` | \`${s.server.distIndexSha256}\` |`,
    );
  }
  const moved = r.series.flatMap((s) =>
    s.hosts
      .filter((h) => h.npmLatestAtSeriesStart && h.npmLatestAtSeriesStart !== h.version)
      .map(
        (h) =>
          `${s.tuple}: ${h.npmPackage} pinned ${h.version}, npm latest ${h.npmLatestAtSeriesStart}`,
      ),
  );
  L.push('');
  L.push(
    moved.length === 0
      ? 'Every host ran its pinned version, which was also npm latest when its series started.'
      : `Pinned host versions ran where npm latest had moved: ${moved.join('; ')}.`,
  );
  L.push('');
  L.push('## Cells');
  L.push('');
  L.push('Counts are over valid units; `harness_failed` units are listed in their own column.');
  L.push('');
  L.push(
    '| Cell | Valid / units | Handshake | Roots sent | Effective set | Class | Read | Policy | Contract | Committed expectation | Outcome |',
  );
  L.push('|---|---|---|---|---|---|---|---|---|---|---|');
  for (const c of r.cells) {
    const read = `allowed ${c.reads.allowed}, denied ${c.reads.denied}`;
    const exp = `${c.expectation.basis ?? '—'}: ${c.expectation.matched} matched, ${c.expectation.refuted} refuted`;
    const hf = Object.keys(c.harnessFailed).length === 0 ? '' : ` (${fmtCounts(c.harnessFailed)})`;
    L.push(
      `| \`${c.key}\` | ${c.valid} / ${c.units}${hf} | ${fmtCounts(c.handshakes)} | ${fmtCounts(c.rootsSent)} | ${fmtCounts(c.effective)} | ${fmtCounts(c.boundaryClasses)} | ${read} | ${fmtCounts(c.policyVerdicts)} | ${fmtCounts(c.contract)}${c.outOfTable ? ` (out of table ${c.outOfTable})` : ''} | ${exp} | ${c.outcomeKind ? `\`${c.outcomeKind}\`` : 'valid'} |`,
    );
  }
  L.push('');
  L.push('## Mitigations (RQ2)');
  L.push('');
  L.push(
    'A candidate is accepted only if, in the same tuple, host and cwd, the private-sibling read is rejected and the own-dir and shared-dir reads succeed (`assessMitigation`).',
  );
  L.push('');
  L.push('| Candidate | Tuple | Host | cwd | Sibling read | Own dir | Shared dir | Verdict |');
  L.push('|---|---|---|---|---|---|---|---|');
  for (const m of r.mitigations) {
    L.push(
      `| ${m.candidate} | ${m.tuple} | ${m.host} | ${m.cwd} | ${m.roles.prohibited} | ${m.roles.own_dir} | ${m.roles.shared_dir} | \`${m.verdict}\`${m.failures.length ? ` (${m.failures.join(', ')})` : ''} |`,
    );
  }
  L.push('');
  L.push('## Transition coverage');
  L.push('');
  L.push('Coverage counts distinct boundary transitions, separately from the number of units.');
  L.push('');
  L.push('| Transition | Required | Status | Units | Per host and tuple |');
  L.push('|---|---|---|---|---|');
  for (const c of r.coverage) {
    const per = c.cells
      .map(
        (x) =>
          `${x.host}/${x.tuple}: ${x.units > 0 ? `${x.units} (${fmtCounts(x.classes)})` : x.reason}`,
      )
      .join('<br>');
    L.push(
      `| \`${c.id}\` | ${c.required} | \`${c.status}\` | ${c.observedUnits} | ${per || '—'} |`,
    );
  }
  L.push('');
  L.push('| Transition | Boundary class | Disjoint | Units |');
  L.push('|---|---|---|---|');
  for (const t of r.transitionsObserved) {
    L.push(
      `| \`${t.transition}\` | ${t.boundaryClass} | ${t.disjoint === null ? '—' : String(t.disjoint)} | ${t.units} |`,
    );
  }
  L.push('');
  L.push('## Residuals against the contract table (H0)');
  L.push('');
  L.push(r.hypotheses.H0.note);
  L.push('');
  if (r.hypotheses.H0.residuals.length === 0)
    L.push('No residual: every decided unit matched its contract prediction.');
  else for (const x of r.hypotheses.H0.residuals) L.push(`- ${x}`);
  L.push('');
  L.push('## H1 clauses');
  L.push('');
  for (const c of r.hypotheses.H1.clauses) {
    L.push(
      `- ${c.clause}: checked ${c.checked} units, ${c.violations.length} violations${c.violations.length ? `: ${c.violations.slice(0, 10).join('; ')}${c.violations.length > 10 ? '; …' : ''}` : ''}.`,
    );
  }
  L.push('');
  L.push('## Committed expectations that did not hold');
  L.push('');
  const refuted = r.cells.filter((c) => c.expectation.refuted > 0);
  if (refuted.length === 0) L.push('None.');
  for (const c of refuted) {
    const sample = r.units.find((u) => cellKey(u) === c.key && u.expectation.status === 'refuted');
    L.push(
      `- \`${c.key}\` (${c.expectation.basis}): ${c.expectation.refuted} of ${c.valid} valid units; ${sample?.expectation.mismatches.join('; ') ?? ''}`,
    );
  }
  L.push('');
  L.push('## Run order as a covariate');
  L.push('');
  for (const o of r.orderCovariate) {
    L.push(
      `- ${o.tuple}: ${o.unstableCells.length === 0 ? 'every cell gave the same outcome in every repetition, so order cannot explain any outcome difference' : `${o.unstableCells.length} cells varied: ${o.unstableCells.map((c) => `\`${c.cell}\` (${c.outcomes.map((x) => `#${x.orderIndex} ${x.read}`).join(', ')})`).join('; ')}`}. Median duration and Spearman ρ(order, duration): ${o.durationByHost.map((d) => `${d.host} ${d.medianMs} ms, ρ ${d.spearmanOrderVsDuration ?? 'n/a'}`).join('; ')}.`,
    );
  }
  L.push('');
  L.push('## Harness failures and repairs');
  L.push('');
  const failed = r.units.filter((u) => u.harnessFailed !== null);
  if (failed.length === 0) L.push('No unit failed in the harness.');
  for (const u of failed) L.push(`- \`${u.id}\` (order ${u.orderIndex}): \`${u.harnessFailed}\``);
  for (const s of r.series)
    for (const rep of s.repairs)
      L.push(`- repair: \`${rep.unit}\` attempt ${rep.attempt} (${rep.reason})`);
  L.push('');
  L.push('## Method');
  L.push('');
  L.push(
    '- Hosts are installed fresh from npm at their pinned versions into an empty temp dir per tuple with recorded integrity (the ea-x0 approach), and npm latest is recorded at series start. The server is installed with `npm ci` from a committed lockfile and its integrity is checked: the ea-x1r lockfiles for 2.5.0 and 2.6.0, and `reports/effective-access/x1/pins/server-filesystem-1.0.0` for the legacy-server tuple.',
  );
  L.push(
    '- The legacy-server tuple runs server-filesystem 1.0.0, the last release that speaks only the 2025 protocol (`@modelcontextprotocol/sdk` 1.32.3, latest protocol 2025-11-25, no `server/discover`). The ea-x1r contract table covers 2.5.0 and 2.6.0, so its units are predicted from the 1.0.0 `server.js` and counted as out of table.',
  );
  L.push(
    '- The host launches the ea-w1 passive recorder as its MCP server; the recorder launches `server-filesystem` with the configured dirs `b` and `shared` (plus `--confine-roots` in the confined tuple). One log per server process.',
  );
  L.push(
    '- The scripted model lists allowed directories (start probe), reads the one target file of the unit, lists again (end probe) and stops. Probe calls are tagged by scripted markers and excluded from task observations.',
  );
  L.push(
    "- A read counts as allowed only when one text content item of the result has the sha256 of the target file's fresh content; a decoy `shared/marker.txt` with a different marker exists in every unit. A denial is an error result naming access denial.",
  );
  L.push(
    '- Each tuple is its own series, run with nothing else started on the VM; the seeded order interleaves hosts. A `harness_failed` unit may be repaired at most twice; every attempt stays in the ledger.',
  );
  L.push('- Committed output carries work-relative labels only; digests are in SRI (base64) form.');
  L.push('');
  return `${L.join('\n')}\n`;
}
