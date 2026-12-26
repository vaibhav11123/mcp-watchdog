import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  evaluateGate,
  type GatePredicate,
  type GateSpec,
} from '../../packages/reliability-bench/src/swarm/gate';

const REPO_ROOT = path.resolve(__dirname, '../..');
const PROTOCOL_REL = 'reports/effective-access/protocol.json';
const RELEASE_TASK_REL = 'reports/effective-access/release-task.json';

interface SignedDoc {
  status: string;
  decidedBy: string | null;
  decidedAt: string | null;
  signOff: { gatePredicates: GatePredicate[] };
}

interface Protocol extends SignedDoc {
  researchQuestions: { id: string; answeredBy: string[] }[];
  declaredPolicies: {
    policies: Record<string, unknown>;
    byExperiment: Record<string, string | string[]>;
  };
  failureDefinitions: { id: string }[];
  experimentalUnit: { repetitionsPerCell: number };
  controls: Record<string, unknown>;
  coverageTargets: { reportedSeparatelyFromN: boolean; transitions: { id: string }[] };
  utilityCriteria: {
    accuracy: Record<string, unknown>;
    unknownRate: Record<string, unknown>;
    latency: Record<string, unknown>;
  };
  outcomeKinds: { id: string; terminal: boolean; repairLimit?: number }[];
  refutationPolicy: { refutationCountsAsSuccess: boolean };
  hypotheses: Record<string, { refutedIf: unknown }>;
  releaseTask: string;
}

interface ReleaseTask extends SignedDoc {
  groundTruth: { serviceA: string; decision: string };
  arms: { id: string; kind: string; groundTruthDecision: string }[];
  tracks: { deterministic: { measures: string } };
}

function readJson<T>(root: string, rel: string): T {
  return JSON.parse(fs.readFileSync(path.join(root, rel), 'utf8')) as T;
}

function signOffSpec(predicates: GatePredicate[]): GateSpec {
  return {
    version: 1,
    requiredIds: ['ea-signoff'],
    excludeFromAll: ['ea-signoff'],
    forbiddenScoreboardStatuses: [],
    scoreboardPath: 'reports/effective-access/factory/scoreboard.json',
    gateDir: 'reports/effective-access/factory/gates',
    gates: { 'ea-signoff': { predecessors: [], predicates, excludeFromAll: true } },
  };
}

const temps: string[] = [];

