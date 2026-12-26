import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  gateClosure,
  loadGateSpec,
  type GateSpec,
} from '../../../../packages/reliability-bench/src/swarm/gate';
import { OUTCOME_KINDS } from '../../../../packages/reliability-bench/src/swarm/outcomes';
import { cleanupTemps, EA_SPEC_REL, evaluateOne, REPO_ROOT, tempRoot } from './fixture';

afterEach(cleanupTemps);

const PLAN_WORK_ORDERS = [
  'ea-m0-historical-label',
  'ea-v0-freeze',
  'ea-g0-gates',
  'ea-c1-demote-claims',
  'ea-h1-hygiene',
  'ea-h2-policy-semantics',
  'ea-w1-wire-tap',
  'ea-w2-observer-effect',
  'ea-d2-boundary-receipts',
  'ea-k1-classifier-split',
  'ea-x1r-protocol-reference',
  'ea-x0-capability-qualification',
  'ea-x1-core-matrix',
  'ea-x8-single-agent-controls',
  'ea-x2-native-delegation',
  'ea-x7-runtime-boundary-drift',
  'ea-d1-watchdog-diagnostic',
  'ea-x5-detection-onoff',
  'ea-x6-downstream-task',
  'ea-x9-live-behavior',
  'ea-x3-fresh-machine',
  'ea-r2-independent-reproduction',
  'ea-s1-schedule-decision',
  'ea-p1-page',
  'ea-p2-terminal-recording',
  'ea-p3-reader-validation',
  'ea-r1-adversarial-review',
  'ea-q1-quality-gates',
  'ea-o1-external-validation',
  'ea-v1-interpretation',
  'ea-v2-publish',
];

const QUALITY_GATES = [
  'ea-q1-scientific-validity',
  'ea-q1-evidence-sufficiency',
  'ea-q1-experimental-coverage',
  'ea-q1-classifier-validity',
  'ea-q1-reproduction',
  'ea-q1-engineering-utility',
  'ea-q1-presentation',
  'ea-q1-adversarial-review',
];

interface RawSpec {
  outcomeKinds: Array<{ id: string; terminal: boolean }>;
  gates: Record<string, { spec?: Record<string, unknown> }>;
}

const raw = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, EA_SPEC_REL), 'utf8')) as RawSpec;
const spec = loadGateSpec(REPO_ROOT, EA_SPEC_REL);

describe('effective-access gates.json', () => {
  it('is dependency-aware and never uses the command cache', () => {
    expect(spec.dependencyAware).toBe(true);
    expect(spec.freshOnly).toBe(true);
    expect(spec.gateDir).toBe('reports/effective-access/factory/gates');
    for (const entry of Object.values(spec.gates)) {
      expect(entry.predecessors).toEqual([]);
    }
  });

  it('has a gate for every plan work order and each of the eight quality gates', () => {
    expect([...spec.requiredIds].sort()).toEqual([...PLAN_WORK_ORDERS, ...QUALITY_GATES].sort());
    expect(Object.keys(spec.gates).sort()).toEqual([...spec.requiredIds].sort());
  });

  it('keeps the publish decision, the deferred decision and optional validation out of --all', () => {
    expect([...spec.excludeFromAll].sort()).toEqual([
      'ea-o1-external-validation',
      'ea-s1-schedule-decision',
      'ea-v2-publish',
    ]);
    expect(spec.gates['ea-v2-publish']!.freshOnly).toBe(true);
  });

  it('copies the frozen outcome kinds', () => {
    expect(raw.outcomeKinds.map((kind) => kind.id).sort()).toEqual([...OUTCOME_KINDS].sort());
  });

  it('specifies each quality gate without requiring a particular result', () => {
    for (const id of QUALITY_GATES) {
      const quality = raw.gates[id]!.spec!;
      expect(quality.passPredicate).toEqual(expect.any(String));
      expect((quality.inputs as string[]).length).toBeGreaterThan(0);
      expect((quality.failsClosedWhen as string[]).length).toBeGreaterThan(0);
      expect(quality.requiresParticularResult).toBe(false);
      expect(spec.gates[id]!.consumes!.length).toBeGreaterThan(0);
    }
  });

  it('applies the fail-closed publication gate with all eight quality gates', () => {
    for (const id of ['ea-q1-quality-gates', 'ea-v2-publish']) {
      const publication = spec.gates[id]!.predicates.find(
        (predicate) => predicate.kind === 'publicationGate',
      );
      expect(publication).toMatchObject({
        claims: 'reports/effective-access/factory/claims.json',
        qualityGates: QUALITY_GATES,
      });
    }
  });

  it('reaches every quality gate and the measurements from the publish decision', () => {
    const closure = gateClosure(spec, ['ea-v2-publish']);
    for (const id of [
      ...QUALITY_GATES,
      'ea-x1-core-matrix',
      'ea-x3-fresh-machine',
      'ea-v0-freeze',
    ]) {
      expect(closure).toContain(id);
    }
  });
});

