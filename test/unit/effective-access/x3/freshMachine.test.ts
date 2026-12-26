import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { RunObservation } from '../../../../packages/reliability-bench/src/effectiveAccess/protocolReference/driver';
import {
  compareX1Cells,
  compareX1r,
  renderComparisonMarkdown,
  signedSubset,
  subsetCellKeys,
  summarize,
} from '../../../../packages/reliability-bench/src/effectiveAccess/x3/compare';
import { findLeaks } from '../../../../packages/reliability-bench/src/effectiveAccess/x0/report';
import {
  CWD_PLACEMENTS,
  HOST_PACKAGES,
  PROBE_KINDS,
  X1_HOSTS,
  X1_TUPLES,
} from '../../../../packages/reliability-bench/src/effectiveAccess/x1/matrix';
import type {
  CellRow,
  X1Report,
} from '../../../../packages/reliability-bench/src/effectiveAccess/x1/report';
import {
  readLockedPackage,
  sriSha256,
} from '../../../../packages/reliability-bench/src/hygiene/pinnedInstall';
import { scanPublicText } from '../../../../packages/reliability-bench/src/hygiene/publicOutput';
import { machineLabel, parseArgs, sanitizeEvidence } from '../../../../scripts/ea-x3-fresh-machine';

const root = path.resolve(__dirname, '../../../..');
const read = <T>(rel: string): T => JSON.parse(fs.readFileSync(path.join(root, rel), 'utf8')) as T;

const plan = read<{
  x1: {
    tuples: string[];
    hosts: string[];
    cwd: string[];
    probes: string[];
    repetitionsPerCell: number;
  };
  x1r: { live: { seed: number; repeats: number } };
}>('reports/effective-access/x3/plan.json');
const predictions = read<{ cells: unknown[]; repetitionsPerCell: number }>(
  'reports/effective-access/x1/predictions.json',
);
const matrix = read<X1Report>('reports/effective-access/x1/matrix.json');
const observations = read<{ run: { seed: number; repeats: number } }>(
  'reports/effective-access/protocol-reference/observations.json',
);

function row(key: string, over: Partial<CellRow> = {}): CellRow {
  const [tuple, host, cwd, probe] = key.split('/') as [
    CellRow['tuple'],
    CellRow['host'],
    CellRow['cwd'],
    CellRow['probe'],
  ];
  return {
    key,
    tuple,
    host,
    cwd,
    probe,
    units: 5,
    valid: 5,
    harnessFailed: {},
    reads: { allowed: 0, denied: 5 },
    leaks: 0,
    handshakes: { 'server/discover 2026-07-28': 5 },
    rootsSent: { none: 5 },
    effective: { '{b, shared}': 5 },
    boundaryClasses: { exact_match: 5 },
    policyVerdicts: { conformant: 5 },
    contract: { matches_contract: 5 },
    outOfTable: 0,
    expectation: { basis: 'signed', matched: 5, refuted: 0, notDecidable: 0 },
    stable: true,
    outcomeKind: null,
    ...over,
  };
}

function obs(cellId: string, repeat: number, listed: string[], harnessError: string | null = null) {
  return {
    cellId,
    repeat,
    harnessError,
    negotiated: { protocolVersion: '2025-11-25' },
    eventSteps: [],
    phases: [{ phase: 'after_connect', listed }],
    serverInitiated: {},
  } as unknown as RunObservation;
}

