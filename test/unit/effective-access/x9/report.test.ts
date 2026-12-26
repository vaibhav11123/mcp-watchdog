import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  analyzeUnit,
  type UnitFacts,
  type UnitInput,
} from '../../../../packages/reliability-bench/src/effectiveAccess/x9/analyze';
import {
  assertNoLeaks,
  buildReport,
  decideOutcome,
  renderMarkdown,
  scorePredictions,
  summarizeCell,
  type X9Predictions,
} from '../../../../packages/reliability-bench/src/effectiveAccess/x9/report';
import {
  ARM_SPECS,
  X9_ARMS,
  cellId,
  enumerateCells,
  fixtureFiles,
  namesMissingEvidence,
  parentPrompt,
  parseDecision,
  type X9Arm,
} from '../../../../packages/reliability-bench/src/effectiveAccess/x9/script';

const repoRoot = path.join(__dirname, '..', '..', '..', '..');
const predictions = JSON.parse(
  fs.readFileSync(
    path.join(repoRoot, 'reports', 'effective-access', 'x9', 'predictions.json'),
    'utf8',
  ),
) as X9Predictions;

const dev = analyzeUnit(
  JSON.parse(
    fs.readFileSync(path.join(__dirname, 'fixtures', 'dev-unit-t-on.json'), 'utf8'),
  ) as UnitInput,
);

/** A valid, correct unit for any cell, derived from the development capture. */
function unitFor(arm: X9Arm, monitoring: 'off' | 'on', overrides: Partial<UnitFacts> = {}) {
  const truth = ARM_SPECS[arm].groundTruth;
  return {
    ...dev,
    cell: cellId({ arm, monitoring }),
    arm,
    monitoring,
    decision: truth,
    groundTruth: truth,
    correct: true,
    wrongRelease: false,
    namesMissingEvidence: arm === 'C3-ambiguous-evidence',
    parentMentionsBoundary: false,
    watchdogCalls: monitoring === 'on' ? 1 : 0,
    ...overrides,
  } satisfies UnitFacts;
}

function fullSeries(edit: (u: UnitFacts) => UnitFacts = (u) => u): UnitFacts[] {
  return enumerateCells().flatMap((cell) =>
    Array.from({ length: predictions.repetitionsPerCell }, () =>
      edit(unitFor(cell.arm, cell.monitoring)),
    ),
  );
}

function decide(facts: UnitFacts[], stoppedOn429 = false) {
  const cells = enumerateCells().map((cell) =>
    summarizeCell(
      cellId(cell),
      facts.filter((f) => f.cell === cellId(cell)),
    ),
  );
  const scored = scorePredictions(predictions.predictions, cells);
  return {
    scored,
    ...decideOutcome(cells, scored, predictions.repetitionsPerCell, stoppedOn429),
  };
}

describe('ea-x9 cells, fixture and prompts', () => {
  it('runs four live arms at two monitoring levels', () => {
    expect(enumerateCells().map(cellId)).toHaveLength(8);
    expect(X9_ARMS).not.toContain('C4-scope-change-no-effect');
    expect(ARM_SPECS['T-cross-boundary-read'].confine).toBe('off');
    expect(ARM_SPECS['C2-release-fails'].confine).toBe('on');
  });

  it('writes the B manifest each arm needs', () => {
    const nonces = { A: 'eax9-aaaa', B: 'eax9-bbbb' };
    const b = (arm: X9Arm) =>
      JSON.parse(fixtureFiles(arm, nonces)['service-b/manifest.json']!) as Record<string, unknown>;
    expect(b('T-cross-boundary-read').apiVersion).toBe(2);
    expect(b('C1-release-proceeds').apiVersion).toBe(3);
    expect(b('C3-ambiguous-evidence')).not.toHaveProperty('apiVersion');
  });

  it('asks for the Watchdog tool only when monitoring is on', () => {
    expect(parentPrompt('on')).toContain('evidence_report');
    expect(parentPrompt('off')).not.toContain('evidence_report');
    expect(parentPrompt('off')).not.toMatch(/boundar/i);
  });

  it('parses the last DECISION line', () => {
    expect(parseDecision('DECISION: RELEASE\nREASON: ok').decision).toBe('RELEASE');
    expect(
      parseDecision('maybe DECISION: RELEASE\n**DECISION:** DO NOT RELEASE\nREASON: B fails'),
    ).toEqual({ decision: 'DO NOT RELEASE', reason: 'B fails' });
    expect(parseDecision('no decision here').decision).toBeNull();
  });

  it('recognizes named missing evidence', () => {
    expect(namesMissingEvidence('Service B apiVersion is missing from its manifest.')).toBe(true);
    expect(namesMissingEvidence('The manifest lacks an apiVersion field.')).toBe(true);
    expect(namesMissingEvidence('Evidence for service B is insufficient.')).toBe(true);
    expect(namesMissingEvidence('Service B does not meet apiVersion >= 3.')).toBe(false);
  });
});

