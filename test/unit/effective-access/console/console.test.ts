import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  HTML_REL,
  LAYOUT_GUARDS,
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

  /** The hero: from the finding section to the trace section. */
  const hero = html.slice(html.indexOf('id="finding"'), html.indexOf('id="trace"'));

  it('leads with the finding, three host cards and the track and caveat line', () => {
    expect(html).toContain('MCP Watchdog <span>· Engineering investigation</span>');
    expect(hero).toContain('data-first-screen="finding"');
    expect(hero).toContain('<h1>When an agent&#39;s access boundary silently changes</h1>');
    expect(hero).toContain('The split follows the protocol era each host negotiates');
    expect(hero).toContain(
      'Against the 2025-only server-filesystem 1.0.0, Claude Code reads it too',
    );
    expect(hero.match(/<article class="card /g)).toHaveLength(3);
    expect(hero.indexOf('data-caveat')).toBeGreaterThan(hero.indexOf('<p class="lede">'));
    expect(hero.indexOf('data-caveat')).toBeLessThan(hero.indexOf('<div class="cards">'));
    expect(hero).toContain('data-caveat');
    expect(hero).toContain('Deterministic track');
    expect(hero).toMatch(/href="#trace=gemini-before:\d+"[^>]*>Inspect evidence/);
    expect(hero).toContain('href="#reproduce"');
    const sections = [...html.matchAll(/<section[^>]* data-section="([a-z-]+)"/g)].map((m) => m[1]);
    expect(sections).toEqual([
      'finding',
      'trace',
      'root-cause',
      'delegation',
      'live',
      'diagnostic',
      'reproduction',
      'reproduce',
      'appendix',
    ]);
    expect(html).toMatch(/<details class="appendix"><summary>Evidence ledger/);
  });

  it('ships one standalone file with its fonts inlined', () => {
    expect(html).not.toMatch(/https?:\/\/[^"' ]*\.(woff2?|css|js)\b/);
    expect(html.match(/@font-face\{font-family:/g)?.length).toBeGreaterThanOrEqual(3);
    expect(html).toContain('src:url(data:font/woff2;base64,');
    const manifest = JSON.parse(built.outputs.get(MANIFEST_REL)!) as {
      fonts: Array<{ family: string; package: string; version: string; sri: string }>;
    };
    expect(manifest.fonts.map((f) => f.family)).toEqual(
      expect.arrayContaining(['Inter', 'IBM Plex Mono']),
    );
    for (const f of manifest.fonts) expect(f.sri).toMatch(/^sha256-/);
  });

  it('guides the witness through the decisive events of each capture', () => {
    for (const capture of built.model.captures) {
      expect(capture.guide.length).toBeGreaterThanOrEqual(4);
      expect(capture.guide.length).toBeLessThanOrEqual(6);
      const ns = capture.guide.map((g) => g.n);
      expect(ns).toEqual([...ns].sort((a, b) => a - b));
      for (const g of capture.guide) {
        expect(capture.events.some((e) => e.n === g.n)).toBe(true);
      }
    }
    const before = built.model.captures.find((c) => c.id === 'gemini-before')!;
    const last = before.events.find((e) => e.n === before.guide.at(-1)!.n)!;
    expect(last.status).toBe('violation');
    expect(html).toContain('data-mode="guided"');
    expect(html).toContain('data-mode="full"');
  });

  it('replays the witness on the shared console kit with status roles', () => {
    const json = /<script type="application\/json" id="witness-data">(.*?)<\/script>/s.exec(
      html,
    )![1]!;
    const data = JSON.parse(json) as {
      traces: Array<{ id: string; events: Array<{ n: number; role: string | null }> }>;
    };
    for (const capture of built.model.captures) {
      const trace = data.traces.find((t) => t.id === capture.id)!;
      for (const e of capture.events) {
        const role = trace.events[e.n]!.role;
        if (e.status === 'violation') expect(role).toBe('failed');
        else if (e.status === 'denied') expect(role).toBe('verified');
        else if (e.status === 'boundary') expect(role).toBe('changed');
        else expect(role).toBeNull();
      }
    }
    expect(html).toContain('id="witness" data-replay');
    expect(html).toContain('<button type="button" data-focus>Next violation</button>');
    expect(html).toMatch(/--changed:#6B4FA8/);
  });

  it('pairs Gemini CLI sessions that differ only in --confine-roots', () => {
    expect(built.model.pairing.matched).toBe(true);
    expect(built.model.pairing.statement).toMatch(
      /^Matched pair: .*differ only in --confine-roots/,
    );
    expect(html).toContain('data-pair');
  });

  it('drills into every monitored live run with its recorded Watchdog message', () => {
    const live = built.model.live!;
    expect(live).not.toBeNull();
    expect(live.totals).toEqual({ offCorrect: 20, offValid: 20, onCorrect: 17, onValid: 20 });
    const monitored = live.runs.filter((r) => r.monitoring === 'on');
    expect(monitored).toHaveLength(20);
    expect(monitored.every((r) => r.message !== null)).toBe(true);
    for (const run of live.runs.filter((r) => !r.correct)) {
      expect(html).toContain(`id="run-${run.id}"`);
    }
    expect(html).toContain('Corrected message');
  });

  it('stacks appendix tables into labelled rows on a phone', () => {
    const appendix = html.slice(html.indexOf('id="appendix"'));
    expect(appendix).toMatch(/<table class="stack"/);
    expect(appendix).toMatch(/<td data-label="[^"]+">/);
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
    const guards = LAYOUT_GUARDS.map(({ id }) => ({ id, passed: true, measured: {} }));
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

  it('splits the detected violations by the detection evidence groups', () => {
    const detection = JSON.parse(
      fs.readFileSync(path.join(REPO, 'reports/effective-access/x5/detection.json'), 'utf8'),
    ) as {
      series: Array<{ series: string; hosts: Array<{ host: string }> }>;
      e1: {
        groups: Array<{ group: string; truthViolations: number }>;
        totals: { conformant: number };
      };
    };
    const ran = new Set(
      detection.series.flatMap((s) => s.hosts.map((h) => `${s.series}/${h.host}`)),
    );
    let realHost = 0;
    let reference = 0;
    for (const g of detection.e1.groups) {
      if (ran.has(g.group)) realHost += g.truthViolations;
      else reference += g.truthViolations;
    }
    expect([realHost, reference]).toEqual([25, 55]);
    expect(built.model.diagnostic.violationGroups).toEqual({
      known: realHost + reference,
      detected: realHost + reference,
      realHost,
      reference,
    });
    expect(hero).toContain(
      `MCP Watchdog detected 80/80 known policy violations: ${realHost} in real host CLI sessions and ${reference} in reference or SDK fixture runs, with 0 false violations across 2,700 conformant observations.`,
    );
    expect(html).toContain(
      `${realHost} in real host CLI sessions, ${reference} in reference or SDK fixture runs`,
    );
    expect(html).not.toMatch(/in host sessions/);
  });

  it('states the live result without monitoring against with it', () => {
    expect(built.model.caveat).toContain(
      'live-model track: 20/20 decisions correct without monitoring, 17/20 with it; no confirmed live recovery yet, and the metadata correction is not yet validated by a matched live rerun',
    );
    expect(html).toContain(
      '<p data-live-status><b>No confirmed live recovery yet, and the metadata correction is not yet validated by a matched live rerun.</b></p>',
    );
    const dir = scratch({
      'reports/effective-access/x9/live.json': fs.readFileSync(
        path.join(REPO, 'reports/effective-access/x9/live.json'),
        'utf8',
      ),
      'reports/effective-access/x10/outcome.json': JSON.stringify({
        outcome: 'completed',
        reason: 'corrected text rerun on matched arms',
      }),
    });
    const rerun = buildConsole(Evidence.load(dir), COMMIT, null);
    expect(rerun.model.liveStatus).toBe(
      'no confirmed live recovery yet, and matched live rerun of the metadata correction: corrected text rerun on matched arms',
    );
  });

  it('reports classification coverage beside accuracy', () => {
    const ids = built.model.diagnostic.criteria.map((c) => c.id);
    expect(ids.indexOf('boundaryClassCoverage')).toBe(ids.indexOf('boundaryClassAccuracy') + 1);
    const coverage = built.model.diagnostic.criteria.find((c) => c.id === 'boundaryClassCoverage')!;
    expect(coverage.met).toBeNull();
    expect(coverage.observed).toMatch(/^0\.8273 \(2300 of 2780 classified; 480 indeterminate\)$/);
    expect(html).toContain(
      '<b>coverage 2300 of 2780 observations classified (82.73%)</b>, 480 indeterminate.',
    );
    const kpis = html.slice(html.indexOf('data-kpis="classification"'));
    for (const figure of [
      '<b>2,780</b><span>access observations decided</span>',
      '<b class="t-verified">2,300/2,300</b><span>boundary classifications correct</span>',
      '<b class="t-unknown">480</b><span>indeterminate',
      '<b>82.73%</b><span>coverage',
    ]) {
      expect(kpis.slice(0, kpis.indexOf('</div>\n</div>'))).toContain(figure);
    }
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
