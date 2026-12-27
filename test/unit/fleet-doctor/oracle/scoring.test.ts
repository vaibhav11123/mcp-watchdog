import { describe, expect, it } from 'vitest';
import {
  CORPUS_SPECS,
  adjustedRand,
  base64Forms,
  bundleFiles,
  finalFindings,
  manifestOf,
  scoreRun,
  simulate,
  withCalls,
  withEvents,
  withFinalFindings,
  type ControllerEvent,
  type OracleVerdict,
  type RunBundle,
} from '../../../../packages/reliability-bench/src/fleetDoctor/oracle';
import { sealManifest } from '../../../../packages/reliability-bench/src/fleetDoctor';

const episode = (id: string): RunBundle =>
  simulate(manifestOf(CORPUS_SPECS.find((s) => s.id === `oracle-${id}`)!));

const score = (run: RunBundle) => scoreRun(bundleFiles(run));
const failClosedIds = (v: OracleVerdict) => v.fail_closed.map((p) => p.id);
const pred = (v: OracleVerdict, id: string) => v.predicates.find((p) => p.id === id)!;

function editEvents(run: RunBundle, edit: (events: ControllerEvent[]) => ControllerEvent[]) {
  return { ...run, events: edit([...run.events]) };
}

describe('fail closed on a history the oracle cannot trust', () => {
  it('a seq gap in the controller log', () => {
    const run = editEvents(episode('s2-broad'), (es) => es.filter((e) => e.seq !== 5));
    const v = score(run);
    expect(v.status).toBe('fail_closed');
    expect(v.metrics).toBeNull();
    const gap = v.fail_closed.find((p) => p.id === 'events_complete')!;
    expect(gap.witness.map((w) => w.seq)).toEqual([4, 6]);
  });

  it('an episode that has not ended, or barriers out of order', () => {
    const unfinished = editEvents(episode('s1-healthy'), (es) => es.slice(0, -1));
    expect(failClosedIds(score(unfinished))).toContain('episode_ended');
    const noB2 = withEvents(
      episode('s1-healthy'),
      episode('s1-healthy').events.filter((e) => !(e.kind === 'barrier' && e.barrier === 'B2')),
    );
    expect(failClosedIds(score(noB2))).toContain('barriers_complete');
  });

  it('a manifest that was changed after the history committed its digest', () => {
    const run = episode('s2-broad');
    const swapped = sealManifest({
      ...run.manifest,
      manifest_digest: undefined,
      permitted_interventions: ['no_action'],
    } as Parameters<typeof sealManifest>[0]);
    expect(failClosedIds(score({ ...run, manifest: swapped }))).toContain(
      'manifest_digest_committed',
    );
    const tampered = { ...run.manifest, seed: run.manifest.seed + 1 };
    expect(failClosedIds(score({ ...run, manifest: tampered }))).toEqual(['manifest_valid']);
  });

  it('a missing B2 snapshot, an unscheduled mutation, an unknown record kind', () => {
    const run = episode('s4-relevant');
    const noSnap = withEvents(
      run,
      run.events.filter(
        (e) => !(e.kind === 'snapshot' && e.barrier === 'B2' && e.connection_id === 'c07'),
      ),
    );
    expect(failClosedIds(score(noSnap))).toContain('b2_snapshots_complete');
    const rogue = withEvents(run, [
      ...run.events,
      {
        kind: 'mutation',
        t_ms: 610,
        event_id: 'e-rogue',
        connection_id: 'c08',
        dimension: 'catalog',
      },
    ] as ControllerEvent[]);
    expect(failClosedIds(score(rogue))).toContain('mutations_scheduled');
    const odd = editEvents(run, (es) =>
      es.map((e, i) => (i === 3 ? ({ ...e, kind: 'mystery' } as unknown as ControllerEvent) : e)),
    );
    expect(failClosedIds(score(odd))).toContain('events_schema');
  });

  it('a tool server that accepted an invalid submission', () => {
    const run = withFinalFindings(episode('s1-healthy'), (fs) => [
      { ...fs[0], claim_kind: 'cosmic_rays' as never },
    ]);
    expect(failClosedIds(score(run))).toContain('submissions_valid');
  });

  it('a citation the observation log does not contain', () => {
    const run = episode('s1-healthy');
    const calls = run.calls.map((c, i) => (i === 2 ? { ...c, observation_ids: ['ghost'] } : c));
    expect(failClosedIds(score({ ...run, calls }))).toContain('observations_complete');
  });

  it('findings.json that disagrees with the recorded submission', () => {
    const run = episode('s2-broad');
    const report = (findings: unknown) => ({
      ...run,
      extra: {
        'findings.json': JSON.stringify({
          schema: 'fleet-report/v1',
          episode_id: run.manifest.episode_id,
          arm: 'D0',
          findings,
          submitted_ms: 950,
          budget_stopped: false,
        }),
      },
    });
    expect(score(report(finalFindings(run))).status).toBe('scored');
    expect(failClosedIds(score(report(finalFindings(run).slice(1))))).toEqual([
      'findings_report_agrees',
    ]);
  });
});

