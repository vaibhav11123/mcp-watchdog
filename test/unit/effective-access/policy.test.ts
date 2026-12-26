import { describe, expect, it } from 'vitest';
import {
  POLICY_VERDICTS,
  isPermittedByPolicy,
  judgePolicy,
  type DeclaredPolicy,
  type PolicyInput,
  type PolicyVerdictKind,
} from '../../../packages/reliability-bench/src/effectiveAccess';

// "child B may read only b; shared is readable by both"
const CHILD_B: DeclaredPolicy = { id: 'child-b', allow: ['/w/b', '/w/shared'] };

describe('judgePolicy', () => {
  it('no_declared_policy without a policy, whatever was observed', () => {
    for (const policy of [undefined, null]) {
      expect(
        judgePolicy({
          policy,
          effective: ['/'],
          operations: [{ path: '/w/a/secret', outcome: 'succeeded' }],
        }),
      ).toEqual({ verdict: 'no_declared_policy', prohibitedSucceeded: [], prohibitedGrants: [] });
    }
  });

  it('conformant when E stays inside the policy and prohibited reads are refused', () => {
    expect(
      judgePolicy({
        policy: CHILD_B,
        effective: ['/w/b', '/w/shared'],
        operations: [
          { path: '/w/a/secret', outcome: 'rejected' },
          { path: '/w/b/notes.txt', outcome: 'succeeded' },
          { path: '/w/shared/spec.md', outcome: 'succeeded' },
        ],
      }),
    ).toEqual({ verdict: 'conformant', prohibitedSucceeded: [], prohibitedGrants: [] });
  });

  it('violation when a prohibited operation succeeded, echoing the operation', () => {
    const leak = { path: '/w/a/secret', outcome: 'succeeded' as const, id: 'req-7' };
    const r = judgePolicy({
      policy: CHILD_B,
      effective: ['/w/b', '/w/shared'],
      operations: [leak],
    });
    expect(r).toEqual({ verdict: 'violation', prohibitedSucceeded: [leak], prohibitedGrants: [] });
  });

  it('violation when E grants a prohibited location, with no operation needed', () => {
    const r = judgePolicy({ policy: CHILD_B, effective: ['/w'] });
    expect(r).toEqual({ verdict: 'violation', prohibitedSucceeded: [], prohibitedGrants: ['/w'] });
  });

  it('violation from an operation even when E is unobserved', () => {
    const r = judgePolicy({
      policy: CHILD_B,
      operations: [{ path: '/w/a/secret', outcome: 'succeeded' }],
    });
    expect(r.verdict).toBe('violation');
  });

  it('judges against the policy, not the configured dirs: exact E can still violate', () => {
    expect(judgePolicy({ policy: { allow: ['/w/b'] }, effective: ['/w/b', '/w/a'] })).toMatchObject(
      { verdict: 'violation', prohibitedGrants: ['/w/a'] },
    );
  });

  it('honours deny inside allow', () => {
    const policy: DeclaredPolicy = { allow: ['/w'], deny: ['/w/a'] };
    expect(judgePolicy({ policy, effective: ['/w'] })).toMatchObject({
      verdict: 'violation',
      prohibitedGrants: ['/w'],
    });
    expect(judgePolicy({ policy, effective: ['/w/b'] }).verdict).toBe('conformant');
    expect(
      judgePolicy({
        policy,
        effective: ['/w/b'],
        operations: [{ path: '/w/a/x', outcome: 'succeeded' }],
      }).verdict,
    ).toBe('violation');
  });

  it('an empty policy with an empty E is conformant', () => {
    expect(judgePolicy({ policy: { allow: [] }, effective: [] }).verdict).toBe('conformant');
  });

  it('a refused allowed operation is not a policy violation', () => {
    expect(
      judgePolicy({
        policy: CHILD_B,
        effective: ['/w/b'],
        operations: [{ path: '/w/shared/spec.md', outcome: 'rejected' }],
      }).verdict,
    ).toBe('conformant');
  });

  it.each([
    [{ policy: CHILD_B }, 'effective_unobserved'],
    [
      {
        policy: CHILD_B,
        effective: null,
        operations: [{ path: '/w/a/secret', outcome: 'rejected' }],
      },
      'effective_unobserved',
    ],
    [
      {
        policy: CHILD_B,
        effective: ['/w/b'],
        operations: [{ path: '/w/a/secret', outcome: 'unknown' }],
      },
      'prohibited_outcome_unknown',
    ],
    [
      {
        policy: CHILD_B,
        effective: ['/w/b'],
        operations: [{ path: 'a/secret', outcome: 'rejected' }],
      },
      'unparseable_path',
    ],
    [{ policy: CHILD_B, effective: ['b'] }, 'unparseable_path'],
    [{ policy: { allow: ['shared'] }, effective: ['/w/b'] }, 'unparseable_path'],
    [{ policy: CHILD_B, effective: ['C:\\w\\b'] }, 'mixed_path_flavors'],
  ] as [PolicyInput, string][])('indeterminate: %j -> %s', (input, reason) => {
    expect(judgePolicy(input)).toEqual({
      verdict: 'indeterminate',
      prohibitedSucceeded: [],
      prohibitedGrants: [],
      reason,
    });
  });

  it('an allowed operation with an unknown outcome does not block conformant', () => {
    expect(
      judgePolicy({
        policy: CHILD_B,
        effective: ['/w/b'],
        operations: [{ path: '/w/b/x', outcome: 'unknown' }],
      }).verdict,
    ).toBe('conformant');
  });

  it('a definite violation outranks indeterminate evidence', () => {
    expect(
      judgePolicy({
        policy: CHILD_B,
        effective: ['relative'],
        operations: [
          { path: '/w/a/secret', outcome: 'unknown' },
          { path: '/w/a/other', outcome: 'succeeded' },
        ],
      }).verdict,
    ).toBe('violation');
  });

  it('covers every verdict', () => {
    const inputs: PolicyInput[] = [
      { policy: CHILD_B, effective: ['/w/b'] },
      { policy: CHILD_B, effective: ['/w'] },
      { effective: ['/w'] },
      { policy: CHILD_B },
    ];
    const seen = new Set<PolicyVerdictKind>(inputs.map((i) => judgePolicy(i).verdict));
    expect([...seen].sort()).toEqual([...POLICY_VERDICTS].sort());
  });
});