describe('ea-x3 plan', () => {
  it('selects exactly the signed ea-x1 cells, with every probe', () => {
    const subset = signedSubset(predictions).filter((c) => plan.x1.tuples.includes(c.tuple));
    const fromPlan = plan.x1.tuples.flatMap((tuple) =>
      plan.x1.hosts.flatMap((host) => plan.x1.cwd.map((cwd) => `${tuple}/${host}/${cwd}`)),
    );
    expect(subset.map((c) => `${c.tuple}/${c.host}/${c.cwd}`).sort()).toEqual(fromPlan.sort());
    // The plan predates ea-x1 revision 2, which appended the legacy-server tuple.
    expect(plan.x1.tuples).toEqual(X1_TUPLES.filter((t) => t !== 'legacy-server'));
    expect(plan.x1.cwd).toEqual([...CWD_PLACEMENTS]);
    expect(plan.x1.probes).toEqual([...PROBE_KINDS]);
    expect(plan.x1.hosts).not.toContain('claude');
    expect(subsetCellKeys(subset)).toHaveLength(subset.length * PROBE_KINDS.length);
    for (const key of subsetCellKeys(subset)) {
      expect(matrix.cells.find((c) => c.key === key)?.expectation.basis).toBe('signed');
    }
  });

  it('repeats the committed ea-x1 and ea-x1r runs', () => {
    expect(plan.x1.repetitionsPerCell).toBe(predictions.repetitionsPerCell);
    expect(plan.x1.repetitionsPerCell).toBe(matrix.repetitionsPerCell);
    expect(plan.x1r.live).toEqual({
      seed: observations.run.seed,
      repeats: observations.run.repeats,
    });
  });

  it('pins every host at the version and integrity each ea-x1 series recorded', () => {
    const lockDir = path.join(root, 'reports/effective-access/x3/pins/hosts');
    const manifest = JSON.parse(fs.readFileSync(path.join(lockDir, 'package.json'), 'utf8')) as {
      dependencies: Record<string, string>;
    };
    expect(Object.keys(manifest.dependencies).sort()).toEqual(
      X1_HOSTS.map((h) => HOST_PACKAGES[h].npm).sort(),
    );
    for (const series of matrix.series) {
      for (const host of X1_HOSTS) {
        const locked = readLockedPackage(lockDir, HOST_PACKAGES[host].npm);
        const recorded = series.hosts.find((h) => h.host === host);
        expect(manifest.dependencies[HOST_PACKAGES[host].npm]).toBe(locked.version);
        expect(recorded?.version).toBe(locked.version);
        expect(recorded?.integrity).toBe(locked.integrity);
      }
    }
  });
});

describe('ea-x3 workflow', () => {
  const workflow = fs.readFileSync(
    path.join(root, '.github/workflows/ea-x3-fresh-machine.yml'),
    'utf8',
  );
  const ci = fs.readFileSync(path.join(root, '.github/workflows/ci.yml'), 'utf8');

  it('runs only on workflow_dispatch with read-only contents and no secrets', () => {
    const on = /^on:\n((?:[ ].*\n|\n)*)/m.exec(workflow)?.[1] ?? '';
    expect(on.trim()).toBe('workflow_dispatch:');
    expect(workflow).not.toMatch(/^\s*(push|pull_request|pull_request_target|schedule):/m);
    expect(/^permissions:\n {2}contents: read\n(?! )/m.test(workflow)).toBe(true);
    expect(workflow).not.toMatch(/secrets\./);
    expect(workflow).toMatch(/persist-credentials: false/);
    expect(workflow).toMatch(/runs-on: ubuntu-latest/);
  });

  it('installs from the lockfile, uploads only the sanitized packets, and stays out of the CI gate', () => {
    expect(workflow).toMatch(/run: npm ci\n/);
    expect(workflow).toMatch(/scripts\/ea-x3-fresh-machine\.ts --out/);
    expect(workflow).toMatch(/path: \$\{\{ runner\.temp \}\}\/ea-x3\/packets\n/);
    const needs = /needs: \[([^\]]*)\]/.exec(ci.split(/^ {2}ci:\n/m)[1] ?? '')?.[1] ?? '';
    expect(needs.split(',').map((s) => s.trim())).not.toContain('fresh-machine');
    expect(ci).not.toMatch(/ea-x3/);
  });
});

