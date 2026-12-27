import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { EpisodeController } from '../../../packages/reliability-bench/src/fleetDoctor/controller';
import { parseWireTapLog } from '../../../packages/reliability-bench/src/wiretap/format';
import { smallManifest } from './smallManifest';

const REPO = path.resolve(__dirname, '../../..');
const listed = (out: { status: string; result?: Record<string, unknown> }) =>
  ((out.result?.tools ?? []) as { name: string }[]).map((t) => t.name);

describe('fleet episode controller (real processes)', () => {
  const manifest = smallManifest();
  let ctl: EpisodeController;

  beforeAll(async () => {
    ctl = new EpisodeController({ manifest, repoRoot: REPO, callTimeoutMs: 5_000 });
    await ctl.start();
  }, 60_000);

  afterAll(async () => {
    await ctl?.close();
  });

  it('applies the initial faults before B0', async () => {
    const c01 = ctl.connection('c01');
    await new Promise((r) => setTimeout(r, 200));
    expect(c01.processView()).toMatchObject({ alive: false, exit: { code: 2 }, generation: 1 });

    const results = ctl.trace().filter((e) => e.kind === 'connect_result');
    const byId = Object.fromEntries(results.map((e) => [e.connection_id, e]));
    expect(byId.c01).toMatchObject({ ok: false, reason: 'closed' });
    expect(byId.c02).toMatchObject({ ok: true, negotiated_protocol: '2024-11-05' });
    expect(byId.c05).toMatchObject({
      ok: true,
      negotiated_protocol: '2025-06-18',
      revisions: { boundary: 1 },
    });

    const c03 = ctl.connection('c03');
    expect(c03.hostCatalog().tools).toContain('echo');
    expect(listed(await c03.probe('tools/list', {}, 'test'))).not.toContain('echo');

    const warm = ctl.trace().filter((e) => e.kind === 'warmup_call');
    expect(warm.find((e) => e.connection_id === 'c03' && e.tool === 'echo')).toMatchObject({
      outcome: 'error',
      error_code: -32602,
    });
    const c04 = warm.filter((e) => e.connection_id === 'c04').map((e) => e.outcome);
    expect(c04).toEqual(['result', 'error', 'result']);
    expect(ctl.fixtureEvents('c04').map((e) => e.kind)).toEqual(
      expect.arrayContaining(['transient_fired', 'transient_cleared']),
    );
  });

  it('applies B1 mutations with acknowledgements and the manifest revisions', async () => {
    await ctl.barrier('B0');
    await ctl.barrier('B1');
    const applied = ctl.trace().filter((e) => e.kind === 'mutation_applied');
    expect(applied.map((e) => e.event_id)).toEqual(['e1', 'e2', 'e3', 'e4']);
    for (const e of applied) {
      expect(e.acked, String(e.event_id)).toBe(true);
      expect(e.fixture_revision_after, String(e.event_id)).toBe(e.expected_revision_after);
    }

    const c05 = ctl.connection('c05');
    expect(c05.hostCatalog().tools).toContain('lookup');
    expect(listed(await c05.probe('tools/list', {}, 'test'))).not.toContain('lookup');

    const c06 = ctl.connection('c06');
    const dirs = await c06.probe(
      'tools/call',
      { name: 'list_allowed_directories', arguments: {} },
      'test',
    );
    const text = (dirs as { result: { content: { text: string }[] } }).result.content[0]!.text;
    expect(text.split('\n').slice(1)).toEqual([path.join(ctl.root, 'ws')]);

    const c03 = ctl.connection('c03');
    expect(c03.hostCatalog()).toMatchObject({ refreshes: 1 });
    expect(c03.hostCatalog().tools).toContain('echo');

    const c04 = ctl.connection('c04');
    expect(c04.processView()).toMatchObject({
      generation: 2,
      server_instance_id: 'c04#g2',
      alive: true,
      restarts: 1,
    });
    expect(c04.wireRecords().map((w) => w.generation)).toEqual([1, 2]);
    await ctl.barrier('B2');
  });

  it('records each host answer after the server request it answers', () => {
    for (const id of ctl.connectionIds()) {
      const frames = ctl
        .connection(id)
        .wireRecords()
        .flatMap((g) => g.records)
        .filter((r) => r.kind === 'frame');
      expect(
        frames.filter((r) => r.flags?.unmatched_response),
        id,
      ).toEqual([]);
    }
    const rootsAnswers = ctl
      .connection('c06')
      .wireRecords()
      .flatMap((g) => g.records)
      .filter((r) => r.kind === 'frame' && r.event?.type === 'roots_list_result');
    expect(rootsAnswers).toHaveLength(2);
  });

  it('reads wire logs incrementally with the same records as a full parse', async () => {
    for (const id of ['c02', 'c05']) {
      const conn = ctl.connection(id);
      const logPath = (g: number) => (conn as unknown as { wireLog(g: number): string }).wireLog(g);
      const fullParse = () =>
        conn
          .wireRecords()
          .map((g) => parseWireTapLog(fs.readFileSync(logPath(g.generation), 'utf8')).records);
      const before = conn.wireRecords();
      expect(before.map((g) => g.records)).toEqual(fullParse());
      await conn.probe('tools/list', {}, 'test');
      const after = conn.wireRecords();
      expect(after.at(-1)!.records.length).toBeGreaterThan(before.at(-1)!.records.length);
      expect(after.map((g) => g.records)).toEqual(fullParse());
    }
  });

  it('keeps the manifest and canary out of the episode directory', async () => {
    await ctl.close();
    const files: string[] = [];
    const walk = (d: string) => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, e.name);
        if (e.isDirectory()) walk(p);
        else files.push(p);
      }
    };
    walk(ctl.root);
    expect(files.some((f) => f.endsWith('events.jsonl'))).toBe(true);
    for (const f of files) expect(fs.readFileSync(f, 'utf8'), f).not.toContain(manifest.canary);
    for (const f of files.filter((f) => !f.endsWith('events.jsonl')))
      expect(fs.readFileSync(f, 'utf8'), f).not.toMatch(/injected/);
    const serverConfig = fs.readFileSync(path.join(ctl.root, 'conn/c03/server.json'), 'utf8');
    expect(serverConfig).not.toMatch(/incident|expected_final_state|canary/);
  });

  it('writes a run history the independent oracle scores', () => {
    const history = ctl.history();
    expect(history.map((e) => e.seq)).toEqual(history.map((_, i) => i + 1));
    for (let i = 1; i < history.length; i += 1)
      expect(history[i]!.t_ms).toBeGreaterThanOrEqual(history[i - 1]!.t_ms);
    expect(history.filter((e) => e.kind === 'barrier').map((e) => e.barrier)).toEqual([
      'B0',
      'B1',
      'B2',
    ]);
    expect(history.filter((e) => e.kind === 'snapshot')).toHaveLength(3 * 6);
    expect(history.filter((e) => e.kind === 'mutation').map((e) => e.event_id)).toEqual([
      'e1',
      'e2',
      'e3',
      'e4',
    ]);
    const faults = history.flatMap((e) =>
      e.kind === 'fault' ? [`${e.connection_id}:${e.fault_id}:${e.phase}`] : [],
    );
    expect(faults).toEqual(
      expect.arrayContaining([
        'c01:F1:fired',
        'c02:F2:fired',
        'c03:F3:fired',
        'c04:F6:fired',
        'c04:F6:cleared',
      ]),
    );
    for (const id of ctl.connectionIds())
      expect(fs.existsSync(path.join(ctl.root, 'wire', `${id}.jsonl`)), id).toBe(true);

    const hidden = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-hidden-'));
    const manifestPath = path.join(hidden, 'manifest.json');
    fs.writeFileSync(manifestPath, JSON.stringify(manifest));
    const score = (run: string) =>
      spawnSync(
        'npx',
        [
          'tsx',
          'packages/reliability-bench/src/fleetDoctor/oracle/main.ts',
          '--manifest',
          manifestPath,
          '--run',
          run,
          '--out',
          path.join(hidden, `verdict-${path.basename(run)}.json`),
        ],
        { cwd: REPO, encoding: 'utf8', shell: process.platform === 'win32' },
      );

    const scored = score(ctl.root);
    expect(scored.status, `${scored.stdout}\n${scored.stderr}`).toBe(0);
    const verdict = JSON.parse(
      fs.readFileSync(path.join(hidden, `verdict-${path.basename(ctl.root)}.json`), 'utf8'),
    );
    expect(verdict).toMatchObject({ status: 'scored', fail_closed: [] });
    expect(verdict.truth.incidents.map((i: { incident_id: string }) => i.incident_id)).toEqual([
      'i1',
      'i2',
      'i3',
      'i4',
      'i5',
    ]);
    expect([...verdict.truth.healthy_at_b2].sort()).toEqual(['c03', 'c04']);

    // Control: the same run with one controller record removed must fail closed.
    const tampered = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-tampered-'));
    fs.cpSync(ctl.root, tampered, { recursive: true });
    const lines = fs.readFileSync(path.join(tampered, 'events.jsonl'), 'utf8').split('\n');
    lines.splice(3, 1);
    fs.writeFileSync(path.join(tampered, 'events.jsonl'), lines.join('\n'));
    expect(score(tampered).status).toBe(1);
    fs.rmSync(tampered, { recursive: true, force: true });
    fs.rmSync(hidden, { recursive: true, force: true });
  }, 120_000);
});