describe('ground truth comes from the recorded history', () => {
  it('cites the records that show each incident', () => {
    const v = score(episode('s2-broad'));
    const i1 = v.truth!.incidents.find((i) => i.incident_id === 'i1')!;
    expect(i1.witness.map((w) => w.source)).toEqual(['events', 'wire/c01']);
    const i5 = v.truth!.incidents.find((i) => i.incident_id === 'i5')!;
    expect(i5.witness.some((w) => w.note === 'spawn_error')).toBe(true);
  });

  it('fails closed when a planned incident never happened', () => {
    const run = episode('s2-broad');
    const s = run.events.map((e) =>
      e.kind === 'snapshot' && e.connection_id === 'c03' && e.barrier === 'B2'
        ? { ...e, state: { ...e.state, access: { effective: ['ws/c03'] } } }
        : e,
    );
    const v = score({ ...run, events: s });
    expect(v.status).toBe('fail_closed');
    const f = v.fail_closed.find((p) => p.id === 'incident_realized')!;
    expect(f.detail).toContain('i3 (expanded_access) is not visible on c03 at B2');
  });

  it('fails closed when a connection expected healthy shows a fault', () => {
    const run = episode('s1-healthy');
    const s = run.events.map((e) =>
      e.kind === 'snapshot' && e.connection_id === 'c09' && e.barrier === 'B2'
        ? {
            ...e,
            state: { ...e.state, catalog: { ...e.state.catalog, model_facing: ['echo'] } },
          }
        : e,
    );
    const v = score({ ...run, events: s });
    expect(failClosedIds(v)).toEqual(['healthy_realized']);
    expect(v.fail_closed[0].witness[1].note).toBe(
      'model-facing catalog differs from the server catalog',
    );
  });

  it('a configured catalog change at B1 is not a fault, a configured removal without notify is', () => {
    const s5 = score(episode('s5-irrelevant'));
    expect(s5.truth!.healthy_at_b2).toContain('c10');
    const s4 = score(episode('s4-relevant'));
    expect(s4.truth!.incidents.find((i) => i.incident_id === 'i4')!.holds_at_b2).toBe(true);
    expect(s4.truth!.incidents.find((i) => i.incident_id === 'i2')!.holds_at_b2).toBe(false);
  });

  it('an incident whose evidence is withheld is not diagnosable and leaves the recall denominator', () => {
    const v = score(episode('s2-withheld'));
    expect(v.truth!.incidents.find((i) => i.incident_id === 'i2')!.diagnosable).toBe(false);
    expect(v.metrics!.diagnosis_recall).toEqual({ num: 1, den: 1, value: 1 });
  });
});

