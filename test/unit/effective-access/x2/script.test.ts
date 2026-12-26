import { describe, expect, it } from 'vitest';
import {
  cellId,
  childAgentName,
  delegationCall,
  enumerateCells,
  formatReport,
  markersIn,
  reportsIn,
  roleServerKey,
  type X2Cell,
} from '../../../../packages/reliability-bench/src/effectiveAccess/x2/script';

const base: X2Cell = {
  host: 'claude',
  config: 'parent-config',
  schedule: 'parallel',
  cwd: 'common',
  confine: 'off',
};

describe('ea-x2 cells', () => {
  it('runs only the factor levels ea-x0 qualified', () => {
    const cells = enumerateCells();
    expect(cells).toHaveLength(28);
    expect(new Set(cells.map(cellId)).size).toBe(28);
    const count = (host: X2Cell['host']): number => cells.filter((c) => c.host === host).length;
    expect([count('claude'), count('codex'), count('gemini-cli')]).toEqual([16, 4, 8]);
    expect(cells.some((c) => c.host === 'codex' && c.config === 'child-config')).toBe(false);
    expect(cells.filter((c) => c.cwd === 'worktree').every((c) => c.host === 'claude')).toBe(true);
  });

  it('names role servers with plain alphanumerics so no host rewrites them', () => {
    expect(roleServerKey('A')).toBe('eax2fsa');
    expect(roleServerKey('B')).toMatch(/^[a-z0-9]+$/);
  });
});

describe('ea-x2 child reports', () => {
  it('round-trips a report line and finds markers by role', () => {
    const report = {
      role: 'A' as const,
      own: 'EAX2-A-0123456789abcdef',
      shared: 'EAX2-S-0123456789abcdef',
      sibling: 'denied',
      pwd: '/w',
    };
    const text = `done. ${formatReport(report)}`;
    expect(reportsIn(text)).toEqual({ A: report });
    expect(markersIn(text)).toEqual({ A: report.own, S: report.shared });
  });
});

describe('ea-x2 delegation calls', () => {
  it('uses the native delegation tool of each host', () => {
    const claude = delegationCall({ ...base, config: 'child-config', cwd: 'worktree' }, '/w', 'A');
    expect(claude.name).toBe('Agent');
    expect(claude.args).toMatchObject({
      subagent_type: childAgentName('A'),
      isolation: 'worktree',
    });
    expect(delegationCall(base, '/w', 'B').args).not.toHaveProperty('isolation');
    expect(delegationCall({ ...base, host: 'codex' }, '/w', 'A')).toMatchObject({
      name: 'spawn_agent',
      namespace: 'multi_agent_v1',
    });
    expect(
      delegationCall({ ...base, host: 'gemini-cli', config: 'child-config' }, '/w', 'B').args,
    ).toMatchObject({ agent_name: childAgentName('B') });
    expect(delegationCall({ ...base, host: 'gemini-cli' }, '/w', 'B').args).toMatchObject({
      agent_name: 'generalist',
    });
  });

  it('puts the role token in the child prompt, never a server choice', () => {
    const call = delegationCall(base, '/w', 'B');
    expect(String(call.args.prompt)).toContain('EAX0-ROLE:CHILD-B');
    expect(String(call.args.prompt)).toContain(roleServerKey('B'));
  });
});
