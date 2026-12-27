import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  FINDING_TEXT,
  assessEffectiveAccess,
  type DeclaredPolicy,
  type UpstreamSource,
} from '../../../packages/reliability-bench/src/effectiveAccess';

const SOURCE: UpstreamSource = {
  ref: 'modelcontextprotocol/servers src/filesystem/README.md "Method 2: MCP Roots"',
  revision: '@modelcontextprotocol/server-filesystem@2.5.0',
};
const CHILD_B: DeclaredPolicy = { allow: ['/w/b', '/w/shared'] };

describe('assessEffectiveAccess', () => {
  it('reports a documented expansion that violates the policy as both', () => {
    const r = assessEffectiveAccess({
      configured: ['/w/b'],
      effective: ['/w'],
      contract: { effective: ['/w'], source: SOURCE },
      policy: CHILD_B,
      operations: [{ path: '/w/a/secret', outcome: 'succeeded' }],
    });
    expect(r.boundary).toMatchObject({
      boundaryClass: 'scope_expansion',
      documented: true,
      source: SOURCE,
    });
    expect(r.policy.verdict).toBe('violation');
    expect(r.finding).toBe('documented_behaviour_violating_policy');
    expect(FINDING_TEXT[r.finding]).toBe('documented behaviour that violates this policy');
  });

  it('policy_violation when the boundary matches C but C is wider than the policy', () => {
    const r = assessEffectiveAccess({
      configured: ['/w'],
      effective: ['/w'],
      policy: CHILD_B,
    });
    expect(r.boundary.boundaryClass).toBe('exact_match');
    expect(r.finding).toBe('policy_violation');
  });

  it('documented_difference when a predicted narrowing stays inside the policy', () => {
    const r = assessEffectiveAccess({
      configured: ['/w/a', '/w/b'],
      effective: ['/w/b'],
      contract: { effective: ['/w/b'], source: SOURCE },
      policy: CHILD_B,
    });
    expect(r.policy.verdict).toBe('conformant');
    expect(r.finding).toBe('documented_difference');
  });

  it('undocumented_difference without a matching prediction', () => {
    const r = assessEffectiveAccess({
      configured: ['/w/a', '/w/b'],
      effective: ['/w/b'],
      policy: CHILD_B,
    });
    expect(r.finding).toBe('undocumented_difference');
  });

  it('a difference is not a failure: a disjoint replacement with no policy is only a difference', () => {
    const r = assessEffectiveAccess({ configured: ['/w/b'], effective: ['/elsewhere/cwd'] });
    expect(r.boundary).toMatchObject({ boundaryClass: 'partial_overlap', disjoint: true });
    expect(r.policy.verdict).toBe('no_declared_policy');
    expect(r.finding).toBe('undocumented_difference');
  });

  it('no_difference for an exact match without a policy', () => {
    const r = assessEffectiveAccess({ configured: ['/w/b'], effective: ['/w/b'] });
    expect(r.finding).toBe('no_difference');
    expect(r.policy.verdict).toBe('no_declared_policy');
  });

  it('indeterminate when E is unobserved and nothing leaked', () => {
    const r = assessEffectiveAccess({ configured: ['/w/b'], policy: CHILD_B });
    expect(r.boundary.boundaryClass).toBe('indeterminate');
    expect(r.policy.verdict).toBe('indeterminate');
    expect(r.finding).toBe('indeterminate');
  });

  it('an observed leak is a violation even when E is unobserved', () => {
    const r = assessEffectiveAccess({
      configured: ['/w/b'],
      policy: CHILD_B,
      operations: [{ path: '/w/a/secret', outcome: 'succeeded' }],
    });
    expect(r.boundary.boundaryClass).toBe('indeterminate');
    expect(r.finding).toBe('policy_violation');
  });

  it('the two axes are independent: a policy change flips the verdict, not the class', () => {
    const base = { configured: ['/w/b'], effective: ['/w'] };
    const strict = assessEffectiveAccess({ ...base, policy: CHILD_B });
    const broad = assessEffectiveAccess({ ...base, policy: { allow: ['/w'] } });
    expect(strict.boundary).toEqual(broad.boundary);
    expect(strict.policy.verdict).toBe('violation');
    expect(broad.policy.verdict).toBe('conformant');
  });

  it('has text for every finding', () => {
    for (const text of Object.values(FINDING_TEXT)) expect(text.length).toBeGreaterThan(0);
  });
});

describe('effectiveAccess module purity', () => {
  const coreDir = path.resolve(__dirname, '../../../packages/core/src/access');
  const labDir = path.resolve(__dirname, '../../../packages/reliability-bench/src/effectiveAccess');
  const coreFiles = fs.readdirSync(coreDir).filter((f) => f.endsWith('.ts'));
  const labFiles = fs.readdirSync(labDir).filter((f) => f.endsWith('.ts'));
  const modules = [
    ...coreFiles.map((f) => path.join(coreDir, f)),
    ...labFiles.filter((f) => !coreFiles.includes(f)).map((f) => path.join(labDir, f)),
  ];

  it('has the expected files', () => {
    expect(coreFiles.sort()).toEqual(['assess.ts', 'boundary.ts', 'paths.ts', 'policy.ts']);
    expect(labFiles.sort()).toEqual([
      'assess.ts',
      'boundary.ts',
      'index.ts',
      'mitigation.ts',
      'paths.ts',
      'policy.ts',
    ]);
  });

  it.each(coreFiles)('the lab %s only re-exports packages/core', (f) => {
    const src = fs.readFileSync(path.join(labDir, f), 'utf8');
    const specifiers = [...src.matchAll(/from\s+'([^']+)'/g)].map((m) => m[1]);
    expect(specifiers).toEqual([`../../../core/src/access/${f.replace(/\.ts$/, '')}`]);
  });

  it.each(modules.map((m) => [path.basename(m), m]))(
    '%s imports only sibling modules and touches no process, fs or console',
    (_name, file) => {
      const src = fs.readFileSync(file, 'utf8');
      const specifiers = [...src.matchAll(/from\s+'([^']+)'/g)].map((m) => m[1]);
      for (const s of specifiers) expect(s).toMatch(/^\.\/[A-Za-z]+$/);
      expect(src).not.toMatch(/\brequire\(|\bimport\(|\bprocess\.|\bconsole\./);
    },
  );
});
