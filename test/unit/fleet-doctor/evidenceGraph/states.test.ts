import { afterEach, describe, expect, it } from 'vitest';
import {
  EvidenceGraph,
  fromProcessRecord,
  type ClaimChecker,
} from '../../../../packages/reliability-bench/src/fleetDoctor/evidenceGraph';
import { channels, finding, fleet, notify, observation, spawn } from './fixtures';

let graphs: EvidenceGraph[] = [];
function track(g: EvidenceGraph): EvidenceGraph {
  graphs.push(g);
  return g;
}

/** FD-G04 on every graph a test built: incremental views equal full recomputation and a replay. */
afterEach(() => {
  for (const g of graphs) {
    expect(g.differencesFromFullRecomputation()).toEqual([]);
    const replay = EvidenceGraph.fromLog(g.inputs, g.options);
    for (const f of g.findings()) {
      expect(replay.findingState(f.finding_id)).toEqual(g.findingState(f.finding_id));
    }
  }
  graphs = [];
});

describe('FD-11 evidence states', () => {
  it('fresh evidence is Current and supports a current claim', () => {
    const g = track(fleet());
    const o1 = observation({ id: 'o1', req: 10, tools: ['a'] });
    g.ingest({ type: 'observation', observation: o1 });
    g.ingest({ type: 'finding', finding: finding('f1', [o1]) });
    expect(g.observationState('o1')?.state).toBe('Current');
    expect(g.findingState('f1')).toMatchObject({ state: 'Current', verdict: 'supported' });
  });

  it('a later change supersedes current claims but never falsifies history', () => {
    const g = track(fleet());
    const o1 = observation({ id: 'o1', req: 10, tools: ['a'] });
    g.ingest({ type: 'observation', observation: o1 });
    g.ingest({ type: 'finding', finding: finding('now', [o1]) });
    g.ingest({
      type: 'finding',
      finding: finding('then', [o1], { evaluation_scope: 'historical' }),
    });
    const notices = g.ingest({ type: 'event', event: notify('c01', 'catalog', 50) });
    expect(g.observationState('o1')).toMatchObject({
      state: 'Superseded',
      reasons: ['superseded'],
    });
    expect(g.findingState('now')?.state).toBe('Superseded');
    expect(g.findingState('then')?.state).toBe('Current');
    expect(notices.map((n) => [n.finding_id, n.from, n.to])).toEqual([
      ['now', 'Current', 'Superseded'],
    ]);
    expect(g.observation('o1')).toEqual(o1);
  });

  it('a response that straddles a change is Indeterminate, never Current', () => {
    const g = track(fleet());
    g.ingest({ type: 'event', event: notify('c01', 'catalog', 50) });
    g.ingest({
      type: 'observation',
      observation: observation({ id: 'o2', req: 45, res: 60, tools: ['a'] }),
    });
    expect(g.observationState('o2')).toMatchObject({
      state: 'Indeterminate',
      reasons: ['transition'],
    });
  });

  it('accepts an event drained after an observation that overlaps it (late drain)', () => {
    const g = track(fleet());
    const o2 = observation({ id: 'o2', req: 45, res: 60, tools: ['a'] });
    g.ingest({ type: 'observation', observation: o2 });
    g.ingest({ type: 'finding', finding: finding('f', [o2]) });
    expect(g.findingState('f')?.state).toBe('Current');
    const notices = g.ingest({ type: 'event', event: notify('c01', 'catalog', 50) });
    expect(g.findingState('f')).toMatchObject({ state: 'Indeterminate', reasons: ['transition'] });
    expect(notices).toHaveLength(1);
  });

  it('a change on another connection or dimension invalidates nothing (S5)', () => {
    const g = track(fleet('c01', 'c02'));
    const o1 = observation({ id: 'o1', req: 10, tools: ['a'] });
    g.ingest({ type: 'observation', observation: o1 });
    g.ingest({ type: 'finding', finding: finding('f', [o1]) });
    expect(g.ingest({ type: 'event', event: notify('c02', 'catalog', 50) })).toEqual([]);
    expect(g.ingest({ type: 'event', event: notify('c01', 'boundary', 60) })).toEqual([]);
    expect(g.findingState('f')?.state).toBe('Current');
  });

  it('a duplicate notification is a no-op', () => {
    const g = track(fleet());
    g.ingest({
      type: 'observation',
      observation: observation({ id: 'o1', req: 10, tools: ['a'] }),
    });
    const e = notify('c01', 'catalog', 50);
    g.ingest({ type: 'event', event: e });
    const before = g.latestRevisions('c01');
    const recomputed = g.stats.observations_recomputed;
    expect(g.ingest({ type: 'event', event: e })).toEqual([]);
    expect(g.latestRevisions('c01')).toEqual(before);
    expect(g.stats.observations_recomputed).toBe(recomputed);
  });

  it('a restart that reuses a pid is a new instance; observations are placed by instance id', () => {
    const g = track(new EvidenceGraph());
    g.ingest({ type: 'event', event: spawn('c01', 0, '4242:a') });
    const old = observation({ id: 'old', req: 10, instance: '4242:a', tools: ['a'] });
    g.ingest({ type: 'observation', observation: old });
    g.ingest({ type: 'finding', finding: finding('f', [old]) });
    g.ingest({
      type: 'event',
      event: fromProcessRecord({
        seq: 7,
        t_ms: 100,
        connection_id: 'c01',
        server_instance_id: '4242:a',
        event: 'exited',
      }),
    });
    g.ingest({ type: 'event', event: spawn('c01', 103, '4242:b') });
    expect(g.findingState('f')?.state).toBe('Superseded');
    // Request stamped before the spawn record, response from the new instance.
    g.ingest({
      type: 'observation',
      observation: observation({
        id: 'new',
        req: 101,
        instance: '4242:b',
        tools: ['a'],
        stamps: { process: 2 },
      }),
    });
    expect(g.observationState('new')?.state).toBe('Current');
  });

  it('undeclared dependencies cover every dimension of the connection', () => {
    const g = track(fleet());
    g.ingest({
      type: 'observation',
      observation: observation({ id: 'u', req: 10, tools: ['a'], deps: null }),
    });
    g.ingest({ type: 'observation', observation: observation({ id: 'd', req: 10, tools: ['a'] }) });
    g.ingest({ type: 'event', event: notify('c01', 'boundary', 50) });
    expect(g.observationState('u')?.state).toBe('Superseded');
    expect(g.observationState('d')?.state).toBe('Current');
  });

  it('dropping a floor dependency from a declaration does not remove it', () => {
    const g = track(fleet());
    g.ingest({
      type: 'observation',
      observation: observation({ id: 'o', req: 10, tools: ['a'], deps: ['catalog'] }),
    });
    g.ingest({ type: 'event', event: spawn('c01', 50, 'c01#g2') });
    expect(g.observationState('o')?.state).toBe('Superseded');
  });

  it('unknown attribution: connection-level claims hold, per-agent claims are Indeterminate', () => {
    const g = track(fleet());
    const o = observation({ id: 'o', req: 10, tools: ['a'], agent: null });
    g.ingest({ type: 'observation', observation: o });
    g.ingest({ type: 'finding', finding: finding('conn', [o]) });
    g.ingest({ type: 'finding', finding: finding('agent', [o], { attribution_scope: 'agent' }) });
    expect(g.findingState('conn')?.state).toBe('Current');
    expect(g.findingState('agent')).toMatchObject({
      state: 'Indeterminate',
      reasons: ['unknown_attribution'],
    });
  });

  it('a missing frame keeps a claim Indeterminate until it arrives', () => {
    const g = track(fleet());
    const o = observation({ id: 'late', req: 10, tools: ['a'] });
    g.ingest({ type: 'finding', finding: finding('f', [o]) });
    expect(g.findingState('f')).toMatchObject({
      state: 'Indeterminate',
      reasons: ['missing_observation'],
    });
    g.ingest({ type: 'observation', observation: o });
    expect(g.findingState('f')?.state).toBe('Current');
  });

  it('a lost response is insufficient evidence', () => {
    const g = track(fleet());
    g.ingest({ type: 'observation', observation: observation({ id: 'o', req: 10, res: null }) });
    expect(g.observationState('o')).toMatchObject({
      state: 'Indeterminate',
      reasons: ['insufficient_evidence'],
    });
  });

  it('a recorder gap is a change on every dimension', () => {
    const g = track(fleet());
    g.ingest({ type: 'observation', observation: observation({ id: 'o', req: 10, tools: ['a'] }) });
    g.ingest({
      type: 'event',
      event: {
        kind: 'gap',
        event_id: 'wire/c01#g1:9',
        connection_id: 'c01',
        after_ms: 20,
        at_ms: 30,
      },
    });
    expect(g.observationState('o')?.state).toBe('Superseded');
  });

  it('without a change channel, evidence older than the B1 bound is unverified', () => {
    const g = track(new EvidenceGraph());
    g.ingest({ type: 'event', event: spawn('c01', 0) });
    g.ingest({
      type: 'observation',
      observation: observation({ id: 'old', req: 10, tools: ['a'] }),
    });
    g.ingest({
      type: 'observation',
      observation: observation({ id: 'new', req: 620, tools: ['a'] }),
    });
    g.ingest({ type: 'context', context: { stale_before_ms: 600 } });
    expect(g.observationState('old')).toMatchObject({
      state: 'Indeterminate',
      reasons: ['unverified_since_barrier'],
    });
    expect(g.observationState('new')?.state).toBe('Current');
  });

  it('content that changed without an announcement is an implicit change', () => {
    const g = track(new EvidenceGraph());
    g.ingest({ type: 'event', event: spawn('c01', 0) });
    g.ingest({ type: 'observation', observation: observation({ id: 'a', req: 10, tools: ['a'] }) });
    g.ingest({
      type: 'observation',
      observation: observation({ id: 'ab', req: 100, tools: ['a', 'b'] }),
    });
    g.ingest({
      type: 'observation',
      observation: observation({ id: 'ab2', req: 200, tools: ['a', 'b'] }),
    });
    expect(g.observationState('a')?.state).not.toBe('Current');
    expect(g.observationState('ab')?.state).not.toBe('Current');
    expect(g.observationState('ab2')?.state).toBe('Current');
  });

  it('a producer stamp above the attributed revision is Indeterminate until the event is drained', () => {
    const g = track(fleet());
    g.ingest({
      type: 'observation',
      observation: observation({ id: 'o', req: 60, tools: ['a'], stamps: { catalog: 2 } }),
    });
    expect(g.observationState('o')?.reasons).toEqual(['conflicting_revision']);
    g.ingest({ type: 'event', event: notify('c01', 'catalog', 50) });
    expect(g.observationState('o')?.state).toBe('Current');
  });

  it('a current claim must cite an observation about its own dimension', () => {
    const g = track(fleet());
    const cat = observation({ id: 'cat', req: 10, tools: ['a'] });
    const proc = observation({
      id: 'proc',
      kind: 'process',
      req: 12,
      detail: { alive: false },
      deps: ['process'],
    });
    g.ingest({ type: 'observation', observation: cat });
    g.ingest({ type: 'observation', observation: proc });
    const claim = { claim_kind: 'startup_failure' as const, claim: 'down' };
    g.ingest({ type: 'finding', finding: finding('uncited', [cat], claim) });
    g.ingest({ type: 'finding', finding: finding('cited', [cat, proc], claim) });
    g.ingest({
      type: 'finding',
      finding: finding('history', [cat], { ...claim, evaluation_scope: 'historical' }),
    });
    expect(g.findingState('uncited')).toMatchObject({
      state: 'Indeterminate',
      reasons: ['claim_dimension_uncited'],
    });
    expect(g.findingState('cited')?.state).toBe('Current');
    expect(g.findingState('history')?.state).toBe('Current');
  });

  it('revalidation: identical content cuts off early, changed content is re-derived', () => {
    const checker: ClaimChecker = (_f, obs) =>
      (obs[0].detail.tools as string[]).includes('b') ? 'contradicted' : 'supported';
    const g = track(new EvidenceGraph({ checker }));
    g.ingest({ type: 'event', event: spawn('c01', 0) });
    g.ingest({ type: 'event', event: channels('c01', { catalog: 'notification' }) });
    const o1 = observation({ id: 'o1', req: 10, tools: ['a'] });
    g.ingest({ type: 'observation', observation: o1 });
    g.ingest({ type: 'finding', finding: finding('now', [o1]) });
    g.ingest({
      type: 'finding',
      finding: finding('then', [o1], { evaluation_scope: 'historical' }),
    });

    g.ingest({ type: 'event', event: notify('c01', 'catalog', 50) });
    g.ingest({
      type: 'observation',
      observation: observation({ id: 'r1', req: 60, tools: ['a'], stamps: { catalog: 1 } }),
      revalidates: 'o1',
    });
    expect(g.findingState('now')).toMatchObject({
      state: 'Current',
      early_cutoff: true,
      evidence: ['r1'],
      original_evidence: ['o1'],
    });

    g.ingest({ type: 'event', event: notify('c01', 'catalog', 100) });
    g.ingest({
      type: 'observation',
      observation: observation({ id: 'r2', req: 110, tools: ['a', 'b'], stamps: { catalog: 2 } }),
      revalidates: 'r1',
    });
    expect(g.findingState('now')).toMatchObject({ state: 'Contradicted', evidence: ['r2'] });
    expect(g.findingState('then')).toMatchObject({ state: 'Current', evidence: ['o1'] });
    expect(g.observation('o1')).toEqual(o1);
  });
});
