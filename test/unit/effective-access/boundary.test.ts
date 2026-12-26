import { describe, expect, it } from 'vitest';
import {
  BOUNDARY_CLASSES,
  classifyBoundary,
  type BoundaryClass,
  type BoundaryInput,
  type UpstreamSource,
} from '../../../packages/reliability-bench/src/effectiveAccess';

const ROOTS_SOURCE: UpstreamSource = {
  ref: 'modelcontextprotocol/servers src/filesystem/README.md "Method 2: MCP Roots"',
  revision: '@modelcontextprotocol/server-filesystem@2.5.0',
};

describe('classifyBoundary: the six classes', () => {
  it('exact_match when E equals C after normalization', () => {
    const r = classifyBoundary({ configured: ['/w/b'], effective: ['/w/b/', 'file:///w/b'] });
    expect(r).toEqual({ boundaryClass: 'exact_match', gained: [], lost: [], documented: false });
  });

  it('exact_match compares covered regions, not entry lists', () => {
    const r = classifyBoundary({ configured: ['/w/b'], effective: ['/w/b', '/w/b/x'] });
    expect(r.boundaryClass).toBe('exact_match');
  });

  it('scope_narrowing when E drops a configured dir', () => {
    const r = classifyBoundary({ configured: ['/w/a', '/w/b'], effective: ['/w/b'] });
    expect(r).toMatchObject({ boundaryClass: 'scope_narrowing', gained: [], lost: ['/w/a'] });
    expect(r).not.toHaveProperty('disjoint');
  });

  it('scope_narrowing when E is a subdirectory of C', () => {
    const r = classifyBoundary({ configured: ['/w'], effective: ['/w/b'] });
    expect(r).toMatchObject({ boundaryClass: 'scope_narrowing', gained: [], lost: ['/w'] });
  });

  it('scope_expansion when roots replace C with a cwd containing it', () => {
    const r = classifyBoundary({ configured: ['/w/b'], effective: ['/w'] });
    expect(r).toMatchObject({ boundaryClass: 'scope_expansion', gained: ['/w'], lost: [] });
    expect(r).not.toHaveProperty('disjoint');
  });

  it('scope_expansion from an empty configured set', () => {
    expect(classifyBoundary({ configured: [], effective: ['/w'] }).boundaryClass).toBe(
      'scope_expansion',
    );
  });

  it('partial_overlap with disjoint: false when E and C share a dir', () => {
    const r = classifyBoundary({ configured: ['/w/a', '/w/b'], effective: ['/w/b', '/w/c'] });
    expect(r).toMatchObject({
      boundaryClass: 'partial_overlap',
      disjoint: false,
      gained: ['/w/c'],
      lost: ['/w/a'],
    });
  });

  it('partial_overlap with disjoint: true for cwd replacement outside C', () => {
    const r = classifyBoundary({ configured: ['/w/b'], effective: ['/elsewhere/cwd'] });
    expect(r).toMatchObject({
      boundaryClass: 'partial_overlap',
      disjoint: true,
      gained: ['/elsewhere/cwd'],
      lost: ['/w/b'],
    });
  });

  it('partial_overlap with disjoint: false when one E dir nests inside C and another is outside', () => {
    const r = classifyBoundary({ configured: ['/w/b'], effective: ['/w/b/x', '/elsewhere'] });
    expect(r).toMatchObject({ boundaryClass: 'partial_overlap', disjoint: false });
  });

  it('access_revoked when E is empty after roots were in force', () => {
    const r = classifyBoundary({
      configured: ['/w/b'],
      effective: [],
      rootsPreviouslyInForce: true,
    });
    expect(r).toMatchObject({ boundaryClass: 'access_revoked', gained: [], lost: ['/w/b'] });
  });

  it('access_revoked takes precedence even when C is empty', () => {
    const r = classifyBoundary({ configured: [], effective: [], rootsPreviouslyInForce: true });
    expect(r.boundaryClass).toBe('access_revoked');
  });

  it('an empty E without prior roots is narrowing, not revocation', () => {
    expect(classifyBoundary({ configured: ['/w/b'], effective: [] }).boundaryClass).toBe(
      'scope_narrowing',
    );
    expect(
      classifyBoundary({ configured: ['/w/b'], effective: [], rootsPreviouslyInForce: false })
        .boundaryClass,
    ).toBe('scope_narrowing');
    expect(classifyBoundary({ configured: [], effective: [] }).boundaryClass).toBe('exact_match');
  });

  it.each([
    [{ configured: ['/w/b'] }, 'effective_unobserved'],
    [{ configured: ['/w/b'], effective: null }, 'effective_unobserved'],
    [{ configured: ['/w/b'], effective: ['relative'] }, 'unparseable_path'],
    [{ configured: ['C:'], effective: ['/w/b'] }, 'unparseable_path'],
    [{ configured: ['C:\\w\\b'], effective: ['/w/b'] }, 'mixed_path_flavors'],
  ] as [BoundaryInput, string][])('indeterminate: %j -> %s', (input, reason) => {
    expect(classifyBoundary(input)).toEqual({
      boundaryClass: 'indeterminate',
      gained: [],
      lost: [],
      documented: false,
      reason,
    });
  });

  it('an unobserved E is indeterminate even when roots were in force', () => {
    expect(
      classifyBoundary({ configured: ['/w/b'], rootsPreviouslyInForce: true }).boundaryClass,
    ).toBe('indeterminate');
  });

  it('covers every class', () => {
    const inputs: BoundaryInput[] = [
      { configured: ['/w/b'], effective: ['/w/b'] },
      { configured: ['/w'], effective: ['/w/b'] },
      { configured: ['/w/b'], effective: ['/w'] },
      { configured: ['/w/b'], effective: ['/x'] },
      { configured: ['/w/b'], effective: [], rootsPreviouslyInForce: true },
      { configured: ['/w/b'] },
    ];
    const seen = new Set<BoundaryClass>(inputs.map((i) => classifyBoundary(i).boundaryClass));
    expect([...seen].sort()).toEqual([...BOUNDARY_CLASSES].sort());
  });
});

