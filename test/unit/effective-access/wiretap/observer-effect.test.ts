import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  OBSERVER_CONDITIONS,
  PROTOCOL_TOLERANCE_TEXT,
  compareCondition,
  compareObserverEffect,
  median,
  normalizeResponse,
  seededPermutation,
  timingLimitMs,
  type SessionHealth,
  type UnitObservation,
} from '../../../../packages/reliability-bench/src/wiretap/observerEffect';
import {
  runObserverUnit,
  tsxProxyLauncher,
  type UnitPlan,
} from '../../../../packages/reliability-bench/src/wiretap/observerHarness';

const repoRoot = process.cwd();
const tsxCli = path.join(repoRoot, 'node_modules/tsx/dist/cli.mjs');
const fakeServer = path.join(
  repoRoot,
  'test/unit/effective-access/wiretap/fakeFilesystemServer.ts',
);

describe('observer-effect tolerance is the signed protocol', () => {
  const protocol = JSON.parse(
    fs.readFileSync(path.join(repoRoot, 'reports/effective-access/protocol.json'), 'utf8'),
  ) as {
    status: string;
    observerEffectTolerance: Record<string, string>;
    controls: Record<string, Array<{ id: string }>>;
    declaredPolicies: { byExperiment: Record<string, string> };
  };

  it('uses the tolerance text and condition ids from protocol.json verbatim', () => {
    expect(protocol.status).toBe('signed');
    expect(protocol.observerEffectTolerance).toEqual(PROTOCOL_TOLERANCE_TEXT);
    expect(protocol.controls['ea-w2-observer-effect'].map((c) => c.id)).toEqual([
      ...OBSERVER_CONDITIONS,
    ]);
  });

  it('implements max(10%, 200 ms) on the median', () => {
    expect(timingLimitMs(500)).toBe(200);
    expect(timingLimitMs(2000)).toBe(200);
    expect(timingLimitMs(3000)).toBe(300);
    expect(median([5, 1, 3])).toBe(3);
    expect(median([4, 1, 3, 2])).toBe(2.5);
  });
});

function health(over: Partial<SessionHealth> = {}): SessionHealth {
  return {
    exitCode: 0,
    signal: null,
    spawnError: null,
    completed: true,
    timedOut: [],
    unansweredTaskRequests: 0,
    stdoutTrailingBytes: 0,
    invalidStdoutLines: 0,
    stderrSignals: ['allowed_directories_updated'],
    ...over,
  };
}

function unit(
  condition: UnitObservation['condition'],
  rep: number,
  wallMs: number,
  over: Partial<UnitObservation> = {},
): UnitObservation {
  return {
    cell: 'c',
    condition,
    rep,
    order: rep,
    wallMs,
    initializeMs: 50,
    toolResults: [{ label: 'read', response: '{"id":1,"result":"<marker:b>"}' }],
    health: health(),
    probeCalls: 0,
    ...over,
  };
}

const baseline = [1000, 1010, 990, 1005, 995].map((ms, i) => unit('no-instrumentation', i, ms));

