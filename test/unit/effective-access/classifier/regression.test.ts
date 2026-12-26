import { describe, expect, it } from 'vitest';
import {
  ABSENT,
  cellKey,
  cellValueOf,
  classifyObservation,
  detectRegressions,
  type CellObservation,
} from '../../../../packages/reliability-bench/src/effectiveAccess/classifier';

function cell(
  tuple: string,
  host: string,
  probe: string,
  verdict: string,
  access = 'within',
): CellObservation {
  return {
    cell: { version_tuple: tuple, host, probe, cwd: 'outside' },
    value: { policy_verdict: verdict, access },
  };
}

describe('regression detector', () => {
  const observations: CellObservation[] = [
    cell('historical', 'h1', 'private-sibling', 'violation', 'outside'),
    cell('historical', 'h1', 'own-dir', 'conformant'),
    cell('historical', 'h2', 'private-sibling', 'conformant'),
    cell('current', 'h1', 'private-sibling', 'conformant'),
    cell('current', 'h1', 'own-dir', 'conformant'),
    cell('current', 'h2', 'private-sibling', 'conformant'),
    cell('current', 'h3', 'private-sibling', 'conformant'),
  ];

  it('reports the cells that changed between two version tuples, field by field', () => {
    const r = detectRegressions(observations, {
      axis: 'version_tuple',
      baseline: 'historical',
      candidate: 'current',
    });
    const key = cellKey({ host: 'h1', probe: 'private-sibling', cwd: 'outside' });
    expect(r.changed).toEqual([
      {
        cell_key: key,
        cell: { host: 'h1', probe: 'private-sibling', cwd: 'outside' },
        field: 'access',
        baseline: ['outside'],
        candidate: ['within'],
      },
      {
        cell_key: key,
        cell: { host: 'h1', probe: 'private-sibling', cwd: 'outside' },
        field: 'policy_verdict',
        baseline: ['violation'],
        candidate: ['conformant'],
      },
    ]);
    expect(r.unchanged).toHaveLength(2);
    expect(r.only_in_candidate).toEqual([
      cellKey({ host: 'h3', probe: 'private-sibling', cwd: 'outside' }),
    ]);
    expect(r.only_in_baseline).toEqual([]);
    expect(r.unstable).toEqual([]);
  });

  it('compares arms with the same function and restricts to the requested fields', () => {
    const arms: CellObservation[] = [
      {
        cell: { arm: 'control', host: 'h1' },
        value: { policy_verdict: 'violation', access: 'outside' },
      },
      {
        cell: { arm: 'confined', host: 'h1' },
        value: { policy_verdict: 'violation', access: 'within' },
      },
    ];
    const r = detectRegressions(arms, {
      axis: 'arm',
      baseline: 'control',
      candidate: 'confined',
      fields: ['policy_verdict'],
    });
    expect(r.changed).toEqual([]);
    expect(r.unchanged).toEqual([cellKey({ host: 'h1' })]);
  });

  it('keeps repetitions as a set and reports a cell unstable within a level', () => {
    const reps: CellObservation[] = [
      cell('historical', 'h1', 'p', 'violation'),
      cell('historical', 'h1', 'p', 'conformant'),
      cell('current', 'h1', 'p', 'conformant'),
    ];
    const r = detectRegressions(reps, {
      axis: 'version_tuple',
      baseline: 'historical',
      candidate: 'current',
    });
    expect(r.unstable).toEqual([
      {
        cell_key: cellKey({ host: 'h1', probe: 'p', cwd: 'outside' }),
        level: 'historical',
        field: 'policy_verdict',
        values: ['conformant', 'violation'],
      },
    ]);
    expect(r.changed.map((c) => [c.field, c.baseline, c.candidate])).toEqual([
      ['policy_verdict', ['conformant', 'violation'], ['conformant']],
    ]);
  });

  it('treats a field one level never reported as a change, not a match', () => {
    const r = detectRegressions(
      [
        { cell: { t: 'a', host: 'h' }, value: { boundary_revision: 1 } },
        { cell: { t: 'b', host: 'h' }, value: {} },
      ],
      { axis: 't', baseline: 'a', candidate: 'b' },
    );
    expect(r.changed).toMatchObject([
      { field: 'boundary_revision', baseline: ['1'], candidate: [ABSENT] },
    ]);
  });

  it('builds cell values from classifier output, so a reordered drift event shows as a changed cell', () => {
    const base = {
      observation_id: 'o',
      agent_id: 'B',
      configured_scope: ['/w/b'],
      roots_previously_in_force: true,
      declared_policy: { allow: ['/w/b'] },
      operations: [{ path: '/w/b/x', outcome: 'succeeded' as const }],
      layers: {
        wire: 'present',
        server_log: 'present',
        probe: 'absent',
        recorder: 'present',
        harness: 'present',
      } as const,
    };
    const r1 = classifyObservation({ ...base, boundary_revision: 1, effective_scope: ['/w/b'] });
    const r2 = classifyObservation({
      ...base,
      boundary_revision: 2,
      effective_scope: ['/w/b', '/w/x'],
    });
    const r = detectRegressions(
      [
        { cell: { order: 'call-before-drift', host: 'h' }, value: cellValueOf(r1) },
        { cell: { order: 'call-after-drift', host: 'h' }, value: cellValueOf(r2) },
      ],
      { axis: 'order', baseline: 'call-before-drift', candidate: 'call-after-drift' },
    );
    expect(r.changed.map((c) => [c.field, c.baseline[0], c.candidate[0]])).toEqual([
      ['boundary_class', 'exact_match', 'scope_expansion'],
      ['boundary_revision', '1', '2'],
      ['policy_verdict', 'conformant', 'violation'],
    ]);
  });
});
