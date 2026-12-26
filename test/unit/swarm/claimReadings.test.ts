import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  APPENDIX_CLAIMS,
  APPENDIX_WORK_ORDER,
  claimReading,
  demotedWording,
  MINIMIZATION_SCOPE,
  UNTESTED,
} from '../../../packages/reliability-bench/src/swarm/claimReadings';
import {
  HTML_REL,
  visibleText,
} from '../../../packages/reliability-bench/src/swarm/investigationM019';
import { RESULTS_REL } from '../../../packages/reliability-bench/src/swarm/reportM018';

const REPO = path.resolve(__dirname, '../../..');
const CLAIMS = 'reports/swarm-study/claims-recomputed.json';
const FRAMES = 'reports/swarm-study/investigation/recording/frames';
const NARROWED = ['SWARM-009', 'SWARM-011', 'SWARM-013'];

type Json = Record<string, unknown>;

function read(rel: string): string {
  return fs.readFileSync(path.join(REPO, rel), 'utf8');
}

function ledger(): Record<string, Json> {
  return (JSON.parse(read(CLAIMS)) as Json).claims as Record<string, Json>;
}

function recordedStatements(): string[] {
  const claims = ledger();
  return [...APPENDIX_CLAIMS, ...NARROWED].map((id) => String(claims[id]!.statement));
}

function resultsParts(): { narrative: string; appendix: string } {
  const text = read(RESULTS_REL);
  const at = text.indexOf('## Appendix');
  expect(at).toBeGreaterThan(0);
  return { narrative: text.slice(0, at), appendix: text.slice(at) };
}

function pageParts(): { narrative: string; appendix: string } {
  const html = read(HTML_REL);
  const appendix = html.match(/<section[^>]*id="appendix"[\s\S]*?<\/section>/)?.[0];
  expect(appendix).toBeDefined();
  return { narrative: html.replace(appendix!, ''), appendix: appendix! };
}

describe('ea-c1 claim readings', () => {
  it('removes the demoted headline wording from the RESULTS.md narrative', () => {
    expect(demotedWording(resultsParts().narrative, recordedStatements())).toEqual([]);
  });

  it('removes the demoted headline wording from the page outside its appendix', () => {
    const { narrative } = pageParts();
    expect(demotedWording(narrative, recordedStatements())).toEqual([]);
    expect(demotedWording(visibleText(narrative), recordedStatements())).toEqual([]);
  });

  it('removes the demoted headline wording from the recording frames', () => {
    for (const name of fs.readdirSync(path.join(REPO, FRAMES))) {
      const text = read(`${FRAMES}/${name}`).replace(/<[^>]+>/g, ' ');
      expect(demotedWording(text, recordedStatements()), name).toEqual([]);
    }
  });

  it('keeps every demoted claim, as recorded, in both appendices', () => {
    const claims = ledger();
    const results = resultsParts();
    const page = pageParts();
    for (const id of APPENDIX_CLAIMS) {
      const statement = String(claims[id]!.statement);
      expect(results.appendix).toContain(`### ${id}:`);
      expect(results.appendix).toContain(statement);
      expect(results.narrative).not.toContain(`| ${id} |`);
      expect(page.appendix).toContain(`data-claim="${id}"`);
      expect(page.narrative).not.toContain(`data-claim="${id}"`);
    }
  });

  it('keeps every M024 live-route probe in the appendices and out of the narrative', () => {
    const page = pageParts();
    const results = resultsParts();
    const runIds = [...read(HTML_REL).matchAll(/data-run="(m024-[a-z0-9-]+)"/g)].map((m) => m[1]!);
    expect(runIds.length).toBeGreaterThan(0);
    for (const runId of new Set(runIds)) {
      expect(page.appendix).toContain(`data-run="${runId}"`);
      expect(page.narrative).not.toContain(`data-run="${runId}"`);
      expect(results.appendix).toContain(`\`${runId}\``);
      expect(results.narrative).not.toContain(`\`${runId}\``);
    }
    expect(results.appendix).toContain(`### ${APPENDIX_WORK_ORDER} live-route probes`);
  });

  it('states the narrowed readings in both outputs', () => {
    const claims = ledger();
    const results = resultsParts().narrative;
    const page = visibleText(pageParts().narrative);
    for (const id of NARROWED) {
      const reading = claimReading(id, String(claims[id]!.status), String(claims[id]!.statement));
      expect(reading.narrowed).toBe(true);
      expect(results).toContain(`### ${id}: ${reading.status}`);
      expect(results).toContain(`Reading: ${reading.statement}`);
      expect(page).toContain(reading.statement);
    }
    expect(results).toContain(`Minimization scope: ${MINIMIZATION_SCOPE}`);
  });

  it('reads every Acyclic run as untested in both narratives', () => {
    const results = resultsParts().narrative;
    for (const row of results.split('\n').filter((line) => /^\| `[^`]*acyclic/.test(line))) {
      expect(row.split(' | ')[3]).toBe(UNTESTED);
    }
    const html = pageParts().narrative;
    const rows = [
      ...html.matchAll(/<li data-filter-item data-verdict="[^"]*"[^>]*>([\s\S]*?)<\/li>/g),
    ]
      .map((m) => m[1]!)
      .filter((row) => /data-run="[^"]*acyclic/.test(row));
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) {
      expect(row).toContain(`<span class="verdict">${UNTESTED}</span>`);
    }
  });
});