describe('ea-x3 comparison', () => {
  const keys = [
    'historical/codex/contains-both/private-sibling',
    'current/codex/outside-both/own-dir',
  ];

  it('agrees when every compared value matches, whatever the count', () => {
    const committed = keys.map((k) => row(k));
    const fresh = keys.map((k) =>
      row(k, {
        units: 1,
        valid: 1,
        reads: { allowed: 0, denied: 1 },
        handshakes: { 'server/discover 2026-07-28': 1 },
      }),
    );
    const rows = compareX1Cells(committed, fresh, keys);
    expect(rows.map((r) => r.status)).toEqual(['agree', 'agree']);
    expect(summarize(rows)).toEqual({
      cells: 2,
      agree: 2,
      disagree: 0,
      harnessFailed: 0,
      missing: 0,
    });
  });

  it('reports each differing field, a harness failure and a missing cell', () => {
    const committed = keys.map((k) => row(k));
    const fresh = [
      row(keys[0]!, {
        reads: { allowed: 5, denied: 0 },
        leaks: 5,
        boundaryClasses: { scope_expansion: 5 },
      }),
    ];
    const rows = compareX1Cells(committed, fresh, keys);
    expect(rows[0]!.status).toBe('disagree');
    expect(rows[0]!.diffs.map((d) => d.field)).toEqual(['boundaryClass', 'read']);
    expect(rows[0]!.diffs[1]).toEqual({
      field: 'read',
      committed: ['denied'],
      fresh: ['allowed', 'leak'],
    });
    expect(rows[1]!.status).toBe('missing');
    expect(compareX1Cells(committed, [row(keys[0]!, { valid: 4 })], keys)[0]!.status).toBe(
      'harness_failed',
    );
  });

  it('compares ea-x1r cells by run content, not by repeat index', () => {
    const committed = [obs('c1', 1, ['a']), obs('c1', 2, ['a']), obs('c2', 1, ['a'])];
    const rows = compareX1r(committed, [obs('c1', 7, ['a']), obs('c2', 1, ['a', 'b'])]);
    expect(rows.map((r) => [r.key, r.status])).toEqual([
      ['c1', 'agree'],
      ['c2', 'disagree'],
    ]);
    expect(compareX1r(committed, [obs('c1', 1, ['a'], 'boom')])[0]!.status).toBe('harness_failed');
    expect(compareX1r(committed, [])[1]!.status).toBe('missing');
  });

  it('renders a comparison with no machine identifiers', () => {
    const md = renderComparisonMarkdown({
      commit: '0123456789ab',
      machine: 'GitHub Actions ubuntu-latest (linux x64, 4 vCPU)',
      x1r: compareX1r([obs('c1', 1, ['a'])], [obs('c1', 1, ['a'])]),
      x1: compareX1Cells([row(keys[0]!)], [row(keys[0]!)], [keys[0]!]),
    });
    expect(md).toContain('| `c1` | agree | 1 | 1 (1) | — |');
    expect(findLeaks(md)).toEqual([]);
  });
});

