import { afterEach, describe, expect, it } from 'vitest';
import {
  EvidenceGraph,
  type AttributionPolicy,
} from '../../../../packages/reliability-bench/src/fleetDoctor/evidenceGraph';
import { RecoveryEngine } from '../../../../packages/reliability-bench/src/fleetDoctor/recovery';
import { finding, observation, spawn } from './fixtures';

let graphs: EvidenceGraph[] = [];
function track(g: EvidenceGraph): EvidenceGraph {
  graphs.push(g);
  return g;
}

/** FD-G04 under every policy: incremental views equal full recomputation and a replay. */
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

/** Connection `c01` with no catalog or boundary change channel (the default). */
function graph(attribution?: AttributionPolicy): EvidenceGraph {
  const g = track(new EvidenceGraph(attribution ? { attribution } : {}));
  g.ingest({ type: 'event', event: spawn('c01', 0) });
  return g;
}

const BARRIER = { type: 'context' as const, context: { stale_before_ms: 600 } };

describe('attribution policies under evaluation', () => {
  it('kind_floor: an undeclared process observation no longer depends on the catalog', () => {
    for (const [policy, state] of [
      [undefined, 'Indeterminate'],
      [{ undeclared: 'kind_floor' }, 'Current'],
    ] as const) {
      const g = graph(policy);
      g.ingest({
        type: 'observation',
        observation: observation({ id: 'p', kind: 'process', req: 10, deps: null }),
      });
      g.ingest(BARRIER);
      expect(g.observationState('p')?.state).toBe(state);
    }
  });

  it('key_complete: a post-barrier reading with the same catalog verifies a catalog observation', () => {
    const g = graph({ barrier: 'key_complete' });
    g.ingest({
      type: 'observation',
      observation: observation({ id: 'old', req: 10, tools: ['a'] }),
    });
    g.ingest(BARRIER);
    expect(g.observationState('old')?.reasons).toEqual(['unverified_since_barrier']);
    g.ingest({
      type: 'observation',
      observation: observation({ id: 'new', req: 620, tools: ['a'] }),
    });
    expect(g.observationState('old')?.state).toBe('Current');
  });

  it('key_complete: a different catalog after the barrier never verifies', () => {
    const g = graph({ barrier: 'key_complete' });
    g.ingest({
      type: 'observation',
      observation: observation({ id: 'old', req: 10, tools: ['a'] }),
    });
    g.ingest(BARRIER);
    g.ingest({
      type: 'observation',
      observation: observation({ id: 'new', req: 620, tools: ['a', 'b'] }),
    });
    expect(g.observationState('old')?.state).not.toBe('Current');
  });

  it('key_complete leaves a probe unverified; dimension_key verifies it by the fingerprint', () => {
    for (const [barrier, state] of [
      ['key_complete', 'Indeterminate'],
      ['dimension_key', 'Current'],
    ] as const) {
      const g = graph({ barrier });
      g.ingest({
        type: 'observation',
        observation: observation({ id: 'c', req: 10, tools: ['a'] }),
      });
      g.ingest({
        type: 'observation',
        observation: observation({
          id: 'probe',
          kind: 'probe',
          req: 20,
          detail: { tool: 'a', ok: true, behaviour: 1 },
        }),
      });
      g.ingest(BARRIER);
      g.ingest({
        type: 'observation',
        observation: observation({ id: 'new', req: 620, tools: ['a'] }),
      });
      expect(g.observationState('probe')?.state).toBe(state);
    }
  });

  it('selective recovery re-runs one reading per connection and dimension, then defers the rest', () => {
    const engine = new RecoveryEngine('selective', { attribution: { barrier: 'key_complete' } });
    track(engine.graph);
    engine.ingest({ type: 'event', event: spawn('c01', 0) });
    const cites = ['o1', 'o2', 'o3'].map((id, i) =>
      observation({ id, req: 10 + i * 10, tools: ['a'] }),
    );
    for (const o of cites) engine.ingest({ type: 'observation', observation: o });
    cites.forEach((o, i) => engine.ingest({ type: 'finding', finding: finding(`f${i}`, [o]) }));
    engine.ingest(BARRIER);
    expect(engine.plan().map((r) => r.observation_id)).toEqual(['o1']);
    let t = 700;
    engine.recover({
      revalidate: (id) => {
        t += 10;
        return observation({ id: `${id}/r`, req: t, tools: ['a'], agent: 'watchdog' });
      },
    });
    expect(engine.stats.revalidations).toBe(1);
    for (const i of [0, 1, 2]) expect(engine.graph.findingState(`f${i}`)?.state).toBe('Current');
  });

  it('without a policy, the plan re-runs every unverified observation', () => {
    const engine = new RecoveryEngine('selective');
    track(engine.graph);
    engine.ingest({ type: 'event', event: spawn('c01', 0) });
    const cites = ['o1', 'o2'].map((id, i) => observation({ id, req: 10 + i * 10, tools: ['a'] }));
    for (const o of cites) engine.ingest({ type: 'observation', observation: o });
    cites.forEach((o, i) => engine.ingest({ type: 'finding', finding: finding(`f${i}`, [o]) }));
    engine.ingest(BARRIER);
    expect(engine.plan().map((r) => r.observation_id)).toEqual(['o1', 'o2']);
  });
});