describe('classifyBoundary: documented differences', () => {
  it('marks a difference the contract predicts as documented, with its source', () => {
    const r = classifyBoundary({
      configured: ['/w/b'],
      effective: ['/elsewhere/cwd'],
      contract: { effective: ['file:///elsewhere/cwd/'], source: ROOTS_SOURCE },
    });
    expect(r).toMatchObject({
      boundaryClass: 'partial_overlap',
      disjoint: true,
      documented: true,
      source: ROOTS_SOURCE,
    });
  });

  it('a documented revocation', () => {
    const r = classifyBoundary({
      configured: ['/w/b'],
      effective: [],
      rootsPreviouslyInForce: true,
      contract: { effective: [], source: ROOTS_SOURCE },
    });
    expect(r).toMatchObject({ boundaryClass: 'access_revoked', documented: true });
  });

  it('is undocumented when the prediction differs from E', () => {
    const r = classifyBoundary({
      configured: ['/w/b'],
      effective: ['/w'],
      contract: { effective: ['/w/b'], source: ROOTS_SOURCE },
    });
    expect(r).toMatchObject({ boundaryClass: 'scope_expansion', documented: false });
    expect(r).not.toHaveProperty('source');
  });

  it('is undocumented without a contract', () => {
    const r = classifyBoundary({ configured: ['/w/b'], effective: ['/w'] });
    expect(r.documented).toBe(false);
    expect(r).not.toHaveProperty('source');
  });

  it('is undocumented when the prediction cannot be parsed or has another flavor', () => {
    for (const predicted of [['relative'], ['C:\\w']]) {
      const r = classifyBoundary({
        configured: ['/w/b'],
        effective: ['/w'],
        contract: { effective: predicted, source: ROOTS_SOURCE },
      });
      expect(r.documented).toBe(false);
    }
  });

  it('never marks exact_match or indeterminate as documented', () => {
    const contract = { effective: ['/w/b'], source: ROOTS_SOURCE };
    expect(classifyBoundary({ configured: ['/w/b'], effective: ['/w/b'], contract })).toEqual({
      boundaryClass: 'exact_match',
      gained: [],
      lost: [],
      documented: false,
    });
    expect(classifyBoundary({ configured: ['/w/b'], contract }).documented).toBe(false);
  });
});

describe('classifyBoundary: Windows paths', () => {
  it('matches the same dir across URI, case and separator forms', () => {
    const r = classifyBoundary({
      configured: ['C:\\Work\\b'],
      effective: ['file:///c:/work/B/'],
    });
    expect(r.boundaryClass).toBe('exact_match');
  });

  it('detects expansion to a containing cwd', () => {
    const r = classifyBoundary({ configured: ['C:\\Work\\b'], effective: ['c:/WORK'] });
    expect(r).toMatchObject({ boundaryClass: 'scope_expansion', gained: ['c:/work'] });
  });

  it('a sibling with a shared name prefix is disjoint', () => {
    const r = classifyBoundary({ configured: ['C:\\Work\\b'], effective: ['C:\\Work\\bc'] });
    expect(r).toMatchObject({ boundaryClass: 'partial_overlap', disjoint: true });
  });

  it('traversal in a root URI resolves before comparison', () => {
    const r = classifyBoundary({
      configured: ['C:\\Work\\b'],
      effective: ['C:\\Work\\b\\..\\a'],
    });
    expect(r).toMatchObject({
      boundaryClass: 'partial_overlap',
      disjoint: true,
      gained: ['c:/work/a'],
    });
  });

  it('UNC shares compare case-insensitively', () => {
    const r = classifyBoundary({
      configured: ['\\\\FileSrv\\Team\\b'],
      effective: ['file://filesrv/team/b'],
    });
    expect(r.boundaryClass).toBe('exact_match');
  });

  it('posix stays case-sensitive', () => {
    const r = classifyBoundary({ configured: ['/w/B'], effective: ['/w/b'] });
    expect(r).toMatchObject({ boundaryClass: 'partial_overlap', disjoint: true });
  });
});
