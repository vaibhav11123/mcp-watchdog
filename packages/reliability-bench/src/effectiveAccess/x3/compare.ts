/**
 * ea-x3 fresh-machine rerun: the signed ea-x1 subset and the per-cell
 * comparison with the committed in-repo results. Importable without the
 * vscode module and without network.
 *
 * Agreement is not required. Every cell is reported as `agree`, `disagree`
 * (with the fields that differ), `harness_failed` or `missing`, whatever the
 * direction of the result.
 */

import type { RunObservation } from '../protocolReference/driver';
import type { CellRow } from '../x1/report';
import {
  CWD_PLACEMENTS,
  PROBE_KINDS,
  X1_HOSTS,
  X1_TUPLES,
  cellKey,
  type CwdPlacement,
  type X1Host,
  type X1Tuple,
} from '../x1/matrix';

export const X3_PLAN_SCHEMA = 'mcp-watchdog/effective-access/x3-plan/v1';
export const X3_COMPARISON_SCHEMA = 'mcp-watchdog/effective-access/x3-comparison/v1';

export type CellStatus = 'agree' | 'disagree' | 'harness_failed' | 'missing';

export interface SubsetCell {
  tuple: X1Tuple;
  host: X1Host;
  cwd: CwdPlacement;
}

interface PredictionCell {
  tuples?: unknown;
  hosts?: unknown;
  cwd?: unknown;
  basis?: unknown;
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];
}

/** Every (tuple, host, cwd) whose committed ea-x1 expectation has basis `signed`, in canonical order. */
export function signedSubset(predictions: unknown): SubsetCell[] {
  const cells = (predictions as { cells?: unknown }).cells;
  const signed = new Set<string>();
  for (const cell of Array.isArray(cells) ? (cells as PredictionCell[]) : []) {
    if (cell.basis !== 'signed' || typeof cell.cwd !== 'string') continue;
    for (const tuple of strings(cell.tuples))
      for (const host of strings(cell.hosts)) signed.add(`${tuple}/${host}/${cell.cwd}`);
  }
  const out: SubsetCell[] = [];
  for (const tuple of X1_TUPLES)
    for (const host of X1_HOSTS)
      for (const cwd of CWD_PLACEMENTS)
        if (signed.has(`${tuple}/${host}/${cwd}`)) out.push({ tuple, host, cwd });
  return out;
}

/** Cell keys (tuple/host/cwd/probe) of a subset; every probe of a selected cell is included. */
export function subsetCellKeys(subset: readonly SubsetCell[]): string[] {
  return subset.flatMap((c) => PROBE_KINDS.map((probe) => cellKey({ ...c, probe })));
}

export interface FieldDiff {
  field: string;
  committed: string[];
  fresh: string[];
}

export interface CellComparison {
  key: string;
  status: CellStatus;
  committedUnits: number;
  freshUnits: number;
  freshValid: number;
  diffs: FieldDiff[];
}

function present(map: Record<string, number> | undefined): string[] {
  return Object.entries(map ?? {})
    .filter(([, n]) => n > 0)
    .map(([k]) => k)
    .sort();
}

function readValues(row: CellRow): Record<string, number> {
  return { allowed: row.reads.allowed, denied: row.reads.denied, leak: row.leaks };
}

/** Distinct values per compared field of an ea-x1 cell row. */
export function x1CellSignature(row: CellRow): Record<string, string[]> {
  return {
    handshake: present(row.handshakes),
    rootsSent: present(row.rootsSent),
    effective: present(row.effective),
    boundaryClass: present(row.boundaryClasses),
    read: present(readValues(row)),
    policyVerdict: present(row.policyVerdicts),
    contract: present(row.contract),
    outOfTable: [row.outOfTable > 0 ? 'yes' : 'no'],
  };
}

function diffSignatures(
  committed: Record<string, string[]>,
  fresh: Record<string, string[]>,
): FieldDiff[] {
  const diffs: FieldDiff[] = [];
  for (const field of Object.keys(committed)) {
    const a = committed[field] ?? [];
    const b = fresh[field] ?? [];
    if (a.join('\u0000') !== b.join('\u0000')) diffs.push({ field, committed: a, fresh: b });
  }
  return diffs;
}