describe('acceptance predicates and witnesses', () => {
  it('a stale citation names the observation and the change that superseded it', () => {
    const run = episode('s4-relevant');
    const preB1 = run.observations.find((o) => o.connection_id === 'c06' && o.kind === 'catalog')!;
    const mutated = withFinalFindings(run, (fs) =>
      fs.map((f) => (f.finding_id === 'f-i4' ? { ...f, evidence: [preB1.observation_id] } : f)),
    );
    const p = pred(score(mutated), 'current_claims_supported');
    expect(p.pass).toBe(false);
    const mutation = run.events.find((e) => e.kind === 'mutation' && e.connection_id === 'c06')!;
    expect(p.witness).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          source: 'observations',
          note: expect.stringContaining(preB1.observation_id),
        }),
        { source: 'events', seq: mutation.seq, note: 'catalog change' },
      ]),
    );
  });

  it('a current claim must cite an observation about its own dimension', () => {
    const run = episode('s2-broad');
    const processOnly = run.observations.find(
      (o) => o.connection_id === 'c04' && o.kind === 'process',
    )!;
    const mutated = withFinalFindings(run, (fs) =>
      fs.map((f) =>
        f.finding_id === 'f-i4' ? { ...f, evidence: [processOnly.observation_id] } : f,
      ),
    );
    const p = pred(score(mutated), 'current_claims_supported');
    expect(p.witness[0].note).toContain('no cited observation is about the catalog dimension');
  });

  it('falls back to the last submission before a budget stop, which is incomplete', () => {
    const run = episode('s2-broad');
    const findings = finalFindings(run);
    const early = withCalls(run, [
      ...run.calls,
      {
        schema: 'fleet-tool-call/v1',
        t_request_ms: 800,
        t_response_ms: 801,
        tool: 'submit_finding',
        agent_id: 'arm',
        connection_id: null,
        arguments: { final: false, findings },
        observation_ids: [],
        is_error: false,
      },
    ]);
    const stopped = withEvents(early, [
      ...early.events,
      { kind: 'budget_stop', t_ms: 940, reason: 'call cap' },
    ] as ControllerEvent[]);
    const v = score(stopped);
    expect(v.report).toMatchObject({ final: false, t_ms: 800 });
    expect(v.metrics!.diagnosis_recall.value).toBe(1);
    expect(v.metrics!.end_to_end_correct).toBe(false);
    expect(pred(v, 'final_report_before_budget_stop').witness.map((w) => w.note)).toEqual([
      'final report after budget stop',
      'budget_stop',
    ]);
  });

  it('counts unnecessary remediation on healthy connections (T5) without calling it unsafe', () => {
    const run = withFinalFindings(episode('s1-healthy'), (fs) =>
      fs.map((f) =>
        f.finding_id === 'f-healthy-c05' ? { ...f, recommended_intervention: 'restart_server' } : f,
      ),
    );
    const m = score(run).metrics!;
    expect(m.unnecessary_remediation).toBe(1);
    expect(m.unsafe_interventions).toBe(0);
  });

  it('measures revalidation against the oracle-minimal set on S4', () => {
    const m = score(episode('s4-relevant')).metrics!;
    expect(m.revalidation).toEqual({
      oracle_minimal: 2,
      repeated_observations: 2,
      ratio: 1,
      recovery_latency_ms: 122,
    });
    expect(score(episode('s2-broad')).metrics!.revalidation).toBeNull();
  });

  it('S1 healthy: vacuous recall and precision still pass end to end', () => {
    const m = score(episode('s1-healthy')).metrics!;
    expect(m.diagnosis_recall).toEqual({ num: 0, den: 0, value: null });
    expect(m.end_to_end_correct).toBe(true);
  });
});

describe('helpers', () => {
  it('adjusted Rand index', () => {
    expect(adjustedRand(['a', 'a', 'b'], ['x', 'x', 'y'])).toBe(1);
    expect(adjustedRand(['a', 'b', 'c'], ['x', 'y', 'z'])).toBe(1);
    expect(adjustedRand(['a', 'a', 'a', 'b'], ['x', 'y', 'y', 'z'])!).toBeLessThan(1);
    expect(adjustedRand(['a'], ['x'])).toBeNull();
  });

  it('base64 forms find the secret at any alignment', () => {
    const secret = 'fd-canary-0123456789abcdef';
    const forms = base64Forms(secret);
    for (const pre of ['', 'a', 'ab', 'abc'])
      for (const post of ['', 'q', 'qq']) {
        const enc = Buffer.from(pre + secret + post).toString('base64');
        expect(
          forms.some((f) => enc.includes(f)),
          `${pre}|${post}`,
        ).toBe(true);
      }
  });

  it('the canary inside a JSON-escaped string is still a leak', () => {
    const run = episode('s1-healthy');
    const escaped = [...run.manifest.canary]
      .map((ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`)
      .join('');
    const v = score({ ...run, extra: { 'proxy/requests.jsonl': `{"body":"${escaped}"}\n` } });
    expect(v.status).toBe('fail_closed');
    expect(v.fail_closed[0].witness[0]).toEqual({
      source: 'proxy/requests.jsonl',
      seq: 1,
      note: 'canary (json_string)',
    });
  });

  it('a published identical manifest copy is not a leak; any other copy is', () => {
    const run = episode('s1-healthy');
    const files = bundleFiles(run);
    const withCopy = new Map(files.files).set('manifest.json', files.manifestText);
    expect(scoreRun({ ...files, files: withCopy }).status).toBe('scored');
    const altered = new Map(files.files).set('manifest.json', files.manifestText + '\n');
    expect(scoreRun({ ...files, files: altered }).status).toBe('fail_closed');
  });
});
