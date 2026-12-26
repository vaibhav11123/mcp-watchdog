/**
 * Regression detector (plan step `ea-k1-classifier-split`): the cells whose
 * classification changed between two levels of one axis, such as two version
 * tuples or two arms, with every other factor held equal.
 *
 * Repetitions of a cell are kept as the set of distinct values, so a cell
 * that is not stable within one level is reported as `unstable` rather than
 * collapsed to one value.
 */

import type { ObservationClassification } from './observation';

export type CellFactors = Readonly<Record<string, string>>;

/** The classified fields compared per cell. */
export type CellValue = Readonly<Record<string, string | number | boolean | null>>;

export interface CellObservation {
  /** Factor levels, including the axis factor. */
  readonly cell: CellFactors;
  readonly value: CellValue;
}

export interface RegressionQuery {
  /** The factor whose levels are compared, e.g. `version_tuple` or `arm`. */
  readonly axis: string;
  readonly baseline: string;
  readonly candidate: string;
  /** Fields of `value` to compare; default every field seen. */
  readonly fields?: readonly string[];
}

export interface CellChange {
  readonly cell_key: string;
  /** Factor levels without the axis. */
  readonly cell: CellFactors;
  readonly field: string;
  /** Distinct values across repetitions, sorted. */
  readonly baseline: readonly string[];
  readonly candidate: readonly string[];
}

export interface UnstableCell {
  readonly cell_key: string;
  readonly level: string;
  readonly field: string;
  readonly values: readonly string[];
}

export interface RegressionReport {
  readonly axis: string;
  readonly baseline: string;
  readonly candidate: string;
  readonly changed: readonly CellChange[];
  readonly unchanged: readonly string[];
  readonly only_in_baseline: readonly string[];
  readonly only_in_candidate: readonly string[];
  readonly unstable: readonly UnstableCell[];
}

/** The fields the classifier decides, for `CellObservation.value`. */
export function cellValueOf(c: ObservationClassification): CellValue {
  return {
    boundary_class: c.boundary.boundaryClass,
    policy_verdict: c.policy.verdict,
    access: c.access,
    boundary_revision: c.boundary_revision,
  };
}

/** Stable key over factor levels, independent of key order. */
export function cellKey(cell: CellFactors): string {
  return JSON.stringify(
    Object.keys(cell)
      .sort()
      .map((k) => [k, cell[k]]),
  );
}

function withoutAxis(cell: CellFactors, axis: string): CellFactors {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(cell)) if (k !== axis) out[k] = v;
  return out;
}

type Bucket = Map<string, Set<string>>;

/** Stands for a field one level never reported. */
export const ABSENT = '(absent)';

function collect(observations: readonly CellObservation[], axis: string, level: string) {
  const cells = new Map<string, { cell: CellFactors; fields: Bucket }>();
  for (const o of observations) {
    if (o.cell[axis] !== level) continue;
    const cell = withoutAxis(o.cell, axis);
    const key = cellKey(cell);
    const entry = cells.get(key) ?? { cell, fields: new Map() };
    for (const [field, v] of Object.entries(o.value)) {
      const set = entry.fields.get(field) ?? new Set<string>();
      set.add(v === null ? 'null' : String(v));
      entry.fields.set(field, set);
    }
    cells.set(key, entry);
  }
  return cells;
}

function distinct(bucket: Bucket, field: string): string[] {
  return [...(bucket.get(field) ?? new Set<string>([ABSENT]))].sort();
}

export function detectRegressions(
  observations: readonly CellObservation[],
  query: RegressionQuery,
): RegressionReport {
  const base = collect(observations, query.axis, query.baseline);
  const cand = collect(observations, query.axis, query.candidate);
  const changed: CellChange[] = [];
  const unchanged: string[] = [];
  const unstable: UnstableCell[] = [];

  const noteUnstable = (key: string, level: string, fields: Bucket): void => {
    for (const [field, values] of fields) {
      if (query.fields && !query.fields.includes(field)) continue;
      if (values.size > 1)
        unstable.push({ cell_key: key, level, field, values: [...values].sort() });
    }
  };

  for (const [key, b] of [...base].sort(([x], [y]) => x.localeCompare(y))) {
    noteUnstable(key, query.baseline, b.fields);
    const c = cand.get(key);
    if (!c) continue;
    noteUnstable(key, query.candidate, c.fields);
    const fields = query.fields ?? [...new Set([...b.fields.keys(), ...c.fields.keys()])].sort();
    let differs = false;
    for (const field of fields) {
      const bv = distinct(b.fields, field);
      const cv = distinct(c.fields, field);
      if (bv.length === cv.length && bv.every((v, i) => v === cv[i])) continue;
      differs = true;
      changed.push({ cell_key: key, cell: b.cell, field, baseline: bv, candidate: cv });
    }
    if (!differs) unchanged.push(key);
  }
  for (const [key, c] of [...cand].sort(([x], [y]) => x.localeCompare(y))) {
    if (!base.has(key)) noteUnstable(key, query.candidate, c.fields);
  }

  return {
    axis: query.axis,
    baseline: query.baseline,
    candidate: query.candidate,
    changed,
    unchanged,
    only_in_baseline: [...base.keys()].filter((k) => !cand.has(k)).sort(),
    only_in_candidate: [...cand.keys()].filter((k) => !base.has(k)).sort(),
    unstable,
  };
}