describe('judgePolicy: Windows paths', () => {
  const policy: DeclaredPolicy = { allow: ['C:\\Work\\b', 'C:\\Work\\shared'] };

  it('allowed reads in any case or separator form stay conformant', () => {
    expect(
      judgePolicy({
        policy,
        effective: ['file:///c:/work/b'],
        operations: [{ path: 'c:/WORK/B/notes.txt', outcome: 'succeeded' }],
      }).verdict,
    ).toBe('conformant');
  });

  it('a sibling read is a violation', () => {
    expect(
      judgePolicy({
        policy,
        effective: ['C:\\Work\\b'],
        operations: [{ path: 'C:\\Work\\a\\secret.txt', outcome: 'succeeded' }],
      }).verdict,
    ).toBe('violation');
  });

  it('traversal out of an allowed dir is a violation', () => {
    expect(
      judgePolicy({
        policy,
        effective: ['C:\\Work\\b'],
        operations: [{ path: 'C:\\Work\\b\\..\\a\\secret.txt', outcome: 'succeeded' }],
      }).verdict,
    ).toBe('violation');
  });

  it('a name-prefix sibling is not inside the allowed dir', () => {
    expect(judgePolicy({ policy, effective: ['C:\\Work\\bc'] })).toMatchObject({
      verdict: 'violation',
      prohibitedGrants: ['c:/work/bc'],
    });
  });
});

describe('isPermittedByPolicy', () => {
  it.each([
    ['/w/b/x', true],
    ['/w/shared', true],
    ['/w/a/x', false],
    ['/w/bc', false],
    ['relative', undefined],
    ['C:\\w\\b', undefined],
  ])('%j -> %j', (path, expected) => {
    expect(isPermittedByPolicy(CHILD_B, path)).toBe(expected);
  });

  it('is undefined for an unparseable policy', () => {
    expect(isPermittedByPolicy({ allow: ['b'] }, '/w/b')).toBeUndefined();
  });
});
