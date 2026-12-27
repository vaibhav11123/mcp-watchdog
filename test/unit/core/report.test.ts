import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { diagnoseRun } from '../../../packages/core/src/access/diagnostic';
import {
  REPORT_CSP,
  REPORT_FILES,
  ReportRedactionError,
  buildReport,
  checkReport,
  recordedThroughCatalogGuard,
  reportFromDiagnosis,
  writeReport,
  type ReportInput,
  type ReportProfile,
} from '../../../packages/core/src/report';
import { SessionLog } from '../effective-access/evidence/sessionLog';

const GITHUB_TOKEN = `ghp_${'Q7w8E9r0T1'.repeat(4)}`;
/** Assembled at runtime so the repository secret scan does not flag these fixtures. */
const API_KEY = `${'sk-'}proj-abcdefghij1234567890KLMN`;
const HOME = '/home/alice';
const HOST = 'devbox-4417a';
const SESSION_UUID = '3f2b8c1e-9a4d-4e6f-8b7a-1c2d3e4f5a6b';

const CONFIG = {
  attribution: { agent_id: 'child-b', parent_agent_id: 'parent' },
  policy: { policy_id: 'P-PAIR', role: 'B', declared: { allow: ['/w/b', '/w/shared'] } },
};

function recording(extraStderr?: string): SessionLog {
  const log = new SessionLog({
    args: ['server-filesystem', '/w/b', '/w/shared', `--api-key=${API_KEY}`],
    envNames: ['GITHUB_TOKEN'],
  })
    .startup(['/w/b', '/w/shared'])
    .initialize({ roots: false })
    .call(1, 'read_text_file', { path: '/w/b/marker.txt' }, `marker-b from ${HOME}/notes`)
    .call(2, 'read_text_file', { path: '/w/a/marker.txt' }, 'sibling marker-a')
    .stderr(`debug: auth with Bearer ${GITHUB_TOKEN} on ${HOST} session ${SESSION_UUID}`);
  if (extraStderr) log.stderr(extraStderr);
  return log.end();
}

function input(): ReportInput {
  const records = recording().records();
  const diagnosis = diagnoseRun([{ label: 'filesystem', ...CONFIG, records }]);
  return reportFromDiagnosis(diagnosis, [{ label: 'filesystem', records }], {
    created_at: '2026-12-27T12:34:56.789Z',
    generator: { name: 'mcp-watchdog', version: '0.0.0-test', commit: 'abc1234' },
    platform: { platform: 'linux', arch: 'x64', node: 'v22.0.0' },
    commands: ['mcp-watchdog investigate --log filesystem.jsonl --config filesystem.config.json'],
  });
}

const CONTEXT = { homeDirs: [HOME], hostnames: [HOST] };

function allText(files: Record<string, string>, manifest: string): string {
  return [...Object.values(files), manifest].join('\n');
}

