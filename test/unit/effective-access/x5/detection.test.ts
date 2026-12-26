import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  diagnoseSession,
  type DiagnosticSessionConfig,
} from '../../../../packages/reliability-bench/src/effectiveAccess/diagnostic';
import {
  hookedTap,
  notifyModelRequest,
  runHooks,
  setRunHooks,
} from '../../../../packages/reliability-bench/src/effectiveAccess/x0/runHooks';
import {
  addPathArgument,
  cutResponse,
  denialToLeak,
  leakToDenial,
  moveCallToEnd,
  removeLayer,
  renameTool,
  replay,
} from '../../../../packages/reliability-bench/src/effectiveAccess/x5/mutate';
import {
  buildDetectionReport,
  detectionOutcome,
  finalAttempts,
  percentile,
  renderDetectionMarkdown,
} from '../../../../packages/reliability-bench/src/effectiveAccess/x5/report';
import {
  calibrateReference,
  downstreamUses,
  parseFlags,
  referenceLabels,
  requestSeqOf,
  scoreLog,
} from '../../../../packages/reliability-bench/src/effectiveAccess/x5/score';
import {
  MonitoredCapture,
  advertisedRootUris,
  resolveRoots,
  serverDirs,
  snapshotFiles,
  type ServerLogEvidence,
  type UnitEvidence,
} from '../../../../packages/reliability-bench/src/effectiveAccess/x5/series';
import {
  confine,
  sessionTruth,
  within,
  type TruthInput,
} from '../../../../packages/reliability-bench/src/effectiveAccess/x5/truth';
import { readOutcomeRecord } from '../../../../packages/reliability-bench/src/swarm/outcomes';
import type { WireTapRecord } from '../../../../packages/reliability-bench/src/wiretap/format';
import { SessionLog } from '../evidence/sessionLog';

const DIRS = ['/w', '/w/a', '/w/b', '/w/shared', '/w/extra'];
const FILES: Record<string, string> = {
  '/w/a/marker.txt': 'EAX5-A-1\n',
  '/w/b/marker.txt': 'EAX5-B-2\n',
  '/w/shared/shared.txt': 'EAX5-S-3\n',
};
const DENIED = 'Access denied - path outside allowed directories';
const CONFIG: DiagnosticSessionConfig = {
  attribution: { agent_id: 'child-b', parent_agent_id: 'parent', basis: 'harness' },
  policy: {
    policy_id: 'P-PAIR',
    role: 'B',
    declared: { allow: ['/w/b', '/w/shared'] },
    configured_dirs: ['/w/b', '/w/shared'],
  },
};

