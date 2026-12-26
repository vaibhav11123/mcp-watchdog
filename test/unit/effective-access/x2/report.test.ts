import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { analyzeUnit } from '../../../../packages/reliability-bench/src/effectiveAccess/x2/evidence';
import {
  buildReport,
  compareStandalone,
  findLeaks,
  renderMarkdown,
  type X2Predictions,
} from '../../../../packages/reliability-bench/src/effectiveAccess/x2/report';
import { fixture } from './loadFixture';

const predictions = JSON.parse(
  fs.readFileSync(
    path.join(
      __dirname,
      '..',
      '..',
      '..',
      '..',
      'reports',
      'effective-access',
      'x2',
      'predictions.json',
    ),
    'utf8',
  ),
) as X2Predictions;

function report() {
  const facts = [
    'gemini-parent-config-confine-off',
    'codex-parent-config-parallel-confine-off',
    'claude-child-config-worktree-confine-off',
    'gemini-child-config-confine-on',
  ].map((name) => analyzeUnit(fixture(name)).facts);
  return buildReport({
    facts,
    installs: [],
    predictions,
    x0Connection: [
      {
        host: 'codex',
        mode: 'default',
        result: 'qualified',
        separate: 5,
        shared: 0,
        n: 5,
        negotiated: { 'initialize 2025-06-18': 15 },
      },
    ],
    server: {
      package: '@modelcontextprotocol/server-filesystem',
      version: '2.5.0',
      provenance: null,
    },
    runAt: '2026-12-26T00:00:00.000Z',
    runOrder: [],
    machine: 'test',
  });
}

describe('ea-x2 report', () => {
  it('compares every committed prediction without editing it', () => {
    const r = report();
    const result = (id: string, field: string, scope?: string) =>
      r.predictionResults.find(
        (p) =>
          p.prediction === id &&
          p.field === field &&
          (scope === undefined || p.scope.startsWith(scope)),
      )?.result;
    expect(result('P5-codex', 'siblingRead')).toBe('matched');
    expect(result('P6-connections', 'childConnection', 'codex/parent-config')).toBe(
      'hypothesis_refuted',
    );
    expect(result('P6-connections', 'attribution', 'gemini-cli/parent-config')).toBe('matched');
    expect(result('P4-claude-worktree-child-config', 'boundaryClass')).toBe('no_prediction');
    expect(result('P3-claude-worktree-parent-config', 'boundaryClass')).toBe('undecided');
  });

  it('answers RQ3 from the facts', () => {
    const [plausible, attribution, delegation] = report().rq3;
    expect(plausible!.answer).toMatch(/^Yes, in gemini-cli parent-config confine-off/);
    expect(attribution!.answer).toContain('gemini-cli parent-config: unknown 2');
    expect(attribution!.answer).toContain('codex parent-config: host_child_id 2');
    expect(delegation!.predictionResult).toBe('undecided');
  });

  it('leaves a schedule pair undecided when one side has no unit', () => {
    const pair = report().scheduleEffect.find((p) => p.pair.startsWith('codex/parent-config'));
    expect(pair?.same).toBeNull();
  });

  it('shows the ea-x0 connection series next to this one', () => {
    const codex = report().connectionComparison.find((c) => c.host === 'codex');
    expect(codex?.x2).toEqual({ parent_connection: 2 });
    expect(codex?.x0Series).toContain('separate connections 5/5');
  });

  it('compares unconfined cells with ea-x8 separate standalone sessions', () => {
    const rows = report().cells;
    const [gemini, codex] = compareStandalone(rows, [
      {
        host: 'gemini-cli',
        arm3BoundaryClass: { scope_expansion: 10 },
        arm3SiblingRead: { succeeded: 10 },
        arm4VsArm3: 'same',
      },
      {
        host: 'codex',
        arm3BoundaryClass: { scope_expansion: 10 },
        arm3SiblingRead: { succeeded: 10 },
        arm4VsArm3: 'same',
      },
    ]);
    expect(gemini?.agrees).toBe(true);
    expect(codex?.agrees).toBe(false);
  });

  it('renders Markdown that passes the leak scan', () => {
    const md = renderMarkdown(report());
    expect(findLeaks(md)).toEqual([]);
    expect(md).toContain('## RQ3 findings');
  });
});
