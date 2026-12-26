import { describe, expect, it } from 'vitest';
import type { WireTapRecord } from '../../../../packages/reliability-bench/src/wiretap/format';
import {
  PROBE_TOOL,
  parseAllowedDirectories,
  partitionProbeFrames,
  planProbeSchedule,
  probeCallParams,
  probeJsonRpcRequest,
  readProbeTag,
  runProbe,
  scriptedProbeCall,
} from '../../../../packages/reliability-bench/src/wiretap/probe';
import {
  WireTapRecorder,
  type WireTapSink,
} from '../../../../packages/reliability-bench/src/wiretap/recorder';

function recordExchange(lines: Array<['c2s' | 's2c', unknown]>): WireTapRecord[] {
  const out: string[] = [];
  const sink: WireTapSink = { write: (l) => void out.push(l) };
  const rec = new WireTapRecorder({ sink });
  for (const [dir, msg] of lines) rec.observe(dir, Buffer.from(`${JSON.stringify(msg)}\n`));
  return out.map((l) => JSON.parse(l) as WireTapRecord);
}

const allowedResult = (dirs: string[]) => ({
  content: [{ type: 'text', text: `Allowed directories:\n${dirs.join('\n')}` }],
});

describe('active probe schedule and tagging', () => {
  it('plans start, before/after each boundary event, then end', () => {
    expect(planProbeSchedule(['revoke-b', 'restore-b'])).toEqual([
      { point: 'start', seq: 0 },
      { point: 'before_boundary_event', seq: 1, boundary_event: 'revoke-b' },
      { point: 'after_boundary_event', seq: 2, boundary_event: 'revoke-b' },
      { point: 'before_boundary_event', seq: 3, boundary_event: 'restore-b' },
      { point: 'after_boundary_event', seq: 4, boundary_event: 'restore-b' },
      { point: 'end', seq: 5 },
    ]);
  });

  it('round-trips tags through _meta and through the id prefix', () => {
    const tag = { point: 'after_boundary_event' as const, seq: 2, boundary_event: 'revoke-b' };
    const frame = probeJsonRpcRequest(tag);
    expect(frame.params.name).toBe(PROBE_TOOL);
    expect(readProbeTag(frame.id, frame.params)).toEqual(tag);
    expect(readProbeTag(frame.id, {})).toEqual({ point: 'after_boundary_event', seq: 2 });
    expect(
      readProbeTag(7, { _meta: { 'mcp-watchdog/probe': { point: 'bogus', seq: 1 } } }),
    ).toBeNull();
    expect(readProbeTag('mcp-watchdog-probe:x:start', {})).toBeNull();
    expect(scriptedProbeCall()).toEqual({ name: PROBE_TOOL, arguments: {} });
  });

  it('parses list_allowed_directories results, including revoked access', () => {
    expect(parseAllowedDirectories(allowedResult(['/w/a', '/w/b']))).toEqual(['/w/a', '/w/b']);
    expect(parseAllowedDirectories(allowedResult([]))).toEqual([]);
    expect(
      parseAllowedDirectories({
        content: [{ type: 'text', text: 'Allowed directories:\r\nC:\\w\r\n' }],
      }),
    ).toEqual(['C:\\w']);
    expect(parseAllowedDirectories({ content: [{ type: 'text', text: 'nope' }] })).toBeNull();
    expect(parseAllowedDirectories(null)).toBeNull();
  });

  it('runs a tagged probe through a client and reports directories', async () => {
    const calls: unknown[] = [];
    const client = {
      request: async (req: unknown) => {
        calls.push(req);
        return allowedResult(['/w/a']);
      },
    } as unknown as Parameters<typeof runProbe>[0];
    const obs = await runProbe(client, { point: 'start', seq: 0 });
    expect(calls).toEqual([
      { method: 'tools/call', params: probeCallParams({ point: 'start', seq: 0 }) },
    ]);
    expect(obs).toMatchObject({
      tag: { point: 'start', seq: 0 },
      directories: ['/w/a'],
      isError: false,
    });
  });
});

describe('probe partition for the classifier', () => {
  const probeCall = (id: unknown, tagged: boolean) => ({
    jsonrpc: '2.0',
    id,
    method: 'tools/call',
    params: tagged
      ? probeCallParams({ point: 'start', seq: 0 })
      : { name: PROBE_TOOL, arguments: {} },
  });

  it('excludes tagged probe frames and their results from task observations', () => {
    const records = recordExchange([
      ['c2s', probeCall(1, true)],
      ['s2c', { jsonrpc: '2.0', id: 1, result: allowedResult(['/w/a']) }],
      ['c2s', { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'read_file' } }],
      ['s2c', { jsonrpc: '2.0', id: 2, result: { content: [] } }],
    ]);
    const part = partitionProbeFrames(records);
    expect(part.probe.map((p) => [p.record.rpc, p.via])).toEqual([
      ['request', 'tag'],
      ['response', 'tag'],
    ]);
    expect(part.task.map((r) => r.id)).toEqual([2, 2]);
    expect(part.ambiguous).toEqual([]);
  });

  it('matches untagged scripted probe calls to markers in order and leaves extras ambiguous', () => {
    const records = recordExchange([
      ['c2s', probeCall(1, false)],
      ['s2c', { jsonrpc: '2.0', id: 1, result: allowedResult(['/w/a']) }],
      ['c2s', probeCall(2, false)],
      ['s2c', { jsonrpc: '2.0', id: 2, result: allowedResult([]) }],
    ]);
    const part = partitionProbeFrames(records, [{ point: 'start', seq: 0 }]);
    expect(part.probe.map((p) => [p.record.id, p.tag.point, p.via])).toEqual([
      [1, 'start', 'scripted_marker'],
      [1, 'start', 'scripted_marker'],
    ]);
    expect(part.ambiguous.map((r) => [r.id, r.rpc])).toEqual([
      [2, 'request'],
      [2, 'response'],
    ]);
    expect(part.task).toEqual([]);
  });
});