describe('observer-effect comparison', () => {
  it('reports no observer effect when results, health and median timing agree', () => {
    const passive = [1100, 1150, 1120, 1090, 1180].map((ms, i) => unit('passive-recorder', i, ms));
    const c = compareCondition('c', 'passive-recorder', baseline, passive);
    expect(c.verdict).toBe('no_observer_effect');
    expect(c.timing).toMatchObject({ baselineMedianMs: 1000, medianMs: 1120, limitMs: 200 });
    expect(c.timing.within).toBe(true);
  });

  it('reports a timing observer effect beyond max(10%, 200 ms)', () => {
    const slow = [1250, 1210, 1300, 1220, 1205].map((ms, i) => unit('passive-recorder', i, ms));
    const c = compareCondition('c', 'passive-recorder', baseline, slow);
    expect(c.verdict).toBe('observer_effect');
    expect(c.effects).toEqual(['timing']);
    expect(c.timing.deltaMs).toBe(220);
  });

  it('reports a tool-result observer effect on any byte difference', () => {
    const changed = baseline.map((u) => ({
      ...u,
      condition: 'passive-recorder-plus-probe' as const,
      toolResults:
        u.rep === 3 ? [{ label: 'read', response: '{"id":1,"result":"x"}' }] : u.toolResults,
    }));
    const c = compareCondition('c', 'passive-recorder-plus-probe', baseline, changed);
    expect(c.verdict).toBe('observer_effect');
    expect(c.effects).toEqual(['tool_results']);
    expect(c.toolResults.differences).toEqual([
      { rep: 3, detail: expect.stringContaining('step read') },
    ]);
  });

  it('reports a session-health observer effect on exit status or final state', () => {
    const changed = baseline.map((u) => ({
      ...u,
      condition: 'passive-recorder' as const,
      health: u.rep === 0 ? health({ exitCode: 1 }) : u.health,
    }));
    const c = compareCondition('c', 'passive-recorder', baseline, changed);
    expect(c.effects).toEqual(['session_health']);
    expect(c.sessionHealth.differences[0].detail).toContain('exitCode 1 vs 0');

    const lost = baseline.map((u) => ({
      ...u,
      condition: 'passive-recorder' as const,
      health: health({ stderrSignals: [] }),
    }));
    expect(compareCondition('c', 'passive-recorder', baseline, lost).effects).toEqual([
      'session_health',
    ]);
  });

  it('is inconclusive when the uninstrumented baseline itself varies and nothing differs', () => {
    const wobbly = baseline.map((u) => ({
      ...u,
      health: u.rep === 2 ? health({ stderrSignals: ['access_revoked'] }) : u.health,
    }));
    const same = wobbly.map((u) => ({ ...u, condition: 'passive-recorder' as const }));
    const c = compareCondition('c', 'passive-recorder', wobbly, same);
    expect(c.verdict).toBe('inconclusive');
    expect(c.reasons).toContain('baseline session health varies between repetitions');
  });

  it('is inconclusive without completed units and excludes harness errors', () => {
    const broken = [unit('passive-recorder', 0, 1000, { harnessError: 'spawn failed' })];
    const c = compareCondition('c', 'passive-recorder', baseline, broken);
    expect(c.verdict).toBe('inconclusive');
    expect(c.reasons[0]).toContain('harness error');
  });

  it('qualifies every condition with an observer effect in any cell', () => {
    const units = [
      ...baseline,
      ...baseline.map((u) => ({ ...u, condition: 'passive-recorder' as const })),
      ...baseline.map((u) => ({
        ...u,
        condition: 'passive-recorder-plus-probe' as const,
        wallMs: u.wallMs + 400,
      })),
    ];
    const report = compareObserverEffect(units);
    expect(report.comparisons.map((c) => [c.condition, c.verdict])).toEqual([
      ['passive-recorder', 'no_observer_effect'],
      ['passive-recorder-plus-probe', 'observer_effect'],
    ]);
    expect(report.qualifiedConditions).toEqual(['passive-recorder-plus-probe']);
    expect(report.summary).toMatchObject({ cells: 1, units: 15, observerEffects: 1 });
  });

  it('normalises fresh per-unit values, including JSON-escaped Windows paths', () => {
    const win = 'C:\\Users\\r\\AppData\\Local\\Temp\\wd-1\\b';
    const line = JSON.stringify({ text: `${win}\\marker.txt: m-123` });
    expect(
      normalizeResponse(line, [
        [win, '<work>/b'],
        ['m-123', '<marker:b>'],
      ]),
    ).toBe(JSON.stringify({ text: '<work>/b\\marker.txt: <marker:b>' }));
  });

  it('permutes deterministically from a seed', () => {
    const items = Array.from({ length: 10 }, (_, i) => i);
    const a = seededPermutation(items, 42);
    expect(seededPermutation(items, 42)).toEqual(a);
    expect([...a].sort((x, y) => x - y)).toEqual(items);
    expect(seededPermutation(items, 43)).not.toEqual(a);
  });
});