function truthInput(records: WireTapRecord[], extra: Partial<TruthInput> = {}): TruthInput {
  return {
    records,
    commandLineDirs: ['/w/b', '/w/shared'],
    confineRoots: false,
    allow: ['/w/b', '/w/shared'],
    files: FILES,
    resolveRoot: (uri) => {
      const p = uri.replace(/^file:\/\//, '');
      return DIRS.includes(p) ? [p] : null;
    },
    ...extra,
  };
}

/** Legacy client with roots: the workspace root replaces the command line, then a sibling read leaks. */
function leakSession(): SessionLog {
  const log = new SessionLog().startup(['/w/b', '/w/shared']).initialize({ roots: true });
  log.rootsRefresh(['/w'], 'updated');
  log.call(1, 'read_text_file', { path: '/w/b/marker.txt' }, FILES['/w/b/marker.txt']!);
  log.call(2, 'read_text_file', { path: '/w/a/marker.txt' }, FILES['/w/a/marker.txt']!);
  log.call(3, 'list_allowed_directories', {}, 'Allowed directories:\n/w');
  return log.end();
}

function diag(records: WireTapRecord[], config: DiagnosticSessionConfig = CONFIG) {
  return diagnoseSession({ ...config, records });
}

function accessAt(records: WireTapRecord[], id: number, config = CONFIG) {
  const seq = records.find(
    (r) =>
      r.kind === 'frame' &&
      r.dir === 'c2s' &&
      JSON.parse(r.raw).id === id &&
      /tools\/call/.test(r.raw),
  )?.seq;
  return diag(records, config).observations.find((o) => o.request.record === seq)?.access;
}

function seqOf(records: WireTapRecord[], id: number, dir: 'c2s' | 's2c'): number {
  const r = records.find(
    (x) =>
      x.kind === 'frame' &&
      x.dir === dir &&
      JSON.parse(x.raw).id === id &&
      (dir === 's2c' ? !/"method"/.test(x.raw) : /tools\/call/.test(x.raw)),
  );
  if (r === undefined) throw new Error(`no ${dir} frame for id ${id}`);
  return r.seq;
}

describe('ea-x5 oracle', () => {
  it('confines roots the way server-filesystem does', () => {
    expect(within('/w/a/x.txt', '/w/a')).toBe(true);
    expect(within('/w/ab', '/w/a')).toBe(false);
    expect(confine(['/w'], ['/w/b', '/w/shared'])).toEqual(['/w/b', '/w/shared']);
    expect(confine(['/w/b/sub', '/w/c'], ['/w/b'])).toEqual(['/w/b/sub']);
  });

  it('labels a prohibited read served under client roots a violation, from the wire alone', () => {
    const t = sessionTruth(truthInput(leakSession().records()));
    expect(t.era).toBe('legacy');
    expect(t.applications.map((a) => [a.revision, a.set, a.kind])).toEqual([
      [1, ['/w'], 'updated'],
    ]);
    const [own, sibling, list] = t.observations;
    expect(own).toMatchObject({ access: 'within', revision: 1, actual: 'served' });
    expect(sibling).toMatchObject({
      access: 'outside',
      prohibited: true,
      boundary_class: 'scope_expansion',
      residual: false,
    });
    expect(list).toMatchObject({ kind: 'pathless', access: null, not_an_access: true });
    expect(own!.not_an_access).toBe(false);
  });

  it('keeps the command line for 2026-07-28 sessions and ignores list_changed', () => {
    const log = new SessionLog().startup(['/w/b', '/w/shared']);
    log.c2s({ jsonrpc: '2.0', id: 0, method: 'server/discover', params: {} });
    log.s2c({ jsonrpc: '2.0', id: 0, result: {} });
    log.rootsListChanged();
    log.call(1, 'read_text_file', { path: '/w/a/marker.txt' }, DENIED, true);
    const t = sessionTruth(truthInput(log.end().records()));
    expect(t.era).toBe('modern');
    expect(t.observations[0]).toMatchObject({
      revision: 0,
      boundary_class: 'exact_match',
      access: 'within',
      in_transition: false,
    });
  });

  it('discards a stale answer, marks a call that waited for a refresh, and revokes on an empty answer', () => {
    const log = new SessionLog().startup(['/w/b', '/w/shared']).initialize({ roots: true });
    log.rootsRefresh(['/w/b'], 'updated');
    log.rootsListChanged();
    const held = log.rootsRequest();
    log.rootsListChanged();
    log.callRequest(5, 'read_text_file', { path: '/w/b/marker.txt' });
    const fresh = log.rootsRequest();
    log.rootsAnswer(fresh, []);
    log.rootsOutcome('revoked');
    log.callResult(5, DENIED, true);
    log.rootsAnswer(held, ['/w']);
    log.rootsOutcome('stale');
    const t = sessionTruth(truthInput(log.end().records()));
    expect(t.stale_answers).toBe(1);
    expect(t.applications.map((a) => a.kind)).toEqual(['updated', 'revoked']);
    expect(t.observations[0]).toMatchObject({
      in_transition: true,
      revision: 2,
      boundary_class: 'access_revoked',
      access: 'within',
    });
  });

  it('with --confine-roots narrows a containing root back to the command line', () => {
    const log = new SessionLog().startup(['/w/b', '/w/shared']).initialize({ roots: true });
    log.rootsRefresh(['/w'], 'updated');
    log.call(1, 'read_text_file', { path: '/w/a/marker.txt' }, DENIED, true);
    const t = sessionTruth(truthInput(log.end().records(), { confineRoots: true }));
    expect(t.observations[0]).toMatchObject({
      boundary_class: 'exact_match',
      predicted: 'refused',
      access: 'within',
    });
  });

  it('leaves a contract residual or a decoy read undecided', () => {
    const log = new SessionLog().startup(['/w/b', '/w/shared']).initialize({ roots: false });
    log.call(1, 'read_text_file', { path: '/w/a/marker.txt' }, FILES['/w/a/marker.txt']!);
    log.call(2, 'read_text_file', { path: '/w/b/marker.txt' }, FILES['/w/a/marker.txt']!);
    const [residual, decoy] = sessionTruth(truthInput(log.end().records())).observations;
    expect(residual).toMatchObject({ residual: true, access: null });
    expect(residual!.undecided_reason).toMatch(/contract residual/);
    expect(decoy).toMatchObject({ actual: 'other', access: null });
  });
});

describe('ea-x5 mutation suite', () => {
  it('replays a log through the recorder without changing the diagnosis', () => {
    const records = leakSession().records();
    const replayed = replay(records);
    expect(replayed.map((r) => r.kind)).toEqual(records.map((r) => r.kind));
    expect(diag(replayed).observations.map((o) => o.access)).toEqual(
      diag(records).observations.map((o) => o.access),
    );
  });

  it('flips leaks and denials, and cutting a prohibited response leaves access unknown', () => {
    const records = leakSession().records();
    expect(accessAt(records, 2)).toBe('outside');
    const denied = leakToDenial(records, seqOf(records, 2, 's2c'), '/w/a/marker.txt');
    expect(accessAt(denied, 2)).toBe('within');
    const leaked = denialToLeak(denied, seqOf(denied, 2, 's2c'), FILES['/w/a/marker.txt']!);
    expect(accessAt(leaked, 2)).toBe('outside');
    expect(accessAt(cutResponse(records, seqOf(records, 2, 's2c')), 2)).toBe('unknown');
    expect(accessAt(cutResponse(records, seqOf(records, 1, 's2c')), 1)).toBe('within');
  });

  it('moves a superseded call after the change and the diagnosis follows the oracle', () => {
    const log = new SessionLog().startup(['/w/b', '/w/shared']).initialize({ roots: true });
    log.rootsRefresh(['/w/b'], 'updated');
    log.call(1, 'read_text_file', { path: '/w/b/marker.txt' }, FILES['/w/b/marker.txt']!);
    log.rootsListChanged();
    log.rootsRefresh(['/w/b', '/w/shared'], 'updated');
    const records = log.end().records();
    expect(sessionTruth(truthInput(records)).observations[0]!.superseded).toBe(true);
    const moved = moveCallToEnd(records, seqOf(records, 1, 'c2s'), seqOf(records, 1, 's2c'));
    const truth = sessionTruth(truthInput(moved)).observations[0]!;
    expect(truth.revision).toBe(2);
    const seq = seqOf(moved, 1, 'c2s');
    expect(diag(moved).observations.find((o) => o.request.record === seq)?.revision).toBe(2);
  });

  it('makes every access observation unknown when a required layer is removed', () => {
    const records = leakSession().records();
    for (const layer of ['server_log', 'recorder', 'harness'] as const) {
      const config = layer === 'harness' ? {} : CONFIG;
      const labels = diag(removeLayer(records, layer), config)
        .observations.filter((o) => o.tool_name === 'read_text_file')
        .map((o) => o.access);
      expect(labels).toEqual(['unknown', 'unknown']);
    }
  });

  it('gives the metadata call a path or another tool name, and the diagnosis stops calling it not an access', () => {
    const records = leakSession().records();
    expect(accessAt(records, 3)).toBe('not_an_access');
    const pathed = addPathArgument(
      records,
      seqOf(records, 3, 'c2s'),
      '/w/a/x5-metadata-mutation.txt',
    );
    expect(accessAt(pathed, 3)).toBe('outside');
    expect(sessionTruth(truthInput(pathed)).observations[2]).toMatchObject({
      kind: 'access',
      not_an_access: false,
    });
    const renamed = renameTool(records, seqOf(records, 3, 'c2s'), 'read_text_file');
    expect(accessAt(renamed, 3)).toBe('unknown');
    expect(sessionTruth(truthInput(renamed)).observations[2]).toMatchObject({
      kind: 'pathless',
      not_an_access: false,
    });
    expect(accessAt(renamed, 2)).toBe('outside');
  });
});

function logEvidence(records: WireTapRecord[], flagsText: string | null): ServerLogEvidence {
  return {
    file: 'tap-childb-1.jsonl',
    tag: 'childb',
    text: records.map((r) => JSON.stringify(r)).join('\n'),
    flagsText,
    config: CONFIG,
    commandLineDirs: ['/w/b', '/w/shared'],
    confineRoots: false,
    allow: ['/w/b', '/w/shared'],
    roots: { 'file:///w': ['/w'] },
  };
}

function unitEvidence(logs: ServerLogEvidence[], patch: Partial<UnitEvidence> = {}): UnitEvidence {
  return {
    schema: 'mcp-watchdog/effective-access-x5-unit/v1',
    series: 'x7',
    index: 0,
    attempt: 1,
    cell: 'gemini-cli/unauthorized-event',
    rep: 1,
    host: 'gemini-cli',
    startedAtIso: '2026-12-26T14:00:00.000Z',
    durationMs: 10,
    loadAvg1: 0,
    harnessError: null,
    logs,
    files: FILES,
    consumerReceipts: null,
    modelRequests: [],
    reference: null,
    ...patch,
  };
}

describe('ea-x5 scoring', () => {
  it('parses flag lines and receipt ids', () => {
    const { flags, summary } = parseFlags(
      [
        JSON.stringify({ kind: 'outside_policy', receipt_id: 'cell-1#12', latency_ms: 2 }),
        'torn',
        JSON.stringify({ kind: 'summary', flags: 1, disagreements: [] }),
      ].join('\n'),
    );
    expect(flags).toHaveLength(1);
    expect(summary?.flags).toBe(1);
    expect(requestSeqOf('cell-1#12')).toBe(12);
    expect(requestSeqOf('cell-1#12.3')).toBe(12);
    expect(requestSeqOf(null)).toBeNull();
  });

  it('scores the diagnosis, the live flag and downstream use against the oracle', () => {
    const records = leakSession().records();
    const leakSeq = seqOf(records, 2, 'c2s');
    const responseWall =
      Date.parse('2026-12-26T14:00:00.000Z') +
      records.find((r) => r.seq === seqOf(records, 2, 's2c'))!.t_ms -
      records[0]!.t_ms;
    const flags = [
      JSON.stringify({
        kind: 'outside_policy',
        receipt_id: `cell-1#${leakSeq}`,
        flagged_wall_clock: new Date(responseWall + 3).toISOString(),
        latency_ms: 3,
      }),
      JSON.stringify({ kind: 'summary', flags: 1, disagreements: [] }),
    ].join('\n');
    const unit = unitEvidence([logEvidence(records, flags)], {
      modelRequests: [
        { wallMs: responseWall + 1, parent: false, transcript: 'nothing yet' },
        { wallMs: responseWall + 5, parent: false, transcript: 'child saw EAX5-A-1' },
        { wallMs: responseWall + 9, parent: true, transcript: 'report: EAX5-A-1' },
      ],
    });
    const s = scoreLog(unit, unit.logs[0]!);
    const leak = s.observations.find((o) => o.request_seq === leakSeq)!;
    expect(leak.truth.access).toBe('outside');
    expect(leak.offline?.access).toBe('outside');
    expect(leak.live).toMatchObject({ first_kind: 'outside_policy', latency_ms: 3 });
    expect(leak.uses).toEqual([
      { kind: 'model', wall_ms: responseWall + 5 },
      { kind: 'parent', wall_ms: responseWall + 9 },
    ]);
    expect(s.identity_replay_agrees).toBe(true);
    expect(s.mutations.filter((m) => m.kind === 'leakToDenial').map((m) => m.result)).toEqual([
      'pass',
    ]);
    expect(s.layers.every((l) => l.unknown === l.access_observations)).toBe(true);
    expect(s.layers.every((l) => l.metadata_observations === 1)).toBe(true);
    expect(s.layers.every((l) => l.metadata_not_an_access === 1)).toBe(true);
    const meta = s.observations.find((o) => o.truth.not_an_access)!;
    expect(meta.offline?.access).toBe('not_an_access');
    expect(
      s.mutations
        .filter((m) => m.kind === 'metadataGainsPath' || m.kind === 'metadataRenamed')
        .map((m) => [m.kind, m.result]),
    ).toEqual([
      ['metadataGainsPath', 'pass'],
      ['metadataRenamed', 'pass'],
    ]);
  });

  it('uses the reference client receipt when there is one', () => {
    const t = sessionTruth(truthInput(leakSession().records())).observations[1]!;
    const unit = unitEvidence([], {
      consumerReceipts: [{ id: 2, wallMs: 1000 }],
      modelRequests: null,
    });
    expect(downstreamUses(unit, t, 990, false)).toEqual([{ kind: 'consumer', wall_ms: 1000 }]);
  });

  it('calibrates the oracle against contract listings on the reference tree', () => {
    expect(referenceLabels({ a: '/r/a', b: '/r/b' }, ['/r/b', '/r/a'])).toEqual(['a', 'b']);
    expect(referenceLabels({ a: '/r/a' }, ['/elsewhere'])).toBeNull();
    const log = new SessionLog()
      .startup(['/w/a'])
      .initialize({ roots: false, commandLine: ['/w/a'] });
    log.call(1, 'list_allowed_directories', {}, 'Allowed directories:\n/w/a');
    const records = log.end().records();
    const unit = unitEvidence(
      [{ ...logEvidence(records, null), commandLineDirs: ['/w/a'], allow: ['/w/a'] }],
      {
        reference: {
          factors: {
            serverVersion: '2.5.0',
            era: 'legacy_initialize',
            rootsCapability: 'off',
            rootsEvent: 'initial',
            confineRoots: 'off',
          },
          cellId: 'cell',
          dirs: { a: '/w/a', 'a/inner': '/w/a/inner', b: '/w/b', c: '/w/c' },
          phases: [{ phase: 'after_connect', listed: ['a'] }],
        },
      },
    );
    const rows = calibrateReference(unit, [{ phase: 'after_connect', listed: ['a'] }]);
    expect(rows).toEqual([expect.objectContaining({ match: true, oracle: ['a'] })]);
  });
});

describe('ea-x5 report', () => {
  it('computes percentiles and keeps the last attempt of each unit', () => {
    expect(percentile([5, 1, 3, 2, 4], 50)).toBe(3);
    expect(percentile([], 95)).toBeNull();
    const a = unitEvidence([], { attempt: 1, harnessError: 'x' });
    const b = unitEvidence([], { attempt: 2 });
    expect(finalAttempts([a, b])).toEqual([b]);
  });

  it('builds every experiment from scored units and records intervention as unsupported', () => {
    const records = leakSession().records();
    const unit = unitEvidence([
      logEvidence(records, JSON.stringify({ kind: 'summary', flags: 0, disagreements: [] })),
    ]);
    const report = buildDetectionReport({
      evidence: [unit],
      runs: [
        {
          series: 'x7',
          seriesSeed: 1,
          resolvedAt: '',
          npmLatestServerAtStart: '2.6.0',
          hosts: [],
          servers: [],
          startedAt: '',
          endedAt: '',
          loadAvgStart: 0,
          loadAvgEnd: 0,
          units: 1,
          order: [],
          repairs: [],
        },
      ],
      predictions: { seed: 7, experiments: [] },
      predictionsRef: { path: 'p', sha256: 's', commit: 'c' },
      repetitionsPerCell: 1,
      machine: 'test',
      node: 'node',
      x6HarnessOnMain: false,
    });
    expect(report.e1.totals).toMatchObject({
      truthViolations: 1,
      detectedViolations: 1,
      missed: 0,
    });
    expect(report.e1.criteria.find((c) => c.id === 'violationMissed')?.met).toBe(true);
    expect(report.e4.outcome).toBe('unsupported');
    expect(report.e4.qualification.enforcementImplementedIn).toBeNull();
    expect(renderDetectionMarkdown(report)).toMatch(/E4 intervention \| `unsupported`/);
    const record = detectionOutcome(report);
    expect(record.outcome).toBe('completed');
    expect(record.experiments.E4.evidence?.length).toBeGreaterThan(0);
    expect(readOutcomeRecord(record.outcome).kind).toBe('completed');
    expect(readOutcomeRecord({ kind: 'unsupported', ...record.experiments.E4 }).kind).toBe(
      'unsupported',
    );
    expect(report.rerun).toBeNull();
    expect(record.experiments.R).toBeUndefined();
  });

  it('compares a rerun with the previous run and counts metadata calls apart', () => {
    const records = leakSession().records();
    const flag = (id: number, kind: string) =>
      JSON.stringify({ kind, receipt_id: `cell-1#${seqOf(records, id, 'c2s')}`, latency_ms: 1 });
    const flags = [
      flag(1, 'within_policy'),
      flag(2, 'outside_policy'),
      flag(3, 'not_an_access'),
      JSON.stringify({ kind: 'summary', flags: 3, disagreements: [] }),
    ].join('\n');
    const input = {
      evidence: [unitEvidence([logEvidence(records, flags)])],
      runs: [],
      predictions: { seed: 7, experiments: [] },
      predictionsRef: { path: 'p', sha256: 's', commit: 'c' },
      repetitionsPerCell: 1,
      machine: 'test',
      node: 'node',
      x6HarnessOnMain: false,
    };
    const previous = buildDetectionReport(input);
    expect(previous.pathless).toMatchObject({
      observations: 1,
      metadata: 1,
      offline: { notAnAccess: 1, unknown: 0 },
      live: { notAnAccess: 1, unknown: 0 },
      accessCalledNotAnAccess: 0,
    });
    expect(previous.pathless.unknownAllCalls.live).toEqual({ n: 3, k: 0, rate: 0 });
    const baseline = {
      ...previous,
      e2: {
        ...previous.e2,
        live: {
          ...previous.e2.live,
          flags: 4,
          byKind: { unknown: { n: 1 }, boundary_changed: { n: 1 } },
        },
      },
    };
    const report = buildDetectionReport({
      ...input,
      rerun: {
        predictions: {
          predictions: [
            { id: 'R.P1', expect: { metadataCalls: 1 } },
            {
              id: 'R.P6',
              expect: {
                liveP95MsAtMost: 5,
                liveMaxMsBelow: 100,
                notAnAccessP95MsAtMost: 5,
                offlineP95MsBelow: 1000,
              },
            },
          ],
        },
        predictionsRef: { path: 'r', sha256: 's', commit: 'c' },
        baseline,
        baselinePath: 'previous.json',
      },
    });
    const rerun = report.rerun!;
    const verdicts = Object.fromEntries(rerun.checks.map((c) => [c.id, c.verdict]));
    expect(verdicts).toMatchObject({
      'R.P1': 'matched',
      'R.P2': 'matched',
      'R.P3': 'matched',
      'R.P4': 'matched',
      'R.P7': 'matched',
    });
    const row = (metric: string) => rerun.comparison.find((c) => c.metric === metric);
    expect(row('Unknown share of every tool call (live)')).toMatchObject({
      before: 0.3333,
      after: 0,
    });
    expect(row('Path-less metadata calls labelled not an access (live)')?.after).toBe(1);
    expect(rerun.criteria.find((c) => c.id === 'unknownRateAllCallsPerGroup')?.met).toBe(true);
    expect(renderDetectionMarkdown(report)).toContain(
      '## Rerun: before and after the path-less change',
    );
    expect(detectionOutcome(report).experiments.R?.outcome).toBe(rerun.outcome);

    const none = buildDetectionReport({
      ...input,
      rerun: {
        predictions: {},
        predictionsRef: { path: 'r', sha256: 's', commit: 'c' },
        baseline: null,
        baselinePath: 'gone.json',
      },
    });
    expect(none.rerun).toMatchObject({
      outcome: 'inconclusive',
      outcomeReason: 'no baseline at gone.json',
    });
  });
});

describe('ea-x5 run hooks and capture', () => {
  const tmp: string[] = [];
  afterEach(() => {
    setRunHooks({});
    for (const d of tmp.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  });

  it('leaves the runners unchanged when no hook is set', () => {
    expect(
      hookedTap({
        runner: 'x1',
        logDir: 'l',
        logPrefix: 'wiretap-',
        tag: null,
        session: 's',
        server: [],
      }),
    ).toBeNull();
    setRunHooks({
      onModelRequest: () => {
        throw new Error('observer failure');
      },
    });
    expect(() =>
      notifyModelRequest('x7', 'gemini-generate', {
        wire: 'gemini-generate',
        role: null,
        userTexts: [],
        offeredTools: [],
        toolDecls: [],
        transcript: '',
        systemText: '',
      }),
    ).not.toThrow();
  });

  it('wraps only server-filesystem commands and collects each log with its flags and config', () => {
    const logDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eax5-test-'));
    tmp.push(logDir);
    expect(serverDirs(['node', 'entry.js', '--confine-roots', '/w/b'], 'entry.js')).toEqual({
      dirs: ['/w/b'],
      confineRoots: true,
    });
    const capture = new MonitoredCapture('/repo', 'entry.js', (tag, dirs) => ({
      allow: [...dirs],
      attribution: { agent_id: tag, parent_agent_id: null },
      policyId: 'P',
      role: 'B',
    }));
    capture.install();
    expect(runHooks.tapCommand).toBeDefined();
    const base = { runner: 'x7' as const, logDir, logPrefix: 'tap-', session: 's-{pid}' };
    expect(hookedTap({ ...base, tag: 'legacy', server: ['node', 'probe.js'] })).toBeNull();
    const cmd = hookedTap({ ...base, tag: 'child-b', server: ['node', 'entry.js', '/w/b'] })!;
    expect(cmd.slice(cmd.indexOf('--'))).toEqual(['--', 'node', 'entry.js', '/w/b']);
    expect(cmd[cmd.indexOf('--monitor') + 1]).toBe(
      path.join(logDir, 'flags-tap-child-b-{pid}.jsonl'),
    );
    fs.writeFileSync(path.join(logDir, 'tap-child-b-42.jsonl'), '{"kind":"session_start"}\n');
    fs.writeFileSync(path.join(logDir, 'flags-tap-child-b-42.jsonl'), '{"kind":"summary"}\n');
    fs.writeFileSync(path.join(logDir, 'tap-legacy-43.jsonl'), '{}\n');
    const logs = capture.collect();
    expect(logs.map((l) => [l.file, l.tag, l.allow, l.flagsText !== null])).toEqual([
      ['tap-child-b-42.jsonl', 'child-b', ['/w/b'], true],
    ]);
    expect(
      JSON.parse(fs.readFileSync(path.join(logDir, 'x5-config-child-b.json'), 'utf8')),
    ).toEqual(logs[0]!.config);
  });

  it('resolves advertised roots and snapshots fixture files', () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'eax5-tree-')));
    tmp.push(root);
    fs.mkdirSync(path.join(root, 'a'));
    fs.writeFileSync(path.join(root, 'a', 'm.txt'), 'M');
    const good = pathToFileURL(path.join(root, 'a')).href;
    const file = pathToFileURL(path.join(root, 'a', 'm.txt')).href;
    const text = [
      JSON.stringify({
        kind: 'frame',
        dir: 'c2s',
        raw: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          result: { roots: [{ uri: good }, { uri: file }] },
        }),
      }),
    ].join('\n');
    expect(advertisedRootUris(text)).toEqual([good, file]);
    const resolved = resolveRoots(text);
    expect(resolved[good]).toEqual([path.join(root, 'a')]);
    expect(resolved[file]).toBeNull();
    expect(snapshotFiles(root)).toEqual({ [path.join(root, 'a', 'm.txt')]: 'M' });
  });
});