describe('watchdog-report/v1 from an offline diagnosis', () => {
  it('names the outside-policy read as failing, with its evidence', () => {
    const built = buildReport(input(), { profile: 'local' });
    const summary = JSON.parse(built.files['summary.json']);
    expect(summary.schema).toBe('watchdog-report-summary/v1');
    expect(summary.verdict).toBe('failing');
    expect(summary.connections[0]).toMatchObject({
      id: 'filesystem',
      verdict: 'failing',
      evidence_scope: 'session',
    });
    const { findings, observations } = JSON.parse(built.files['findings.json']);
    const failing = findings.filter((f: { severity: string }) => f.severity === 'failing');
    expect(failing).toHaveLength(1);
    expect(failing[0].kind).toBe('access.outside_policy');
    const cited = observations.find((o: { id: string }) => o.id === failing[0].evidence[0]);
    expect(cited.fields.tool).toBe('read_text_file');
  });

  it('writes the same bytes for the same input', () => {
    for (const profile of ['local', 'share', 'public'] as ReportProfile[]) {
      const a = buildReport(input(), { profile, context: CONTEXT });
      const b = buildReport(input(), { profile, context: CONTEXT });
      expect(a.files).toEqual(b.files);
      expect(a.manifestText).toBe(b.manifestText);
    }
  });

  it('never writes a credential or an env var value, in any profile', () => {
    for (const profile of ['local', 'share', 'public'] as ReportProfile[]) {
      const built = buildReport(input(), { profile, context: CONTEXT });
      const text = allText(built.files, built.manifestText);
      expect(text).not.toContain(GITHUB_TOKEN);
      expect(text).not.toContain(API_KEY);
      expect(JSON.parse(built.files['environment.json']).connections[0].env_names).toEqual([
        'GITHUB_TOKEN',
      ]);
    }
  });

  it('local keeps full frames and paths', () => {
    const built = buildReport(input(), { profile: 'local' });
    const trace = JSON.parse(built.files['trace.json']);
    const read = trace.events.find(
      (e: { tool: string | null; dir: string }) => e.tool === 'read_text_file' && e.dir === 's2c',
    );
    expect(read.body).toContain(`${HOME}/notes`);
    expect(read.body_digest).toBeUndefined();
  });

  it('share keeps metadata bodies, digests the rest, and labels home paths', () => {
    const built = buildReport(input(), { profile: 'share', context: CONTEXT });
    const trace = JSON.parse(built.files['trace.json']);
    const init = trace.events.find((e: { method: string | null }) => e.method === 'initialize');
    expect(init.body).toBeDefined();
    const reads = trace.events.filter((e: { tool: string | null }) => e.tool === 'read_text_file');
    expect(reads.length).toBeGreaterThan(0);
    for (const e of reads) {
      expect(e.body).toBeUndefined();
      expect(e.body_digest.sha256).toMatch(/^sha256-[A-Za-z0-9+/]+=*$/);
    }
    expect(allText(built.files, built.manifestText)).not.toContain(HOME);
  });

  it('public also replaces hostnames and UUIDs and rounds times to the minute', () => {
    const built = buildReport(input(), { profile: 'public', context: CONTEXT });
    const text = allText(built.files, built.manifestText);
    expect(text).not.toContain(HOST);
    expect(text).not.toContain(SESSION_UUID);
    expect(built.manifest.created_at).toBe('2026-12-27T12:34:00Z');
    expect(JSON.parse(built.files['environment.json']).connections[0].started_at).toBe(
      '2026-12-26T14:00:00Z',
    );
  });

  it('refuses to build when a credential survives redaction, naming the kind but not the value', () => {
    const truncatedKey = `-----BEGIN OPENSSH ${'PRIVATE'} KEY----- b3BlbnNzaC1rZXktdjEAAAAABG5vbmU`;
    const records = recording(truncatedKey).records();
    const diagnosis = diagnoseRun([{ label: 'filesystem', ...CONFIG, records }]);
    const leaky = reportFromDiagnosis(diagnosis, [{ label: 'filesystem', records }], {
      created_at: '2026-12-27T12:34:56.789Z',
      generator: { name: 'mcp-watchdog', version: '0.0.0-test', commit: null },
      platform: { platform: 'linux', arch: 'x64', node: 'v22.0.0' },
      commands: [],
    });
    let error: unknown;
    try {
      buildReport(leaky, { profile: 'local' });
    } catch (err) {
      error = err;
    }
    expect(error).toBeInstanceOf(ReportRedactionError);
    const leaks = (error as ReportRedactionError).leaks;
    expect(leaks.map((l) => l.kind)).toContain('private-key');
    expect(leaks.map((l) => l.file)).toContain('trace.json');
    expect((error as Error).message).not.toContain('b3BlbnNzaC1rZXk');
  });

  it('renders one self-contained page: CSP, no network references, data embedded', () => {
    const html = buildReport(input(), { profile: 'share', context: CONTEXT }).files['index.html'];
    expect(html).toContain(`content="${REPORT_CSP}"`);
    expect(html).not.toMatch(/<link\b|@import|url\(\s*['"]?https?:|(?:src|href)=["']https?:/i);
    expect(html).toContain('Failing');
    expect(html).toContain('id="replay-data"');
    expect(html).toContain('access.outside_policy');
  });

  it('marks a session recorded through Catalog Guard and leaves others unmarked', () => {
    const plain = recording().records();
    const guarded = new SessionLog({
      args: ['/ext/dist/cli.js', 'guard', '--', 'npx', 'server-filesystem', '/w/b', '/w/shared'],
    })
      .startup(['/w/b', '/w/shared'])
      .initialize({ roots: false })
      .end()
      .records();
    expect(recordedThroughCatalogGuard(guarded)).toBe(true);
    expect(recordedThroughCatalogGuard(plain)).toBe(false);
    const sessions = [
      { label: 'raw', records: plain },
      { label: 'guarded', records: guarded },
    ];
    const diagnosis = diagnoseRun(sessions.map((s) => ({ ...s, ...CONFIG })));
    const built = buildReport(
      reportFromDiagnosis(diagnosis, sessions, {
        created_at: '2026-12-27T12:34:56.789Z',
        generator: { name: 'mcp-watchdog', version: '0.0.0-test', commit: null },
        platform: { platform: 'linux', arch: 'x64', node: 'v22.0.0' },
        commands: [],
      }),
      { profile: 'public', context: CONTEXT },
    );
    const summary = JSON.parse(built.files['summary.json']);
    expect(summary.connections[0]).not.toHaveProperty('through_catalog_guard');
    expect(summary.connections[1]).toMatchObject({ id: 'guarded', through_catalog_guard: true });
    expect(built.files['index.html']).toContain('Recorded host session, through Catalog Guard');
    expect(built.files['reproduction.md']).toContain(
      'recorded between the host and Watchdog Catalog Guard',
    );
    expect(built.manifest.schema).toBe('watchdog-report/v1');
  });

  it('an unguarded report has no Catalog Guard marker at all', () => {
    const built = buildReport(input(), { profile: 'local' });
    for (const text of Object.values(built.files)) expect(text).not.toContain('Catalog Guard');
    expect(built.files['summary.json']).not.toContain('through_catalog_guard');
  });
});

describe('writing and checking a report', () => {
  let dir: string | null = null;
  afterEach(() => {
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
    dir = null;
  });

  it('writes every file plus manifest.json and detects a changed file', () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-report-'));
    const built = buildReport(input(), { profile: 'local' });
    const written = writeReport(dir, built).map((p) => path.basename(p));
    expect(written).toEqual([...REPORT_FILES, 'manifest.json']);
    expect(checkReport(dir)).toEqual({ ok: true, profile: 'local', problems: [] });

    fs.appendFileSync(path.join(dir, 'findings.json'), ' ');
    expect(checkReport(dir).problems).toEqual([
      { file: 'findings.json', problem: 'size differs from manifest.json' },
    ]);
  });
});