describe('three conditions against a fake server child', () => {
  let tmp: string;
  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-observer-'));
  });
  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  function plan(rep: number): UnitPlan {
    const work = fs.realpathSync(fs.mkdtempSync(path.join(tmp, `unit-${rep}-`)));
    const root = path.join(work, 'root');
    fs.mkdirSync(root);
    return {
      cell: 'fake-revoke',
      command: process.execPath,
      args: [tsxCli, fakeServer, path.join(work, 'configured')],
      cwd: repoRoot,
      env: { ...process.env },
      roots: { listChanged: true, initial: [root] },
      steps: [
        { kind: 'call', label: 'echo-before', name: 'echo', arguments: { text: 'hi' } },
        { kind: 'call', label: 'dirs-before', name: 'list_allowed_directories' },
        { kind: 'set_roots', label: 'revoke-roots', roots: [] },
        { kind: 'call', label: 'dirs-after', name: 'list_allowed_directories' },
        { kind: 'call', label: 'echo-burst', name: 'echo', arguments: { text: 'x', burst: 2 } },
      ],
      placeholders: [[work, '<work>']],
    };
  }

  it('gets identical tool results and session health with and without the wire tap', async () => {
    const launcher = tsxProxyLauncher(repoRoot);
    const units: UnitObservation[] = [];
    const order = seededPermutation(
      OBSERVER_CONDITIONS.flatMap((condition) => [0, 1].map((rep) => ({ condition, rep }))),
      7,
    );
    for (const [i, u] of order.entries()) {
      units.push(
        await runObserverUnit(plan(u.rep), u.condition, {
          rep: u.rep,
          order: i,
          launcher,
          logDir: tmp,
        }),
      );
    }

    for (const u of units) {
      expect(u.harnessError).toBeUndefined();
      expect(u.health).toMatchObject({ exitCode: 0, completed: true, unansweredTaskRequests: 0 });
      expect(u.health.stderrSignals).toEqual(['allowed_directories_updated', 'access_revoked']);
    }
    const base = units.find((u) => u.condition === 'no-instrumentation')!;
    expect(base.toolResults.map((r) => r.label)).toEqual([
      'echo-before',
      'dirs-before',
      'dirs-after',
      'echo-burst',
    ]);
    expect(base.toolResults[1].response).toContain('<work>');
    expect(base.toolResults[2].response).toBe(
      '{"jsonrpc":"2.0","id":3,"result":{"content":[{"type":"text","text":"Allowed directories:\\n"}],"isError":false}}',
    );

    // The task's own two untagged list_allowed_directories calls stay ambiguous (4 frames)
    // in both instrumented conditions; only the tagged probes count as probe traffic.
    const probed = units.filter((u) => u.condition === 'passive-recorder-plus-probe');
    for (const u of probed) {
      expect(u.probeCalls).toBe(4);
      expect(u.wireTap).toMatchObject({
        probeFrames: 8,
        ambiguousProbeFrames: 4,
        sessionEnd: true,
      });
    }
    for (const u of units.filter((x) => x.condition === 'passive-recorder')) {
      expect(u.wireTap).toMatchObject({
        probeFrames: 0,
        ambiguousProbeFrames: 4,
        droppedRecords: 0,
        sessionEnd: true,
      });
      expect(u.wireTap?.inFlightAtEnd).toBe(0);
    }

    const report = compareObserverEffect(units);
    for (const c of report.comparisons) {
      expect(c.toolResults).toMatchObject({ identical: true, baselineStable: true });
      expect(c.sessionHealth).toMatchObject({ identical: true, baselineStable: true });
      expect(Number.isFinite(c.timing.deltaMs)).toBe(true);
    }
  }, 180_000);
});
