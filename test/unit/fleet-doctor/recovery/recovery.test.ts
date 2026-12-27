import { describe, expect, it } from 'vitest';
import {
  RecoveryEngine,
  createEvidenceHook,
  type Revalidator,
} from '../../../../packages/reliability-bench/src/fleetDoctor/recovery';
import type { FleetObservation } from '../../../../packages/reliability-bench/src/fleetDoctor';
import { channels, finding, notify, observation, spawn } from '../evidenceGraph/fixtures';

/** Two findings on c01 (catalog and access) and one on c02; a catalog change on c01. */
function scenario(engine: RecoveryEngine): void {
  for (const c of ['c01', 'c02']) {
    engine.ingest({ type: 'event', event: spawn(c, 0) });
    engine.ingest({
      type: 'event',
      event: channels(c, { catalog: 'notification', boundary: 'notification' }),
    });
  }
  const cat = observation({ id: 'cat', req: 10, tools: ['a'] });
  const acc = observation({
    id: 'acc',
    kind: 'access',
    req: 12,
    detail: { effective_scope: ['ws'] },
  });
  const other = observation({ id: 'other', conn: 'c02', req: 14, tools: ['z'] });
  for (const o of [cat, acc, other]) engine.ingest({ type: 'observation', observation: o });
  engine.ingest({ type: 'finding', finding: finding('f-cat', [cat]) });
  engine.ingest({ type: 'finding', finding: finding('f-acc', [acc]) });
  engine.ingest({ type: 'finding', finding: finding('f-other', [other]) });
  engine.ingest({
    type: 'finding',
    finding: finding('f-hist', [cat], { evaluation_scope: 'historical' }),
  });
  engine.ingest({
    type: 'finding',
    finding: finding('f-agent', [cat], { attribution_scope: 'agent' }),
  });
}

/** Re-runs a query with identical content, as the tool server's `revalidate` would. */
function rerun(engine: RecoveryEngine, log: string[]): Revalidator {
  let n = 0;
  return {
    revalidate: (id) => {
      log.push(id);
      const old = engine.graph.observation(id)!;
      n += 1;
      const fresh: FleetObservation = {
        ...old,
        observation_id: `r${n}`,
        agent_id: { status: 'known', value: 'watchdog', source: { layers: ['probe'], refs: [] } },
        monotonic_time: { request_ms: 100 + n, response_ms: 101 + n },
        dimension_revisions: {
          ...old.dimension_revisions,
          catalog_revision: { status: 'known', value: 1, source: { layers: ['probe'], refs: [] } },
        },
        dependencies: { declared: false, preconditions: [] },
      };
      return fresh;
    },
  };
}

describe('FD-12 recovery', () => {
  it('selective re-runs only the superseded evidence of current connection-level claims', () => {
    const engine = new RecoveryEngine('selective');
    scenario(engine);
    expect(engine.plan()).toEqual([]);
    engine.ingest({ type: 'event', event: notify('c01', 'catalog', 50) });
    expect(engine.plan()).toEqual([
      { observation_id: 'cat', reasons: ['superseded'], findings: ['f-cat'] },
    ]);
    const log: string[] = [];
    engine.recover(rerun(engine, log));
    expect(log).toEqual(['cat']);
    expect(engine.stats).toMatchObject({ revalidations: 1, early_cutoffs: 1, unserved: 0 });
    expect(engine.graph.findingState('f-cat')).toMatchObject({
      state: 'Current',
      early_cutoff: true,
    });
    expect(engine.graph.findingState('f-hist')?.state).toBe('Current');
    expect(engine.graph.findingState('f-agent')?.state).toBe('Superseded');
  });

  it('broad restart fires on the same signal and re-runs every current claim', () => {
    const engine = new RecoveryEngine('broad');
    scenario(engine);
    expect(engine.plan()).toEqual([]);
    engine.ingest({ type: 'event', event: notify('c01', 'catalog', 50) });
    expect(engine.plan().map((r) => r.observation_id)).toEqual(['acc', 'cat', 'other']);
    const log: string[] = [];
    engine.recover(rerun(engine, log));
    expect(log).toEqual(['acc', 'cat', 'other']);
    expect(engine.graph.findingState('f-cat')?.state).toBe('Current');
  });

  it('counts requests the revalidator cannot serve', async () => {
    const engine = new RecoveryEngine('selective');
    scenario(engine);
    engine.ingest({ type: 'event', event: notify('c01', 'catalog', 50) });
    await engine.recoverAsync({ revalidate: async () => null }, { maxRounds: 2 });
    expect(engine.stats).toMatchObject({ rounds: 2, revalidations: 0, unserved: 2 });
    expect(engine.graph.findingState('f-cat')?.state).toBe('Superseded');
  });
});

describe('FD-07 evidence hook', () => {
  it('records, renders history with states and notices, and routes revalidate through the engine', () => {
    const hook = createEvidenceHook('selective');
    hook.recordEvent(spawn('c01', 0));
    hook.recordEvent(channels('c01', { catalog: 'notification' }));
    const o = observation({ id: 'o', req: 10, tools: ['a'] });
    hook.recordObservation(o);
    expect(hook.recordFinding(finding('f', [o])).state).toBe('Current');
    const before = hook.history().notices.length;
    hook.recordEvent(notify('c01', 'catalog', 50));
    hook.setEvaluationContext({ stale_before_ms: 40 });

    const h = hook.history({ connection_id: 'c01', since_notice: before });
    expect(h.mode).toBe('selective');
    expect(h.observations.map((e) => [e.observation.observation_id, e.view.state])).toEqual([
      ['o', 'Superseded'],
    ]);
    expect(h.notices.map((n) => [n.finding_id, n.to])).toEqual([['f', 'Superseded']]);
    expect(hook.revalidationPlan().map((r) => r.observation_id)).toEqual(['o']);

    hook.recordObservation(
      observation({ id: 'r', req: 60, tools: ['a'], stamps: { catalog: 1 } }),
      'o',
    );
    expect(hook.engine.stats).toMatchObject({ revalidations: 1, early_cutoffs: 1 });
    expect(hook.history().findings[0]).toMatchObject({ state: 'Current', evidence: ['r'] });
    expect(hook.revalidationPlan()).toEqual([]);
    expect(hook.history({ connection_id: 'c99' }).observations).toEqual([]);
  });
});
