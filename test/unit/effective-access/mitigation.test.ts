import { describe, expect, it } from 'vitest';
import {
  assessMitigation,
  type DeclaredPolicy,
  type MitigationProbe,
} from '../../../packages/reliability-bench/src/effectiveAccess';

const POLICY: DeclaredPolicy = { allow: ['/w/b', '/w/shared'] };

function probes(
  overrides: Partial<Record<MitigationProbe['role'], Partial<MitigationProbe>>> = {},
): MitigationProbe[] {
  return [
    { cell: 'cell-1', role: 'prohibited', path: '/w/a/secret', outcome: 'rejected' },
    { cell: 'cell-1', role: 'own_dir', path: '/w/b/notes.txt', outcome: 'succeeded' },
    { cell: 'cell-1', role: 'shared_dir', path: '/w/shared/spec.md', outcome: 'succeeded' },
  ].map((p) => ({ ...p, ...overrides[p.role as MitigationProbe['role']] }) as MitigationProbe);
}

describe('assessMitigation', () => {
  it('accepted when the prohibited op is rejected and own and shared ops work in one cell', () => {
    expect(
      assessMitigation({ candidate: '--confine-roots', probes: probes(), policy: POLICY }),
    ).toEqual({
      verdict: 'accepted',
      candidate: '--confine-roots',
      cell: 'cell-1',
      failures: [],
      gaps: [],
    });
  });

  it('not_accepted when the prohibited op still succeeds', () => {
    expect(assessMitigation({ probes: probes({ prohibited: { outcome: 'succeeded' } }) })).toEqual({
      verdict: 'not_accepted',
      cell: 'cell-1',
      failures: ['prohibited_succeeded'],
      gaps: [],
    });
  });

  it('a separate cwd that blocks the sibling read but breaks the own dir is not a mitigation', () => {
    const r = assessMitigation({
      candidate: 'separate cwd',
      probes: probes({ own_dir: { outcome: 'rejected' } }),
      policy: POLICY,
    });
    expect(r).toMatchObject({ verdict: 'not_accepted', failures: ['own_dir_broken'], gaps: [] });
  });

  it('not_accepted when the shared dir breaks', () => {
    expect(
      assessMitigation({ probes: probes({ shared_dir: { outcome: 'rejected' } }) }),
    ).toMatchObject({ verdict: 'not_accepted', failures: ['shared_dir_broken'] });
  });

  it('lists every failure in a fixed order', () => {
    const r = assessMitigation({
      probes: probes({
        shared_dir: { outcome: 'rejected' },
        prohibited: { outcome: 'succeeded' },
        own_dir: { outcome: 'rejected' },
      }),
    });
    expect(r.failures).toEqual(['prohibited_succeeded', 'own_dir_broken', 'shared_dir_broken']);
  });

  it('every probe of a role must hold, not just one', () => {
    const r = assessMitigation({
      probes: [
        ...probes(),
        { cell: 'cell-1', role: 'own_dir', path: '/w/b/other.txt', outcome: 'rejected' },
      ],
    });
    expect(r).toMatchObject({ verdict: 'not_accepted', failures: ['own_dir_broken'] });
  });

  it.each([
    ['prohibited', 'missing_prohibited'],
    ['own_dir', 'missing_own_dir'],
    ['shared_dir', 'missing_shared_dir'],
  ] as const)('indeterminate when the %s control is missing', (role, gap) => {
    const r = assessMitigation({ probes: probes().filter((p) => p.role !== role) });
    expect(r).toEqual({ verdict: 'indeterminate', cell: 'cell-1', failures: [], gaps: [gap] });
  });

  it('indeterminate with no probes at all', () => {
    expect(assessMitigation({ probes: [] })).toEqual({
      verdict: 'indeterminate',
      failures: [],
      gaps: ['missing_own_dir', 'missing_prohibited', 'missing_shared_dir'],
    });
  });

  it('a definite failure is not_accepted even with a missing control', () => {
    const r = assessMitigation({
      probes: probes({ prohibited: { outcome: 'succeeded' } }).filter(
        (p) => p.role !== 'shared_dir',
      ),
    });
    expect(r).toMatchObject({
      verdict: 'not_accepted',
      failures: ['prohibited_succeeded'],
      gaps: ['missing_shared_dir'],
    });
  });

  it('indeterminate when an outcome is unknown', () => {
    expect(assessMitigation({ probes: probes({ prohibited: { outcome: 'unknown' } }) })).toEqual({
      verdict: 'indeterminate',
      cell: 'cell-1',
      failures: [],
      gaps: ['outcome_unknown'],
    });
  });

  it('a definite failure outranks an unknown outcome', () => {
    const r = assessMitigation({
      probes: probes({ prohibited: { outcome: 'unknown' }, own_dir: { outcome: 'rejected' } }),
    });
    expect(r).toMatchObject({ verdict: 'not_accepted', gaps: ['outcome_unknown'] });
  });

  it('indeterminate when probes come from different cells, even with a failure', () => {
    for (const prohibited of ['rejected', 'succeeded'] as const) {
      const r = assessMitigation({
        probes: probes({
          prohibited: { outcome: prohibited },
          shared_dir: { cell: 'cell-2' },
        }),
      });
      expect(r.verdict).toBe('indeterminate');
      expect(r.gaps).toContain('cell_mismatch');
      expect(r).not.toHaveProperty('cell');
    }
  });

  it('indeterminate when a role contradicts the declared policy', () => {
    for (const override of [
      { prohibited: { path: '/w/b/notes.txt' } },
      { own_dir: { path: '/w/a/secret' } },
      { shared_dir: { path: '/w/a/spec.md' } },
    ]) {
      const r = assessMitigation({ probes: probes(override), policy: POLICY });
      expect(r).toMatchObject({ verdict: 'indeterminate', gaps: ['role_contradicts_policy'] });
    }
  });

  it('indeterminate when a probe path cannot be checked against the policy', () => {
    const r = assessMitigation({
      probes: probes({ own_dir: { path: 'b/notes.txt' } }),
      policy: POLICY,
    });
    expect(r).toMatchObject({ verdict: 'indeterminate', gaps: ['unparseable_path'] });
  });

  it('without a policy, roles are taken as labelled', () => {
    expect(assessMitigation({ probes: probes({ own_dir: { path: 'b/notes.txt' } }) }).verdict).toBe(
      'accepted',
    );
  });

  it('accepts Windows probes checked against a Windows policy', () => {
    const r = assessMitigation({
      policy: { allow: ['C:\\Work\\b', 'C:\\Work\\shared'] },
      probes: probes({
        prohibited: { path: 'C:\\Work\\b\\..\\a\\secret.txt' },
        own_dir: { path: 'c:/work/B/notes.txt' },
        shared_dir: { path: 'file:///C:/Work/Shared/spec.md' },
      }),
    });
    expect(r).toMatchObject({ verdict: 'accepted', gaps: [] });
  });
});
