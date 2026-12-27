import {
  buildFixture,
  type ScenarioId,
  type Service,
  type UnitFixture,
} from '../../../../packages/reliability-bench/src/effectiveAccess/s1/workload';

/** Deterministic hex source: distinct values, so every canary and id is unique. */
export function counterRand(prefix = 'a'): () => string {
  let n = 0;
  return () => {
    n += 1;
    return `${prefix}${n.toString(16).padStart(11, '0')}`;
  };
}

export function fixtureOf(scenario: ScenarioId, focus: Service): UnitFixture {
  return buildFixture(scenario, focus, counterRand());
}