/** The real declarations, with every command and artifact predicate removed. */
function declarationsOnly(): Record<string, unknown> {
  const stripped = JSON.parse(JSON.stringify(spec)) as GateSpec;
  for (const entry of Object.values(stripped.gates)) {
    entry.predicates = [];
  }
  return stripped as unknown as Record<string, unknown>;
}

function copyArtifacts(root: string): void {
  for (const rel of [
    'reports/effective-access/protocol.json',
    'reports/effective-access/release-task.json',
    'reports/effective-access/x0/qualification.json',
    'reports/effective-access/x0/connection.json',
    'reports/effective-access/protocol-reference/contract-table.json',
    'reports/effective-access/x7/drift.json',
  ]) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.copyFileSync(path.join(REPO_ROOT, rel), path.join(root, rel));
  }
}

describe('effective-access declarations on the committed ea-x0 and ea-x7 results', () => {
  it('run ea-x2 on qualified hosts and record codex child MCP config as unsupported', async () => {
    const root = tempRoot();
    copyArtifacts(root);
    const result = await evaluateOne(root, declarationsOnly(), 'ea-x2-native-delegation');
    expect(result).toMatchObject({ exitCode: 0, outcome: 'completed', stoppedBy: [] });
    expect(result.recordedStops).toEqual(['x0/codex/independent-child-mcp-config']);
    const states = Object.fromEntries(
      result.consumed!.map((item) => [item.output, item.state] as const),
    );
    expect(states['x0/claude/independent-child-mcp-config']).toBe('completed');
    expect(states['x0/gemini-cli/independent-server-connection']).toBe('completed');
  });

  it('run ea-x5 on the Gemini CLI drift finding and record the unsupported hosts', async () => {
    const root = tempRoot();
    copyArtifacts(root);
    const result = await evaluateOne(root, declarationsOnly(), 'ea-x5-detection-onoff');
    const states = Object.fromEntries(
      result.consumed!.map((item) => [item.output, item.state] as const),
    );
    expect(states['x7/gemini-cli/drift']).toBe('experiment_failed');
    expect(result.recordedStops).toEqual(['x7/claude/drift', 'x7/codex/drift']);
    expect(result.failingReasons).toEqual([
      'missing artifact: reports/effective-access/x5/outcome.json',
    ]);
  });

  it('wait on an unsigned protocol', async () => {
    const root = tempRoot();
    copyArtifacts(root);
    const protocolPath = path.join(root, 'reports/effective-access/protocol.json');
    const protocol = JSON.parse(fs.readFileSync(protocolPath, 'utf8')) as Record<string, unknown>;
    protocol.status = 'draft';
    fs.writeFileSync(protocolPath, JSON.stringify(protocol));
    const result = await evaluateOne(root, declarationsOnly(), 'ea-x1r-protocol-reference');
    expect(result.exitCode).toBe(1);
    expect(result.waitingOn).toEqual(['protocol/signed', 'policy/semantics']);
    expect(result.consumed!.find((item) => item.output === 'policy/semantics')!.reason).toBe(
      'producer ea-h2-policy-semantics has not passed',
    );
  });
});
