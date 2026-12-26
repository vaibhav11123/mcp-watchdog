import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { assertWitness } from '../../../packages/reliability-bench/src/swarm/packet';
import {
  checkM018,
  citedTokens,
  FIGURES_REL,
  LEAK_WITNESS_REL,
  M018_GENERATOR,
  RESULTS_REL,
  SUMMARY_REL,
  VIEWS_REL,
} from '../../../packages/reliability-bench/src/swarm/reportM018';
import { main as swarmReportMain } from '../../../scripts/swarm-report';
import { loadDefaultInput } from '../../../scripts/swarm-verify';

const REPO = path.resolve(__dirname, '../../..');
const COPIED = ['reports/swarm-study', 'reproductions/swarm-study', 'docs/engineering/swarm-study'];
const CLAIMS = 'reports/swarm-study/claims-recomputed.json';

let root = '';

function check(): string[] {
  return checkM018(root, loadDefaultInput);
}

function withText(rel: string, change: (text: string) => string, run: () => void): void {
  const abs = path.join(root, rel);
  const original = fs.readFileSync(abs, 'utf8');
  try {
    fs.writeFileSync(abs, change(original));
    run();
  } finally {
    fs.writeFileSync(abs, original);
  }
}

function readJson(rel: string): Record<string, unknown> {
  return JSON.parse(fs.readFileSync(path.join(root, rel), 'utf8')) as Record<string, unknown>;
}

beforeAll(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'm018-'));
  for (const rel of COPIED) {
    fs.cpSync(path.join(REPO, rel), path.join(root, rel), { recursive: true });
  }
});

afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe('M018 report generator', () => {
  it('regenerates the stored report, figures, views, and witness byte for byte', () => {
    const files = check();
    expect(files).toContain(RESULTS_REL);
    expect(files).toContain(SUMMARY_REL);
    expect(files).toContain(LEAK_WITNESS_REL);
    expect(files.filter((rel) => rel.startsWith(`${FIGURES_REL}/`)).length).toBeGreaterThan(0);
    expect(files.filter((rel) => rel.startsWith(`${VIEWS_REL}/`)).length).toBeGreaterThan(0);
    expect(swarmReportMain([], root)).toBe(0);
  });

  it('cites only verified run ids', () => {
    const summary = readJson(SUMMARY_REL);
    expect(summary.generator).toBe(M018_GENERATOR);
    expect(summary.citedRunIdsVerified).toBe(true);
    const verified = new Set(summary.verifiedRunIds as string[]);
    const markdown = fs.readFileSync(path.join(root, RESULTS_REL), 'utf8');
    for (const runId of citedTokens(markdown)) {
      expect(verified.has(runId)).toBe(true);
    }
    for (const runId of summary.citedRunIds as string[]) {
      expect(verified.has(runId)).toBe(true);
    }
  });

  it('takes claim statuses from the recomputed ledger, including non-supported ones', () => {
    const claims = readJson(CLAIMS).claims as Record<string, Record<string, unknown>>;
    const summary = readJson(SUMMARY_REL).claims as Record<string, Record<string, unknown>>;
    expect(Object.keys(summary).sort()).toEqual(Object.keys(claims).sort());
    for (const [id, claim] of Object.entries(claims)) {
      expect(summary[id]!.status).toBe(claim.status);
    }
    const markdown = fs.readFileSync(path.join(root, RESULTS_REL), 'utf8');
    for (const word of ['inconclusive', 'unmeasured', 'not supported', 'rejected', 'weakened']) {
      expect(markdown).toContain(word);
    }
    expect(markdown).toContain('unproven');
  });

  it('writes a witness that meets the packet witness contract', () => {
    const witness = readJson(LEAK_WITNESS_REL);
    expect(() => assertWitness(witness)).not.toThrow();
  });

  it('rejects an unverified run id added to the report', () => {
    withText(
      RESULTS_REL,
      (text) => `${text}\n- Cited runs: \`invb-claude-9999999999999\`.\n`,
      () => {
        expect(check).toThrow(/does not regenerate/);
        expect(swarmReportMain([], root)).toBe(1);
      },
    );
  });

  it('rejects an unverified run id added to the summary', () => {
    withText(
      SUMMARY_REL,
      (text) => text.replace('"citedRunIds": [', '"citedRunIds": [\n    "m014-not-a-run",'),
      () => expect(check).toThrow(/does not regenerate/),
    );
  });

  it('rejects a figure the generator did not produce', () => {
    const stray = path.join(root, FIGURES_REL, 'extra.svg');
    fs.writeFileSync(stray, '<svg/>');
    try {
      expect(check).toThrow(/not produced by the generator/);
    } finally {
      fs.rmSync(stray);
    }
  });

  it('rejects a claim status promoted in the recomputed ledger', () => {
    withText(
      CLAIMS,
      (text) => {
        const value = JSON.parse(text) as { claims: Record<string, Record<string, unknown>> };
        value.claims['SWARM-010']!.status = 'supported';
        return JSON.stringify(value, null, 2);
      },
      () => expect(check).toThrow(),
    );
  });

  it('rejects a missing generated file', () => {
    const abs = path.join(root, LEAK_WITNESS_REL);
    const original = fs.readFileSync(abs, 'utf8');
    fs.rmSync(abs);
    try {
      expect(check).toThrow(/missing generated file/);
    } finally {
      fs.writeFileSync(abs, original);
    }
  });

  it('extracts run-id tokens only', () => {
    expect(citedTokens('`invc-claude` `npm run swarm:report` `SWARM-001` `m014-replay`')).toEqual([
      'invc-claude',
      'm014-replay',
    ]);
  });
});