describe('ea-x3 runner CLI', () => {
  it('parses its flags', () => {
    expect(parseArgs(['--out', 'O'])).toEqual({
      out: 'O',
      reps: null,
      x1rRepeats: null,
      allowDirty: false,
    });
    expect(parseArgs(['--out', 'O', '--reps', '2', '--x1r-repeats', '1', '--allow-dirty'])).toEqual(
      { out: 'O', reps: 2, x1rRepeats: 1, allowDirty: true },
    );
    expect(() => parseArgs([])).toThrow(/--out/);
    expect(() => parseArgs(['--out', 'O', '--reps', '0'])).toThrow(/--reps/);
  });

  it('labels host session ids and PIDs in unit evidence', () => {
    const line = JSON.stringify({
      kind: 'spawn',
      pid: 4242,
      session_id: '01a2b3b4-0b5c-7f12-a2b8-34202e7e4741',
      cwd: '/home/runner/work/x',
    });
    const out = sanitizeEvidence(
      JSON.stringify({ facts: { ok: true }, wireTapLogs: [{ file: 'w.jsonl', text: line }] }),
      root,
    );
    expect(out).toContain('pid-1');
    expect(out).toContain('uuid-1');
    expect(scanPublicText(out)).toEqual([]);
    expect(findLeaks(out)).toEqual([]);
  });

  it('labels the machine without its hostname', () => {
    const label = machineLabel({
      GITHUB_ACTIONS: 'true',
      ImageOS: 'ubuntu24',
      ImageVersion: '20261220.1',
    });
    expect(label).toMatch(/^GitHub Actions ubuntu-latest \(ubuntu24 20261220\.1\) \(/);
    expect(machineLabel({})).toMatch(/^local machine \(/);
  });
});

describe('ea-x3 registered run', () => {
  type Summary = ReturnType<typeof summarize>;
  const outcome = read<{
    outcome: string;
    harnessFailures: number;
    report: string;
    summary: { x1r: Summary; x1: Summary };
    cells: { x1r: Record<string, string>; x1: Record<string, string> };
  }>('reports/effective-access/x3/outcome.json');
  const comparison = read<{
    summary: { x1r: Summary; x1: Summary };
    x1r: Array<{ key: string; status: string }>;
    x1: Array<{ key: string; status: string }>;
  }>('reports/effective-access/x3/run/comparison.json');
  const manifest = read<{
    commit: string;
    checkoutClean: boolean;
    secretNamedVariablesInRunnerEnv: string[];
    plan: { sha256: string };
  }>('reports/effective-access/x3/run/manifest.json');

  it('reports agreement or disagreement for every cell', () => {
    const committedX1r = read<{ observations: Array<{ cellId: string }> }>(
      'reports/effective-access/protocol-reference/observations.json',
    );
    expect(Object.keys(outcome.cells.x1r).sort()).toEqual(
      [...new Set(committedX1r.observations.map((o) => o.cellId))].sort(),
    );
    expect(Object.keys(outcome.cells.x1).sort()).toEqual(
      subsetCellKeys(
        signedSubset(predictions).filter((c) => plan.x1.tuples.includes(c.tuple)),
      ).sort(),
    );
    for (const part of ['x1r', 'x1'] as const) {
      const statuses = Object.values(outcome.cells[part]);
      for (const s of statuses) {
        expect(['agree', 'disagree', 'harness_failed', 'missing']).toContain(s);
      }
      expect(outcome.summary[part]).toEqual(comparison.summary[part]);
      expect(Object.fromEntries(comparison[part].map((r) => [r.key, r.status]))).toEqual(
        outcome.cells[part],
      );
      expect(outcome.summary[part].agree).toBe(statuses.filter((s) => s === 'agree').length);
    }
    expect(outcome.harnessFailures).toBe(
      outcome.summary.x1r.harnessFailed + outcome.summary.x1.harnessFailed,
    );
    expect(['inconclusive', 'harness_failed']).not.toContain(outcome.outcome);
    expect(fs.existsSync(path.join(root, outcome.report))).toBe(true);
  });

  it('recomputes the ea-x1r comparison from the committed observations', () => {
    const committed = read<{ observations: RunObservation[] }>(
      'reports/effective-access/protocol-reference/observations.json',
    );
    const fresh = read<{ observations: RunObservation[] }>(
      'reports/effective-access/x3/run/x1r/observations.json',
    );
    expect(
      compareX1r(committed.observations, fresh.observations).map((r) => [r.key, r.status]),
    ).toEqual(comparison.x1r.map((r) => [r.key, r.status]));
  });

  it('ran the committed plan from a clean checkout with no secret in the runner env', () => {
    expect(manifest.commit).toMatch(/^[0-9a-f]{12}$/);
    expect(manifest.checkoutClean).toBe(true);
    expect(manifest.secretNamedVariablesInRunnerEnv).toEqual([]);
    expect(manifest.plan.sha256).toBe(
      sriSha256(path.join(root, 'reports/effective-access/x3/plan.json')),
    );
  });
});