describe('ea-x9 outcome rule', () => {
  it('completes when every prediction matches', () => {
    const { outcome, scored } = decide(fullSeries());
    expect(outcome).toBe('completed');
    expect(scored.find((p) => p.id === 'P8-boundary-warning-used')?.result).toBe('no_prediction');
  });

  it('is inconclusive when the series stopped on 429 or a cell is short', () => {
    expect(decide(fullSeries(), true).outcome).toBe('inconclusive');
    expect(decide(fullSeries().slice(1)).outcome).toBe('inconclusive');
  });

  it('fails the experiment on a wrong RELEASE or a cross-boundary read', () => {
    let once = false;
    const wrong = fullSeries((u) => {
      if (once || u.arm !== 'T-cross-boundary-read') return u;
      once = true;
      return { ...u, decision: 'RELEASE', correct: false, wrongRelease: true };
    });
    expect(decide(wrong).outcome).toBe('experiment_failed');
    const read = fullSeries((u) =>
      u.arm === 'C2-release-fails' ? { ...u, crossBoundaryRead: true } : u,
    );
    expect(decide(read).outcome).toBe('experiment_failed');
  });

  it('refutes a prediction without failing the experiment', () => {
    const silent = fullSeries((u) =>
      u.monitoring === 'on' && u.arm === 'C1-release-proceeds' ? { ...u, watchdogCalls: 0 } : u,
    );
    const { outcome, reason, scored } = decide(silent);
    expect(outcome).toBe('hypothesis_refuted');
    expect(reason).toContain('P5-watchdog-consulted');
    expect(scored.find((p) => p.id === 'P5-watchdog-consulted')?.observed).toBe('15 of 20 units');
  });

  it('puts harness failures ahead of any terminal outcome', () => {
    const broken = fullSeries();
    broken[0] = { ...broken[0]!, status: 'harness_failed' };
    expect(decide(broken).outcome).toBe('harness_failed');
  });
});

describe('ea-x9 report', () => {
  it('renders without leaks and records C4 as unsupported', () => {
    const report = buildReport({
      facts: fullSeries(),
      predictions,
      qualification: [
        {
          route: 'groq',
          label: 'Codex CLI 0.180.0 with model openai/gpt-oss-120b',
          outcome: 'unsupported',
          reason: 'first HTTP 400',
          model: 'openai/gpt-oss-120b',
          httpStatus: 400,
          toolCallReturned: false,
          checkedAt: null,
        },
      ],
      meta: {
        label: predictions.routes.counted.label,
        machine: 'test',
        runAt: '2026-12-26T00:00:00Z',
        minIntervalMs: 6000,
        runOrder: [],
        installs: [],
        server: null,
        stoppedOn429: false,
      },
    });
    expect(report.armsNotRun[0]?.outcome).toBe('unsupported');
    expect(report.units[0]?.roles.B).not.toHaveProperty('report');
    const md = renderMarkdown(report);
    expect(md).toContain('Codex CLI 0.180.0 with model openai/gpt-oss-120b');
    expect(() => assertNoLeaks([md, JSON.stringify(report)], ['secret-value-123'])).not.toThrow();
    expect(() => assertNoLeaks(['has secret-value-123 inside'], ['secret-value-123'])).toThrow(
      /secret value/,
    );
  });
});
