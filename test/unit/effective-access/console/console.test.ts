import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  HTML_REL,
  LOOKCHECK_REL,
  MANIFEST_REL,
  OUTCOME_REL,
  REPRODUCE_REL,
  RESULTS_REL,
  buildConsole,
  changedInputs,
  checkConsole,
  compareResults,
  scanOutputs,
  storedManifest,
  writeConsole,
} from '../../../../packages/reliability-bench/src/effectiveAccess/console';
import {
  Evidence,
  SOURCES,
  sri,
} from '../../../../packages/reliability-bench/src/effectiveAccess/console/evidence';

const REPO = path.resolve(__dirname, '../../../..');
const COMMIT = '0123456789abcdef0123456789abcdef01234567';

const temps: string[] = [];
afterEach(() => {
  for (const dir of temps.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

/** A scratch repository holding copies of the required evidence. */
function scratch(extra: Record<string, string> = {}): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ea-p1-console-'));
  temps.push(dir);
  for (const spec of SOURCES.filter((s) => s.required)) {
    fs.mkdirSync(path.join(dir, path.dirname(spec.path)), { recursive: true });
    fs.copyFileSync(path.join(REPO, spec.path), path.join(dir, spec.path));
  }
  for (const [rel, content] of Object.entries(extra)) {
    fs.mkdirSync(path.join(dir, path.dirname(rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), content);
  }
  return dir;
}

function narrative(html: string): string {
  return html
    .slice(0, html.indexOf('id="appendix"'))
    .replace(/<script[\s\S]*?<\/script>/g, '')
    .replace(/<style[\s\S]*?<\/style>/g, '')
    .replace(/<pre[\s\S]*?<\/pre>/g, '')
    .replace(/<code>[\s\S]*?<\/code>/g, '')
    .replace(/<[^>]+>/g, ' ');
}

describe('effective-access investigation console', () => {
  const evidence = Evidence.load(REPO);
  const built = buildConsole(evidence, COMMIT, null);
  const html = built.outputs.get(HTML_REL)!;

  it('is a pure function of the evidence', () => {
    const again = buildConsole(Evidence.load(REPO), COMMIT, null);
    expect([...again.outputs.entries()]).toEqual([...built.outputs.entries()]);
  });

  it('leads with the finding, three host cards and the track and caveat line', () => {
    expect(html).toContain('MCP Watchdog <span>· Engineering investigation</span>');
    const hero = html.slice(html.indexOf('data-first-screen'), html.indexOf('id="finding"'));
    expect(hero).toMatch(
      /<h1>Same MCP server and directories, run from a folder containing both: /,
    );
    expect(hero.match(/<article class="card /g)).toHaveLength(3);
    expect(hero).toContain('data-caveat');
    expect(hero).toContain('Deterministic track');
    for (const section of ['finding', 'trace', 'root-cause', 'diagnostic', 'reproduce']) {
      expect(html).toContain(`data-section="${section}"`);
    }
    expect(html).toMatch(/<details class="appendix"><summary>Evidence ledger/);
  });

  it('keeps milestone ids out of the narrative', () => {
    expect(narrative(html)).not.toMatch(/\bea-[a-z]+\d|\bM0\d\d\b|work order/i);
  });

  it('makes no external requests and renders no secret values', () => {
    expect(html).not.toMatch(/<(script|link|img|iframe)[^>]+(src|href)="https?:/);
    expect(scanOutputs(built.outputs)).toEqual([]);
    for (const content of built.outputs.values()) {
      expect(content).not.toMatch(/sk-[A-Za-z0-9]{8,}|xox[bp]-|Bearer [A-Za-z0-9]/);
    }
  });

  it('replays the recorded frames with diagnosis before and after mitigation', () => {
    const before = built.model.captures.find((c) => c.id === 'gemini-before')!;
    const after = built.model.captures.find((c) => c.id === 'gemini-after')!;
    expect(before.headline).toMatch(/outside the declared policy/);
    expect(before.events.some((e) => e.status === 'violation')).toBe(true);
    expect(before.events.some((e) => e.status === 'boundary')).toBe(true);
    expect(after.headline).toMatch(/within the declared policy/);
    expect(after.events.some((e) => e.status === 'violation')).toBe(false);
    for (const capture of built.model.captures) {
      const times = capture.events.map((e) => e.atMs);
      expect(times).toEqual([...times].sort((a, b) => a - b));
      expect(capture.events.some((e) => e.source === 'recorder')).toBe(true);
      expect(capture.events.some((e) => e.source === 'scripted-model')).toBe(true);
    }
  });

  it('lists every download with its digest in the versioned manifest', () => {
    const manifest = JSON.parse(built.outputs.get(MANIFEST_REL)!) as {
      manifestVersion: number;
      sourcePermalink: string;
      outputs: Array<{ path: string; sri: string }>;
    };
    expect(manifest.manifestVersion).toBe(1);
    expect(manifest.sourcePermalink).toContain(`/tree/${COMMIT}/`);
    for (const o of manifest.outputs) {
      expect(built.outputs.get(o.path)).toBeDefined();
      expect(sri(built.outputs.get(o.path)!)).toBe(o.sri);
    }
    expect(manifest.outputs.map((o) => o.path)).toEqual(
      expect.arrayContaining([RESULTS_REL, expect.stringMatching(/packets\/gemini-before\.json$/)]),
    );
  });

  it('matches the committed console when the evidence is unchanged', () => {
    const stored = storedManifest(REPO);
    expect(stored).not.toBeNull();
    if (changedInputs(stored!, evidence.inputs()).length > 0) {
      // New evidence landed after the console was generated; the console gate reruns --write.
      return;
    }
    const check = checkConsole(REPO);
    expect(check.mismatches).toEqual([]);
    expect(check.status).toBe('current');
    const lookcheck = JSON.parse(fs.readFileSync(path.join(REPO, LOOKCHECK_REL), 'utf8')) as {
      htmlSri: string;
      viewport: string;
      guards: Array<{ id: string; passed: boolean }>;
    };
    expect(lookcheck.htmlSri).toBe(sri(fs.readFileSync(path.join(REPO, HTML_REL))));
    expect(lookcheck.viewport).toBe('1280x720');
    expect(lookcheck.guards.every((g) => g.passed)).toBe(true);
    const outcome = JSON.parse(fs.readFileSync(path.join(REPO, OUTCOME_REL), 'utf8')) as {
      outcome: string;
      layoutGuards: { passed: boolean };
    };
    expect(outcome.outcome).toBe('completed');
    expect(outcome.layoutGuards.passed).toBe(true);
  });

  it('detects an edited output and changed evidence', () => {
    const dir = scratch();
    writeConsole(dir, buildConsole(Evidence.load(dir), COMMIT, null));
    expect(checkConsole(dir).status).toBe('current');

    fs.appendFileSync(path.join(dir, HTML_REL), '<!-- edited -->');
    expect(checkConsole(dir).mismatches).toEqual([HTML_REL]);

    writeConsole(dir, buildConsole(Evidence.load(dir), COMMIT, null));
    const matrix = path.join(dir, 'reports/effective-access/x1/matrix.json');
    fs.writeFileSync(matrix, fs.readFileSync(matrix, 'utf8').replace(/\n$/, '\n\n'));
    const check = checkConsole(dir);
    expect(check.status).toBe('stale');
    expect(check.changedInputs).toEqual(['reports/effective-access/x1/matrix.json']);
  });

  it('records layout guards only for the HTML they measured', () => {
    const guards = [
      'h1_bottom_max_200',
      'host_cards_in_first_screen',
      'caveat_in_first_screen',
      'no_horizontal_scroll',
      'no_console_errors',
      'no_external_requests',
    ].map((id) => ({ id, passed: true, measured: {} }));
    const fresh = buildConsole(evidence, COMMIT, {
      htmlSri: sri(html),
      viewport: '1280x720',
      guards,
    });
    expect(JSON.parse(fresh.outputs.get(OUTCOME_REL)!).outcome).toBe('completed');
    const stale = buildConsole(evidence, COMMIT, {
      htmlSri: 'sha256-x',
      viewport: '1280x720',
      guards,
    });
    expect(JSON.parse(stale.outputs.get(OUTCOME_REL)!).outcome).toBe('inconclusive');
    const failed = buildConsole(evidence, COMMIT, {
      htmlSri: sri(html),
      viewport: '1280x720',
      guards: guards.map((g) => (g.id === 'h1_bottom_max_200' ? { ...g, passed: false } : g)),
    });
    expect(JSON.parse(failed.outputs.get(OUTCOME_REL)!).reason).toMatch(/h1_bottom_max_200/);
  });

  it('slots later results in without code changes', () => {
    expect(built.model.slots.every((s) => s.state === 'pending' || s.outcome !== null)).toBe(true);
    const dir = scratch({
      'reports/effective-access/x9/outcome.json': JSON.stringify({
        outcome: 'completed',
        reason: 'live models on the release task',
      }),
    });
    const withLive = buildConsole(Evidence.load(dir), COMMIT, null);
    const live = withLive.model.slots.find((s) => s.id === 'live')!;
    expect(live.state).toBe('recorded');
    expect(withLive.model.caveat).toContain('live-model track: completed');
    expect(withLive.outputs.get(HTML_REL)).toContain('live models on the release task');
    expect(withLive.model.inputs.map((i) => i.path)).toContain(
      'reports/effective-access/x9/outcome.json',
    );
  });

  it('scopes the host cards to the tuples they count', () => {
    expect(built.model.cardScope).toBe('server-filesystem 2.5.0 and 2.6.0, no --confine-roots');
    const hero = html.slice(html.indexOf('data-first-screen'), html.indexOf('id="finding"'));
    expect(hero.match(/<div class="scope">server-filesystem 2\.5\.0 and 2\.6\.0/g)).toHaveLength(3);
  });

  it('states the live-model track in plain words', () => {
    expect(built.model.caveat).toMatch(/live-model track: \d+\/\d+ decisions correct/);
    expect(built.model.caveat).not.toMatch(/hypothesis_refuted/);
    const live = built.model.slots.find((s) => s.id === 'live')!;
    expect(live.reason).toMatch(/^Gemini CLI .* decisions matched the ground truth/);
    expect(live.reason).not.toMatch(/\bP\d-/);
    const e4 = built.model.diagnostic.experiments.find((e) => e.id === 'E4')!;
    expect(e4.reason).toMatch(/no enforcement arm/);
    expect(e4.reason).not.toMatch(/downstream-task harness/);
  });

  it('reports classification coverage beside accuracy', () => {
    const ids = built.model.diagnostic.criteria.map((c) => c.id);
    expect(ids.indexOf('boundaryClassCoverage')).toBe(ids.indexOf('boundaryClassAccuracy') + 1);
    const coverage = built.model.diagnostic.criteria.find((c) => c.id === 'boundaryClassCoverage')!;
    expect(coverage.met).toBeNull();
    expect(coverage.observed).toMatch(/^0\.8273 \(2300 of 2780 classified; 480 indeterminate\)$/);
    expect(html).toContain(
      '<b>coverage 2300 of 2780 observations classified (82.7%)</b>, 480 indeterminate.',
    );
    expect(built.model.diagnostic.indeterminateWhere).toMatch(
      /^480 observations have an indeterminate boundary, all in the SDK reference sessions/,
    );
  });

  it('links the evidence and the reproduction script at separate commits', () => {
    const scriptCommit = 'fedcba9876543210fedcba9876543210fedcba98';
    const pinned = buildConsole(evidence, COMMIT, null, scriptCommit);
    const script = pinned.outputs.get(REPRODUCE_REL)!;
    const digest = createHash('sha256').update(script).digest('hex');
    const manifest = JSON.parse(pinned.outputs.get(MANIFEST_REL)!) as {
      reproduce: { sha256: string; commit: string | null; permalink: string | null };
    };
    expect(manifest.reproduce).toMatchObject({
      sha256: `sha256:${digest}`,
      commit: scriptCommit,
      permalink: `https://github.com/vaibhav11123/mcp-watchdog/blob/${scriptCommit}/${REPRODUCE_REL}`,
    });
    const page = pinned.outputs.get(HTML_REL)!;
    expect(page).toContain(`<code>sha256:${digest}</code>`);
    expect(page).toContain(`<b>Evidence at ${COMMIT.slice(0, 12)}</b>`);
    expect(page).toContain(`<b>Reproduction script at ${scriptCommit.slice(0, 12)}</b>`);
    const unpinned = JSON.parse(built.outputs.get(MANIFEST_REL)!) as typeof manifest;
    expect(unpinned.reproduce.commit).toBeNull();
    expect(html).not.toContain('Reproduction script at');
  });

  it('records the digest of the committed reproduce.sh', () => {
    const stored = storedManifest(REPO) as { reproduce: { sha256: string; commit: string } };
    const script = fs.readFileSync(path.join(REPO, REPRODUCE_REL));
    expect(stored.reproduce.sha256).toBe(
      `sha256:${createHash('sha256').update(script).digest('hex')}`,
    );
    expect(stored.reproduce.commit).toMatch(/^[0-9a-f]{40}$/);
  });

  it('fails closed on missing evidence', () => {
    const dir = scratch();
    fs.rmSync(path.join(dir, 'reports/effective-access/x5/detection.json'));
    expect(() => Evidence.load(dir)).toThrow(/missing evidence/);
  });

  it('compares a fresh run with the published results cell by cell', () => {
    const published = built.results;
    expect(compareResults(published, published).disagree).toEqual([]);
    const observed = JSON.parse(JSON.stringify(published)) as {
      cells: { matrix: Array<{ read: string }> };
    };
    observed.cells.matrix[0]!.read =
      observed.cells.matrix[0]!.read === 'denied' ? 'allowed' : 'denied';
    const comparison = compareResults(published, observed);
    expect(comparison.disagree).toHaveLength(1);
    expect(comparison.agree).toBeGreaterThan(100);
  });
});
