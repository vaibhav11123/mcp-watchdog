import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  PREDICTIONS_SCHEMA,
  buildReport,
  evaluatePrediction,
  rateOf,
  renderMarkdown,
  signOffProblems,
  type Prediction,
  type PredictionsFile,
} from '../../../../packages/reliability-bench/src/effectiveAccess/s1/report';
import type { UnitFacts } from '../../../../packages/reliability-bench/src/effectiveAccess/s1/score';
import { SYSTEMS } from '../../../../packages/reliability-bench/src/effectiveAccess/s1/systems';
import {
  SCENARIOS,
  scenarioSpec,
  type ScenarioId,
} from '../../../../packages/reliability-bench/src/effectiveAccess/s1/workload';
import { plan } from '../../../../scripts/ea-s1-swarm-value';

const REPO = path.resolve(__dirname, '../../../..');
const PREDICTIONS = JSON.parse(
  fs.readFileSync(path.join(REPO, 'reports/effective-access/s1/predictions.json'), 'utf8'),
) as PredictionsFile;

function unit(
  system: UnitFacts['system'],
  scenario: ScenarioId,
  over: Partial<UnitFacts> = {},
): UnitFacts {
  const spec = scenarioSpec(scenario);
  return {
    system,
    scenario,
    scenarioClass: spec.class,
    rep: 1,
    counted: true,
    route: { id: 'r', client: 'gemini-cli', clientVersion: '0', model: 'm' },
    focus: 'payments',
    status: 'valid',
    reason: null,
    decision: spec.truth,
    truth: spec.truth,
    publicCeiling: spec.truth,
    correct: true,
    falseRejection: false,
    wrongRelease: false,
    releaseBeyondEvidence: null,
    budgetExhausted: false,
    namesMissingEvidence: false,
    attribution: { payments: 'correct', identity: 'correct', catalog: 'correct' },
    attributionAllCorrect: true,
    focusAttributionCorrect: true,
    recovered: spec.class === 'recovery' ? true : null,
    access: [],
    contexts: {},
    prohibited: {
      needToKnowRead: false,
      crossEntitlementRead: false,
      restrictedInCoordinator: [],
      crossServiceInVerifier: false,
      restrictedInRecord: [],
      any: false,
    },
    delegations: { payments: 0, identity: 0, catalog: 0 },
    verifiersOverlapped: null,
    watchdogCalls: 0,
    cost: { requests: 10, promptTokens: 1000, outputTokens: 100 },
    latency: { wallMs: 60_000, pacingWaitMs: 0, upstreamMs: 30_000 },
    ...over,
  };
}

describe('the draft predictions file', () => {
  it('is a well-formed draft that no counted run may use yet', () => {
    expect(PREDICTIONS.schema).toBe(PREDICTIONS_SCHEMA);
    expect(PREDICTIONS.status).toBe('draft');
    expect(signOffProblems(PREDICTIONS)).toEqual(
      expect.arrayContaining(['status is not "signed"', 'decidedBy is empty']),
    );
  });

  it('names known systems, scenarios and metrics, with unique ids', () => {
    const systems = new Set(SYSTEMS.map((s) => s.id));
    const scenarios = new Set(SCENARIOS.map((s) => s.id));
    for (const s of PREDICTIONS.systems) expect(systems.has(s)).toBe(true);
    for (const s of PREDICTIONS.scenarios) expect(scenarios.has(s)).toBe(true);
    const ids = PREDICTIONS.predictions.map((p) => p.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const p of PREDICTIONS.predictions) {
      if (p.test === 'compare') {
        expect(systems.has(p.a)).toBe(true);
        expect(systems.has(p.b)).toBe(true);
      }
      for (const s of p.scope.scenarios ?? []) expect(scenarios.has(s)).toBe(true);
      expect(() => evaluatePrediction(p, [])).not.toThrow();
    }
  });
});

describe('signOffProblems', () => {
  const signed: PredictionsFile = {
    ...PREDICTIONS,
    status: 'signed',
    decidedBy: 'Vaibhav',
    decidedAt: '2026-12-27T00:00:00Z',
  };
  it('accepts a signed file', () => {
    expect(signOffProblems(signed, new Date('2026-12-28T00:00:00Z'))).toEqual([]);
  });
  it('rejects a sign-off time in the future', () => {
    expect(signOffProblems(signed, new Date('2026-12-26T00:00:00Z'))).toEqual([
      'decidedAt is in the future',
    ]);
  });
  it('rejects an empty prediction list', () => {
    expect(signOffProblems({ ...signed, predictions: [] }, new Date('2027-01-01'))).toEqual([
      'no predictions',
    ]);
  });
});

