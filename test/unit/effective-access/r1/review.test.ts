import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const REPO = path.resolve(__dirname, '../../../..');
const OUTCOME = 'reports/effective-access/r1/outcome.json';

/** Plan step 27 topics; the adversarial-review quality gate fails closed if one is missing. */
const PLAN_TOPICS = [
  'two-terminals',
  'upstream-3133-5395',
  'protocol-era',
  'cwd-placement',
  'observer-effect',
  'experimental-unit',
  'version-drift',
  'documented-vs-violation',
  'track-confusion',
];

interface ClaimCheck {
  path: string;
  contains: string;
}

interface Objection {
  id: string;
  topic: string;
  claim: string;
  objection: string;
  material: boolean;
  verdict: string;
  evidence: string[];
  resolution: { kind: string; files?: string[]; claimChecks: ClaimCheck[] };
}

interface Review {
  workOrder: string;
  outcome: string;
  report: string;
  claims: Array<{ id: string }>;
  topics: string[];
  objections: Objection[];
  summary: { objections: number; material: number; resolved: number; notMaterial: number };
}

const review = JSON.parse(fs.readFileSync(path.join(REPO, OUTCOME), 'utf8')) as Review;

function read(rel: string): string {
  return fs.readFileSync(path.join(REPO, rel), 'utf8');
}

describe('ea-r1 adversarial review', () => {
  it('covers every plan topic with at least one objection', () => {
    expect([...review.topics].sort()).toEqual([...PLAN_TOPICS].sort());
    for (const topic of PLAN_TOPICS) {
      expect(review.objections.some((o) => o.topic === topic)).toBe(true);
    }
    expect(fs.existsSync(path.join(REPO, review.report))).toBe(true);
  });

  it('maps each objection to a claim and gives every material one a resolution', () => {
    const claimIds = new Set(review.claims.map((c) => c.id));
    const ids = review.objections.map((o) => o.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const o of review.objections) {
      expect(claimIds.has(o.claim)).toBe(true);
      expect(o.evidence.length).toBeGreaterThan(0);
      expect(o.resolution.claimChecks.length).toBeGreaterThan(0);
      if (o.material) {
        expect(['fix', 'narrowed_claim']).toContain(o.resolution.kind);
        expect(o.resolution.files?.length ?? 0).toBeGreaterThan(0);
      }
    }
    const material = review.objections.filter((o) => o.material).length;
    expect(review.summary).toEqual({
      objections: review.objections.length,
      material,
      resolved: material,
      notMaterial: review.objections.length - material,
    });
  });

  it('finds every resolution in the committed files', () => {
    for (const o of review.objections) {
      for (const file of o.resolution.files ?? []) {
        expect(fs.existsSync(path.join(REPO, file)), `${o.id}: ${file}`).toBe(true);
      }
      for (const check of o.resolution.claimChecks) {
        expect(read(check.path), `${o.id}: ${check.path}`).toContain(check.contains);
      }
    }
  });
});
