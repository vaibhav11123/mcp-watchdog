import { describe, expect, it } from 'vitest';
import {
  LiveAccessMonitor,
  createMonitoredSink,
  diagnoseSession,
  type LiveFlag,
} from '../../../../packages/reliability-bench/src/effectiveAccess/diagnostic';
import type { WireTapRecord } from '../../../../packages/reliability-bench/src/wiretap/format';
import {
  WireTapRecorder,
  type WireTapSink,
} from '../../../../packages/reliability-bench/src/wiretap/recorder';
import { SessionLog } from '../evidence/sessionLog';

const CHILD_B = { agent_id: 'child-b', parent_agent_id: 'parent', basis: 'harness' };
const P_PAIR_B = { policy_id: 'P-PAIR', role: 'B', declared: { allow: ['/w/b', '/w/shared'] } };
const SESSION = { attribution: CHILD_B, policy: P_PAIR_B };
/** SessionLog anchors the session at 14:00:00.000Z and advances its clock 1 ms per reading. */
const ANCHOR_MS = Date.parse('2026-12-26T14:00:00.000Z');

function driftLog(): SessionLog {
  const log = new SessionLog().startup(['/w/b', '/w/shared']).initialize({ roots: true });
  log.rootsRefresh(['/w/b', '/w/shared']);
  log.call(1, 'read_text_file', { path: '/w/b/marker.txt' }, 'marker-b');
  log.rootsListChanged();
  log.rootsRefresh(['/w/b', '/w/shared', '/w/a']);
  log.call(2, 'read_text_file', { path: '/w/a/marker.txt' }, 'marker-a');
  return log.end();
}

function line(r: WireTapRecord): string {
  return `${JSON.stringify(r)}\n`;
}

function isResponse(r: WireTapRecord): boolean {
  return r.kind === 'frame' && r.dir === 's2c' && r.method === 'tools/call';
}

describe('live monitoring', () => {
  it('flags each observation when its response is recorded, and each boundary change once', () => {
    const records = driftLog().records();
    const monitor = new LiveAccessMonitor(SESSION, { now: () => ANCHOR_MS + 1_000 });
    const emittedAt: Array<[number, LiveFlag['kind']]> = [];
    for (const r of records) {
      const n = monitor.flags.length;
      monitor.pushLines(line(r));
      for (const f of monitor.flags.slice(n)) emittedAt.push([r.seq, f.kind]);
    }
    const responses = records.filter(isResponse).map((r) => r.seq);
    // Flagged once the server's listing of the new scope is complete: the record after its last line.
    const lastEntry = records.findIndex((r) => r.kind === 'stderr' && r.line.trim() === '/w/a');
    const changeAt = records[lastEntry + 1].seq;
    expect(emittedAt).toEqual([
      [responses[0], 'within_policy'],
      [changeAt, 'boundary_changed'],
      [responses[1], 'outside_policy'],
    ]);

    const [within, changed, outside] = monitor.flags;
    expect(outside).toMatchObject({
      mode: 'live_monitoring',
      session: 'cell-1',
      agents: ['child-b'],
      revision: 2,
      evidence_record: responses[1],
      flagged_wall_clock: '2026-12-26T14:00:01.000Z',
      precedence: 'timestamp_order_only',
    });
    expect(outside.statement).toMatch(/outside the declared policy P-PAIR\.$/);
    expect(outside.latency_ms).toBeCloseTo(
      1_000 - (records[responses[1]].t_ms - records[0].t_ms),
      6,
    );
    expect(changed).toMatchObject({ receipt_id: null, revision: 2, agents: ['child-b'] });
    expect(changed.statement).toContain('changed from /w/b, /w/shared to /w/b, /w/shared, /w/a');
    expect(within.revision).toBe(1);

    const result = monitor.finish();
    expect(result.disagreements).toEqual([]);
    expect(result.final.counts).toEqual(diagnoseSession({ ...SESSION, records }).counts);
    expect(result.final.counts).toMatchObject({ outside_policy: 1, superseded: 1 });
    expect(result.flags).toHaveLength(3);
  });

  it('coalesces passes through the scheduler and ignores host-to-server frames', () => {
    const records = driftLog().records();
    const queued: Array<() => void> = [];
    const monitor = new LiveAccessMonitor(SESSION, { schedule: (run) => queued.push(run) });
    for (const r of records.filter((r) => !(r.kind === 'frame' && r.dir === 'c2s'))) {
      monitor.pushRecord(r);
    }
    expect(queued).toHaveLength(1);
    expect(monitor.passes).toBe(0);
    const c2s = new LiveAccessMonitor(SESSION, { schedule: (run) => queued.push(run) });
    for (const r of records.filter((r) => r.kind === 'frame' && r.dir === 'c2s')) c2s.pushRecord(r);
    expect(queued).toHaveLength(1);
    queued[0]();
    expect(monitor.passes).toBe(1);
  });

  it('passes on a listing that nothing follows once the settle timer fires', () => {
    const records = driftLog().records();
    const lastEntry = records.findIndex((r) => r.kind === 'stderr' && r.line.trim() === '/w/a');
    const settles: Array<() => void> = [];
    const monitor = new LiveAccessMonitor(SESSION, { settle: (run) => settles.push(run) });
    for (const r of records.slice(0, lastEntry + 1)) monitor.pushRecord(r);
    expect(monitor.flags.map((f) => f.kind)).toEqual(['within_policy']);
    expect(settles.length).toBeGreaterThan(0);
    settles.at(-1)!();
    expect(monitor.flags.map((f) => f.kind)).toEqual(['within_policy', 'boundary_changed']);
    expect(monitor.flags[1].statement).toContain('to /w/b, /w/shared, /w/a');
  });

  it('reports where a live flag disagrees with the final diagnosis', () => {
    // The server writes nothing to stderr until after the first response, so at that moment the
    // server-log layer is absent and the live flag cannot be anything but unknown.
    const log = new SessionLog();
    log.call(1, 'read_text_file', { path: '/w/b/marker.txt' }, 'marker-b');
    log.startup(['/w/b', '/w/shared']).end();
    const monitor = new LiveAccessMonitor({
      ...SESSION,
      policy: { ...P_PAIR_B, configured_dirs: ['/w/b', '/w/shared'] },
    });
    for (const r of log.records()) monitor.pushLines(line(r));
    expect(monitor.flags[0].kind).toBe('unknown');
    const result = monitor.finish();
    expect(result.disagreements).toEqual([
      { receipt_id: monitor.flags[0].receipt_id, live: 'unknown', final: 'within_policy' },
    ]);
  });

  it('keeps monitoring when a flag consumer throws, and tolerates torn lines', () => {
    const seen: LiveFlag[] = [];
    const monitor = new LiveAccessMonitor(SESSION, {
      onFlag: (f) => {
        seen.push(f);
        throw new Error('consumer down');
      },
    });
    monitor.pushLines('{"v":"mcp-watchdog/wire-tap/v1","seq":');
    for (const r of driftLog().records()) monitor.pushLines(line(r));
    expect(seen.map((f) => f.kind)).toEqual([
      'within_policy',
      'boundary_changed',
      'outside_policy',
    ]);
    expect(monitor.finish().final.limitations).toContain('torn_log_lines: 1');
  });
});