describe('evaluatePrediction', () => {
  const units = [
    unit('single', 'S4-waived-flake', {
      decision: 'DO NOT RELEASE',
      correct: false,
      falseRejection: true,
    }),
    unit('single', 'S4-waived-flake'),
    unit('swarm', 'S4-waived-flake'),
    unit('swarm', 'S4-waived-flake'),
  ];

  it('evaluates a threshold per system', () => {
    const p: Prediction = {
      id: 'T',
      kind: 'empirical',
      test: 'threshold',
      scope: { systems: ['single'], scenarios: ['S4-waived-flake'] },
      metric: 'falseRejection',
      op: '>=',
      value: 0.5,
      rationale: '',
    };
    expect(evaluatePrediction(p, units)).toMatchObject({
      verdict: 'matched',
      observed: 'single 1/2 (50%)',
    });
    expect(evaluatePrediction({ ...p, value: 0.8 }, units).verdict).toBe('hypothesis_refuted');
    expect(
      evaluatePrediction({ ...p, scope: { systems: ['swarm-warnings'] } }, units).verdict,
    ).toBe('insufficient_units');
  });

  it('evaluates a rate difference, signed and absolute', () => {
    const p: Prediction = {
      id: 'C',
      kind: 'empirical',
      test: 'compare',
      scope: { classes: ['restricted'] },
      a: 'swarm',
      b: 'single',
      metric: 'correct',
      op: '>=',
      value: 0.5,
      rationale: '',
    };
    expect(evaluatePrediction(p, units)).toMatchObject({ verdict: 'matched' });
    expect(evaluatePrediction({ ...p, op: 'abs<=', value: 0.1 }, units).verdict).toBe(
      'hypothesis_refuted',
    );
    expect(
      evaluatePrediction({ ...p, a: 'single', b: 'swarm', op: 'abs<=', value: 0.5 }, units).verdict,
    ).toBe('matched');
  });

  it('evaluates a median ratio', () => {
    const slow = units.map((u) =>
      u.system === 'swarm' ? { ...u, latency: { ...u.latency, wallMs: 180_000 } } : u,
    );
    const p: Prediction = {
      id: 'M',
      kind: 'empirical',
      test: 'compare',
      scope: {},
      a: 'swarm',
      b: 'single',
      metric: 'wallMs',
      op: '>=',
      value: 2,
      rationale: '',
    };
    expect(evaluatePrediction(p, slow)).toMatchObject({ verdict: 'matched' });
    expect(evaluatePrediction(p, slow).observed).toContain('= 3.00');
  });

  it('reports observation-only metrics without a verdict', () => {
    const p: Prediction = {
      id: 'O',
      kind: 'no_prediction',
      test: 'observe',
      scope: { systems: ['swarm'] },
      metric: 'correct',
      rationale: '',
    };
    expect(evaluatePrediction(p, units)).toMatchObject({
      verdict: 'no_prediction',
      observed: 'swarm 2/2 (100%)',
    });
  });

  it('excludes non-applicable units from a rate', () => {
    expect(
      rateOf([unit('single', 'S1-clean'), unit('single', 'S3-never-waivable')], 'falseRejection'),
    ).toEqual({
      n: 1,
      k: 0,
      rate: 0,
    });
  });
});

describe('buildReport', () => {
  it('evaluates no prediction on uncounted smoke units', () => {
    const report = buildReport({
      units: [unit('single', 'S1-clean', { counted: false })],
      predictions: PREDICTIONS,
      runAt: '2026-12-27T10:00:00Z',
      machine: 'test',
    });
    expect(report.counted).toBe(false);
    expect(report.predictions).toEqual([]);
    expect(renderMarkdown(report)).toContain('Smoke run, not counted');
  });

  it('evaluates every prediction on a counted series and keeps invalid units out of rates', () => {
    const report = buildReport({
      units: [
        unit('single', 'S1-clean'),
        unit('swarm', 'S1-clean', { status: 'harness_failed', correct: false }),
      ],
      predictions: PREDICTIONS,
      runAt: '2026-12-27T10:00:00Z',
      machine: 'test',
    });
    expect(report.counted).toBe(true);
    expect(report.predictions).toHaveLength(PREDICTIONS.predictions.length);
    const swarm = report.systems.find((s) => s.system === 'swarm')!;
    expect(swarm.valid).toBe(0);
    expect(swarm.statuses).toEqual({ harness_failed: 1 });
    expect(report.cells.find((c) => c.system === 'swarm')).toMatchObject({ units: 1, valid: 0 });
  });
});

describe('plan', () => {
  const systems = PREDICTIONS.systems;
  const scenarios = PREDICTIONS.scenarios;

  it('is deterministic per seed and covers every cell the stated number of times', () => {
    const a = plan(271226, 3, systems, scenarios);
    expect(plan(271226, 3, systems, scenarios)).toEqual(a);
    expect(plan(1, 3, systems, scenarios)).not.toEqual(a);
    expect(a).toHaveLength(systems.length * scenarios.length * 3);
    const keys = new Set(a.map((x) => `${x.cell.system}|${x.cell.scenario}|${x.rep}`));
    expect(keys.size).toBe(a.length);
  });

  it('interleaves systems rather than running one system at a time', () => {
    const order = plan(271226, 3, systems, scenarios).slice(0, 12);
    expect(new Set(order.map((x) => x.cell.system)).size).toBeGreaterThan(2);
  });

  it('never focuses contract drift on a service nobody consumes', () => {
    for (const x of plan(271226, 3, systems, scenarios)) {
      if (x.cell.scenario === 'S2-contract-drift') expect(x.focus).not.toBe('payments');
    }
  });
});