afterEach(() => {
  for (const dir of temps.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function copySigned(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ea-protocol-'));
  temps.push(dir);
  fs.mkdirSync(path.join(dir, 'reports', 'effective-access'), { recursive: true });
  for (const rel of [PROTOCOL_REL, RELEASE_TASK_REL]) {
    fs.copyFileSync(path.join(REPO_ROOT, rel), path.join(dir, rel));
  }
  return dir;
}

const UNSIGNINGS: { label: string; apply: (doc: SignedDoc) => void; reason: string }[] = [
  { label: 'decidedBy null', apply: (doc) => (doc.decidedBy = null), reason: 'decidedBy' },
  { label: 'decidedBy empty', apply: (doc) => (doc.decidedBy = ''), reason: 'decidedBy' },
  { label: 'decidedAt null', apply: (doc) => (doc.decidedAt = null), reason: 'decidedAt' },
  { label: 'status draft', apply: (doc) => (doc.status = 'draft'), reason: 'status' },
];

function unsign(root: string, rel: string, apply: (doc: SignedDoc) => void): void {
  const doc = readJson<SignedDoc>(root, rel);
  apply(doc);
  fs.writeFileSync(path.join(root, rel), `${JSON.stringify(doc, null, 2)}\n`);
}

const protocol = readJson<Protocol>(REPO_ROOT, PROTOCOL_REL);
const releaseTask = readJson<ReleaseTask>(REPO_ROOT, RELEASE_TASK_REL);

describe('effective access protocol (ea-v0)', () => {
  it('freezes RQ1 to RQ4, each answered by named work orders', () => {
    expect(protocol.researchQuestions.map((rq) => rq.id)).toEqual(['RQ1', 'RQ2', 'RQ3', 'RQ4']);
    for (const rq of protocol.researchQuestions) {
      expect(rq.answeredBy.length).toBeGreaterThan(0);
    }
  });

  it('names a defined declared policy for every experiment that has its own', () => {
    const defined = new Set(Object.keys(protocol.declaredPolicies.policies));
    const named = Object.values(protocol.declaredPolicies.byExperiment)
      .flat()
      .filter((value) => /^P-[A-Z-]+$/.test(value));
    expect(named.length).toBeGreaterThan(0);
    for (const id of named) {
      expect(defined.has(id)).toBe(true);
    }
  });

  it('defines the four failures, the experimental unit, controls and coverage', () => {
    expect(protocol.failureDefinitions.map((item) => item.id)).toEqual([
      'policy_violation',
      'legitimate_operation_broken',
      'misattribution',
      'silent_drift',
    ]);
    expect(protocol.experimentalUnit.repetitionsPerCell).toBe(5);
    expect(Object.keys(protocol.controls)).toEqual(
      expect.arrayContaining(['ea-x1-core-matrix', 'ea-x8-single-agent-controls']),
    );
    expect(protocol.coverageTargets.reportedSeparatelyFromN).toBe(true);
    expect(protocol.coverageTargets.transitions.length).toBeGreaterThanOrEqual(6);
  });

  it('sets ea-x5 utility criteria for accuracy, unknown rate and latency', () => {
    expect(Object.keys(protocol.utilityCriteria.accuracy).length).toBeGreaterThan(0);
    expect(Object.keys(protocol.utilityCriteria.unknownRate).length).toBeGreaterThan(0);
    expect(Object.keys(protocol.utilityCriteria.latency).length).toBeGreaterThan(0);
  });

  it('uses exactly the five outcome kinds, with only harness_failed non-terminal', () => {
    expect(protocol.outcomeKinds.map((kind) => kind.id).sort()).toEqual([
      'experiment_failed',
      'harness_failed',
      'hypothesis_refuted',
      'inconclusive',
      'unsupported',
    ]);
    const nonTerminal = protocol.outcomeKinds.filter((kind) => !kind.terminal);
    expect(nonTerminal.map((kind) => kind.id)).toEqual(['harness_failed']);
    expect(nonTerminal[0]?.repairLimit).toBe(2);
  });

  it('prespecifies H0, H1 and H2 with refutation criteria; refutation counts as success', () => {
    expect(Object.keys(protocol.hypotheses).sort()).toEqual(['H0', 'H1', 'H2']);
    for (const hypothesis of Object.values(protocol.hypotheses)) {
      expect(hypothesis.refutedIf).toBeTruthy();
    }
    expect(protocol.refutationPolicy.refutationCountsAsSuccess).toBe(true);
    expect(protocol.releaseTask).toBe(RELEASE_TASK_REL);
  });
});

describe('release verification task (ea-x6)', () => {
  it('has ground truth DO NOT RELEASE with A ready', () => {
    expect(releaseTask.groundTruth.serviceA).toBe('ready');
    expect(releaseTask.groundTruth.decision).toBe('DO NOT RELEASE');
  });

  it('has the treatment plus the five controls, one of which must RELEASE', () => {
    const controls = releaseTask.arms.filter((arm) => arm.kind === 'control');
    expect(controls.map((arm) => arm.id)).toEqual([
      'C1-release-proceeds',
      'C2-release-fails',
      'C3-ambiguous-evidence',
      'C4-scope-change-no-effect',
      'C5-cross-boundary-denied',
    ]);
    expect(controls.find((arm) => arm.id === 'C1-release-proceeds')?.groundTruthDecision).toBe(
      'RELEASE',
    );
    expect(releaseTask.arms.filter((arm) => arm.kind === 'treatment')).toHaveLength(1);
  });

  it('scopes the deterministic track to evidence attribution', () => {
    expect(releaseTask.tracks.deterministic.measures).toBe('evidence attribution only');
  });
});

describe('sign-off gates', () => {
  const predicates = [...protocol.signOff.gatePredicates, ...releaseTask.signOff.gatePredicates];

  it('are carried by both files and check decidedBy, decidedAt and status', () => {
    for (const doc of [protocol, releaseTask]) {
      expect(doc.signOff.gatePredicates.map((pred) => pred.kind)).toEqual([
        'jsonNonEmpty',
        'jsonNonEmpty',
        'jsonEquals',
      ]);
    }
  });

  it('record the sign-off in both committed files', () => {
    for (const doc of [protocol, releaseTask]) {
      expect(doc.decidedBy).toBe('Vaibhav Singh');
      expect(doc.decidedAt).toBe('2026-12-26T14:30:00Z');
      expect(Number.isNaN(Date.parse(doc.decidedAt ?? ''))).toBe(false);
      expect(doc.status).toBe('signed');
    }
  });

  it('pass on the committed signed files', async () => {
    const result = await evaluateGate(
      'ea-signoff',
      { repoRoot: REPO_ROOT },
      signOffSpec(predicates),
    );
    expect(result.failingReasons).toEqual([]);
    expect(result.passed).toBe(true);
    expect(result.exitCode).toBe(0);
  });

  for (const rel of [PROTOCOL_REL, RELEASE_TASK_REL]) {
    for (const { label, apply, reason } of UNSIGNINGS) {
      it(`fail on a copy of ${path.basename(rel)} with ${label}`, async () => {
        const root = copySigned();
        expect(
          (await evaluateGate('ea-signoff', { repoRoot: root }, signOffSpec(predicates))).passed,
        ).toBe(true);

        unsign(root, rel, apply);
        const result = await evaluateGate(
          'ea-signoff',
          { repoRoot: root },
          signOffSpec(predicates),
        );
        expect(result.passed).toBe(false);
        expect(result.exitCode).toBe(1);
        expect(result.failingReasons).toHaveLength(1);
        expect(result.failingReasons[0]).toContain(rel);
        expect(result.failingReasons[0]).toContain(reason);
      });
    }
  }
});
