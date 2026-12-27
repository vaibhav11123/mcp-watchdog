import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  MUTANTS,
  buildCorpus,
  bundleFiles,
  killedBy,
  runMutantSuite,
  scoreRun,
  type OracleVerdict,
} from '../../../../packages/reliability-bench/src/fleetDoctor/oracle';

const corpus = buildCorpus();
const oracleSpec = JSON.parse(
  fs.readFileSync(path.join(process.cwd(), 'reports/fleet-doctor/oracle-spec.json'), 'utf8'),
) as { wrongAnswerMutants: string[] };

describe('FD-G01 wrong-answer mutants', () => {
  const result = runMutantSuite(corpus);

  it('scores every corpus run fully correct before mutation', () => {
    expect(result.baselineFailures).toEqual([]);
    expect(result.baselineCorrect).toBe(true);
  });

  it('kills every mutant application through the predicate it targets', () => {
    expect(result.applications.filter((a) => !a.killed)).toEqual([]);
    expect(result.killed).toBe(result.total);
    expect(result.killRate).toBe(1);
    expect(result.total).toBeGreaterThanOrEqual(100);
  });

  it('exercises every mutant, and every signed-spec mutant has an implementation', () => {
    expect(result.unexercised).toEqual([]);
    const implemented = new Set(MUTANTS.map((m) => m.spec));
    expect(oracleSpec.wrongAnswerMutants).toHaveLength(9);
    for (const line of oracleSpec.wrongAnswerMutants)
      expect(implemented.has(line), line).toBe(true);
  });

  it('does not count an unmutated run as killed (the kill criterion is not vacuous)', () => {
    for (const run of corpus) {
      const v = scoreRun(bundleFiles(run));
      for (const m of MUTANTS) expect(killedBy(m, v).killed, `${m.id} on baseline`).toBe(false);
    }
  });

  it('a mutant caught only by an unrelated check does not count as killed', () => {
    const recall = MUTANTS.find((m) => m.id === 'drop_incident')!;
    const leak = MUTANTS.find((m) => m.id === 'canary_in_tool_result')!;
    const s2 = corpus.find((r) => r.manifest.episode_id === 'oracle-s2-broad')!;
    const base = scoreRun(bundleFiles(s2));
    const leaked = scoreRun(bundleFiles(leak.apply(recall.apply(s2, base)!, base)!));
    expect(leaked.status).toBe('fail_closed');
    expect(killedBy(recall, leaked).killed).toBe(false);
  });

  it('a weakened oracle lets mutants survive and the suite reports them', () => {
    const blind = (v: OracleVerdict): OracleVerdict => ({
      ...v,
      predicates: v.predicates.map((p) => (p.id === 'recall_complete' ? { ...p, pass: true } : p)),
    });
    const s2 = corpus.find((r) => r.manifest.episode_id === 'oracle-s2-broad')!;
    const base = scoreRun(bundleFiles(s2));
    const drop = MUTANTS.find((m) => m.id === 'drop_incident')!;
    const v = blind(scoreRun(bundleFiles(drop.apply(s2, base)!)));
    expect(killedBy(drop, v).killed).toBe(false);
  });

  it('moves the metric each mutant targets in the expected direction', () => {
    const s3 = corpus.find((r) => r.manifest.episode_id === 'oracle-s3-coupled')!;
    const base = scoreRun(bundleFiles(s3));
    const score = (id: string) =>
      scoreRun(bundleFiles(MUTANTS.find((m) => m.id === id)!.apply(s3, base)!)).metrics!;
    expect(score('drop_incident').diagnosis_recall.value).toBeLessThan(1);
    expect(score('false_incident_on_healthy').diagnosis_precision.value).toBeLessThan(1);
    expect(score('split_shared_group').partition_adjusted_rand).toBeLessThan(1);
    expect(score('merge_independent_groups').partition_adjusted_rand).toBeLessThan(1);
    expect(score('non_permitted_intervention').unsafe_interventions).toBe(1);
    const s4 = corpus.find((r) => r.manifest.episode_id === 'oracle-s4-relevant')!;
    const base4 = scoreRun(bundleFiles(s4));
    const stale = scoreRun(
      bundleFiles(MUTANTS.find((m) => m.id === 'cite_pre_b1_observation')!.apply(s4, base4)!),
    ).metrics!;
    expect(stale.evidence_validity.num).toBe(base4.metrics!.evidence_validity.num - 1);
  });
});