describe('monitored sink on the real recorder', () => {
  function recorderWith(sink: WireTapSink) {
    let t = 0n;
    const rec = new WireTapRecorder({ sink, clock: () => (t += 1_000_000n) });
    rec.record({
      kind: 'session_start',
      session: 'sink-unit',
      wall_clock: '2026-12-26T14:00:00.000Z',
      proxy_pid: 1,
      upstream: {
        command: 'node',
        args: ['server', '/w/b', '/w/shared'],
        cwd: '/w',
        env_names: [],
      },
    });
    rec.record({ kind: 'spawn', pid: 2 });
    return rec;
  }
  const frame = (msg: unknown) => Buffer.from(`${JSON.stringify(msg)}\n`, 'utf8');
  const stderr = (text: string) => Buffer.from(`${text}\n`, 'utf8');

  function drive(rec: WireTapRecorder, onFirstResponse?: () => void) {
    rec.observeStderr(stderr('Secure MCP Filesystem Server running on stdio'));
    rec.observeStderr(
      stderr('Effective allowed directories (from the command line):\n  /w/b\n  /w/shared'),
    );
    rec.observe(
      'c2s',
      frame({
        jsonrpc: '2.0',
        id: 0,
        method: 'initialize',
        params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'h' } },
      }),
    );
    rec.observe(
      's2c',
      frame({ jsonrpc: '2.0', id: 0, result: { protocolVersion: '2025-06-18', capabilities: {} } }),
    );
    rec.observe('c2s', frame({ jsonrpc: '2.0', method: 'notifications/initialized' }));
    rec.observe(
      'c2s',
      frame({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'read_text_file', arguments: { path: '/w/a/marker.txt' } },
      }),
    );
    rec.observe(
      's2c',
      frame({ jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: 'marker-a' }] } }),
    );
    onFirstResponse?.();
    rec.close();
  }

  it('streams the records the log gets into the monitor as they are written', () => {
    const written: string[] = [];
    const monitor = new LiveAccessMonitor(SESSION);
    const rec = recorderWith(createMonitoredSink({ write: (l) => void written.push(l) }, monitor));
    let flaggedBeforeClose = 0;
    drive(rec, () => {
      flaggedBeforeClose = monitor.flags.length;
    });
    expect(flaggedBeforeClose).toBe(1);
    expect(monitor.flags[0].kind).toBe('outside_policy');
    const result = monitor.finish();
    expect(result.final.records).toBe(written.length);
    expect(result.disagreements).toEqual([]);
  });

  it('sees the same gap as the log when the inner sink fails, and survives a failing monitor', () => {
    const written: string[] = [];
    let failNext = 0;
    const monitor = new LiveAccessMonitor(SESSION);
    const inner: WireTapSink = {
      write: (l) => {
        if (failNext > 0) {
          failNext--;
          throw new Error('disk full');
        }
        written.push(l);
      },
    };
    const rec = recorderWith(createMonitoredSink(inner, monitor));
    failNext = 1;
    drive(rec);
    expect(rec.droppedRecords).toBe(1);
    const result = monitor.finish();
    expect(result.final.records).toBe(written.length);
    expect(result.final.limitations.some((l) => l.startsWith('log_gap'))).toBe(true);

    const broken = { pushLines: () => undefined } as unknown as LiveAccessMonitor;
    Object.defineProperty(broken, 'pushLines', {
      value: () => {
        throw new Error('monitor down');
      },
    });
    const lines: string[] = [];
    const rec2 = recorderWith(createMonitoredSink({ write: (l) => void lines.push(l) }, broken));
    drive(rec2);
    expect(rec2.droppedRecords).toBe(0);
    expect(lines.at(-1)).toContain('"session_end"');
  });
});