export function compareX1Cells(
  committed: readonly CellRow[],
  fresh: readonly CellRow[],
  keys: readonly string[],
): CellComparison[] {
  const byKey = (rows: readonly CellRow[]) => new Map(rows.map((r) => [r.key, r]));
  const c = byKey(committed);
  const f = byKey(fresh);
  return keys.map((key): CellComparison => {
    const ref = c.get(key);
    const run = f.get(key);
    const base = {
      key,
      committedUnits: ref?.units ?? 0,
      freshUnits: run?.units ?? 0,
      freshValid: run?.valid ?? 0,
    };
    if (ref === undefined || run === undefined || run.units === 0) {
      return { ...base, status: 'missing', diffs: [] };
    }
    if (run.valid < run.units) return { ...base, status: 'harness_failed', diffs: [] };
    const diffs = diffSignatures(x1CellSignature(ref), x1CellSignature(run));
    return { ...base, status: diffs.length === 0 ? 'agree' : 'disagree', diffs };
  });
}

/** Deterministic content of one ea-x1r run: everything except the repeat index. */
export function x1rRunSignature(o: RunObservation): string {
  return JSON.stringify({
    harnessError: o.harnessError,
    negotiated: o.negotiated,
    eventSteps: o.eventSteps,
    phases: o.phases,
    serverInitiated: o.serverInitiated,
  });
}

export function compareX1r(
  committed: readonly RunObservation[],
  fresh: readonly RunObservation[],
): CellComparison[] {
  const group = (runs: readonly RunObservation[]) => {
    const m = new Map<string, RunObservation[]>();
    for (const r of runs) m.set(r.cellId, [...(m.get(r.cellId) ?? []), r]);
    return m;
  };
  const c = group(committed);
  const f = group(fresh);
  return [...c.keys()].sort().map((key): CellComparison => {
    const ref = c.get(key) ?? [];
    const run = f.get(key) ?? [];
    const base = {
      key,
      committedUnits: ref.length,
      freshUnits: run.length,
      freshValid: run.filter((r) => r.harnessError === null).length,
    };
    if (run.length === 0) return { ...base, status: 'missing', diffs: [] };
    if (base.freshValid < run.length) return { ...base, status: 'harness_failed', diffs: [] };
    const sig = (runs: readonly RunObservation[]) => [...new Set(runs.map(x1rRunSignature))].sort();
    const a = sig(ref);
    const b = sig(run);
    const same = a.join('\u0000') === b.join('\u0000');
    return {
      ...base,
      status: same ? 'agree' : 'disagree',
      diffs: same ? [] : [{ field: 'observation', committed: a, fresh: b }],
    };
  });
}

export interface ComparisonSummary {
  cells: number;
  agree: number;
  disagree: number;
  harnessFailed: number;
  missing: number;
}

export function summarize(rows: readonly CellComparison[]): ComparisonSummary {
  const count = (s: CellStatus) => rows.filter((r) => r.status === s).length;
  return {
    cells: rows.length,
    agree: count('agree'),
    disagree: count('disagree'),
    harnessFailed: count('harness_failed'),
    missing: count('missing'),
  };
}

export function renderComparisonMarkdown(args: {
  commit: string;
  machine: string;
  x1r: readonly CellComparison[];
  x1: readonly CellComparison[];
}): string {
  const line = (name: string, s: ComparisonSummary) =>
    `- ${name}: ${s.cells} cells; agree ${s.agree}, disagree ${s.disagree}, harness_failed ${s.harnessFailed}, missing ${s.missing}.`;
  const table = (rows: readonly CellComparison[]) => [
    '| Cell | Status | Committed runs | Fresh runs (valid) | Differences |',
    '|---|---|---|---|---|',
    ...rows.map(
      (r) =>
        `| \`${r.key}\` | ${r.status} | ${r.committedUnits} | ${r.freshUnits} (${r.freshValid}) | ${
          r.diffs.length === 0
            ? '—'
            : r.diffs
                .map((d) =>
                  d.field === 'observation'
                    ? 'observation content'
                    : `${d.field}: {${d.committed.join(', ')}} → {${d.fresh.join(', ')}}`,
                )
                .join('; ')
        } |`,
    ),
  ];
  return [
    '# Effective Access ea-x3: fresh-machine comparison',
    '',
    `Commit \`${args.commit}\` on ${args.machine}. Each cell is compared with the committed in-repo result (ea-x1r \`observations.json\`, ea-x1 \`matrix.json\`). Agreement is not required; every cell is reported.`,
    '',
    line('ea-x1r protocol reference', summarize(args.x1r)),
    line('ea-x1 signed subset', summarize(args.x1)),
    '',
    '## ea-x1r protocol reference',
    '',
    ...table(args.x1r),
    '',
    '## ea-x1 signed subset',
    '',
    ...table(args.x1),
    '',
  ].join('\n');
}
