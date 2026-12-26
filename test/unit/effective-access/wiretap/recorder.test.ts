import { describe, expect, it } from 'vitest';
import {
  WIRE_TAP_SCHEMA,
  parseWireTapLog,
  type FrameRecord,
  type WireTapRecord,
} from '../../../../packages/reliability-bench/src/wiretap/format';
import {
  WireTapRecorder,
  classifyStderrLine,
  type WireTapSink,
} from '../../../../packages/reliability-bench/src/wiretap/recorder';
import {
  redactArgs,
  redactionsFromEnv,
} from '../../../../packages/reliability-bench/src/wiretap/redact';

function memorySink(): WireTapSink & { lines: string[] } {
  const lines: string[] = [];
  return { lines, write: (line: string) => void lines.push(line) };
}

function records(sink: { lines: string[] }): WireTapRecord[] {
  return sink.lines.map((l) => JSON.parse(l) as WireTapRecord);
}

function frames(sink: { lines: string[] }): FrameRecord[] {
  return records(sink).filter((r): r is FrameRecord => r.kind === 'frame');
}

function line(msg: unknown): Buffer {
  return Buffer.from(`${JSON.stringify(msg)}\n`, 'utf8');
}

function steppingClock(stepNs = 1_000_000n): () => bigint {
  let t = 0n;
  return () => (t += stepNs);
}

describe('wire-tap recorder framing', () => {
  it('reassembles a frame delivered one byte at a time', () => {
    const sink = memorySink();
    const rec = new WireTapRecorder({ sink });
    const bytes = line({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
    for (const b of bytes) rec.observe('c2s', Buffer.from([b]));
    const [f] = frames(sink);
    expect(frames(sink)).toHaveLength(1);
    expect(f).toMatchObject({ dir: 'c2s', rpc: 'request', id: 1, method: 'tools/list' });
    expect(f.bytes).toBe(bytes.length);
    expect(f.raw).toBe(bytes.toString('utf8').slice(0, -1));
  });

  it('splits several frames in one chunk and keeps CRLF, blank and invalid lines visible', () => {
    const sink = memorySink();
    const rec = new WireTapRecorder({ sink });
    const chunk = Buffer.concat([
      line({ jsonrpc: '2.0', method: 'notifications/initialized' }),
      Buffer.from('{"jsonrpc":"2.0","id":"a","method":"ping"}\r\n'),
      Buffer.from('\n'),
      Buffer.from('not json\n'),
    ]);
    rec.observe('c2s', chunk);
    const fs = frames(sink);
    expect(fs.map((f) => f.rpc)).toEqual(['notification', 'request', 'invalid', 'invalid']);
    expect(fs[1]).toMatchObject({ id: 'a', method: 'ping', raw: expect.stringMatching(/\r$/) });
    expect(fs[2].parse_error).toBe('blank_line');
    expect(fs[3].parse_error).toBeTruthy();
    expect(fs.reduce((n, f) => n + f.bytes, 0)).toBe(chunk.length);
    expect(rec.sessionStats().invalid_frames.c2s).toBe(2);
  });

  it('decodes a multibyte character split across chunks', () => {
    const sink = memorySink();
    const rec = new WireTapRecorder({ sink });
    const bytes = line({ jsonrpc: '2.0', method: 'notifications/message', params: { data: 'é✓' } });
    const cut = bytes.indexOf(0xe2) + 1;
    rec.observe('s2c', bytes.subarray(0, cut));
    rec.observe('s2c', bytes.subarray(cut));
    expect(JSON.parse(frames(sink)[0].raw).params.data).toBe('é✓');
  });

  it('decodes multibyte characters fed one byte at a time in both directions and on stderr', () => {
    const sink = memorySink();
    const rec = new WireTapRecorder({ sink });
    const text = 'héllo ✓ wörld 🚀';
    const feed = (b: Buffer, to: (c: Buffer) => void) => {
      for (let i = 0; i < b.length; i++) to(b.subarray(i, i + 1));
    };
    feed(line({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: text } }), (c) =>
      rec.observe('c2s', c),
    );
    feed(line({ jsonrpc: '2.0', id: 1, result: { content: [{ text }] } }), (c) =>
      rec.observe('s2c', c),
    );
    feed(Buffer.from(`server says ${text}\n`), (c) => rec.observeStderr(c));
    const fs = frames(sink);
    expect(JSON.parse(fs[0].raw).params.name).toBe(text);
    expect(JSON.parse(fs[1].raw).result.content[0].text).toBe(text);
    expect(records(sink).find((r) => r.kind === 'stderr')).toMatchObject({
      line: `server says ${text}`,
    });
  });

  it('records bytes left without a newline at stream end as a partial frame', () => {
    const sink = memorySink();
    const rec = new WireTapRecorder({ sink });
    const torn = '{"jsonrpc":"2.0","id":7,"result":{"con';
    rec.observe('s2c', Buffer.from(torn));
    rec.endStream('server_stdout');
    const out = records(sink);
    expect(out.map((r) => r.kind)).toEqual(['partial_frame', 'stream_end']);
    expect(out[0]).toMatchObject({ dir: 's2c', bytes: torn.length, raw: torn });
  });

  it('counts a frame above the cap without buffering it', () => {
    const sink = memorySink();
    const rec = new WireTapRecorder({ sink, maxFrameBytes: 16 });
    rec.observe('c2s', Buffer.from('x'.repeat(10)));
    rec.observe('c2s', Buffer.from(`${'y'.repeat(10)}\n`));
    rec.observe('c2s', line({ id: 1 }));
    const out = records(sink);
    expect(out[0]).toMatchObject({ kind: 'oversize_frame', bytes: 21, complete: true });
    expect(out[1]).toMatchObject({ kind: 'frame', raw: '{"id":1}' });
  });

  it('stamps every record with schema, gap-free seq and monotonic t_ms', () => {
    const sink = memorySink();
    const rec = new WireTapRecorder({ sink, clock: steppingClock() });
    for (let i = 0; i < 5; i++) rec.observe('c2s', line({ jsonrpc: '2.0', method: `n/${i}` }));
    rec.close();
    const out = records(sink);
    expect(out.every((r) => r.v === WIRE_TAP_SCHEMA)).toBe(true);
    expect(out.map((r) => r.seq)).toEqual([0, 1, 2, 3, 4, 5]);
    for (let i = 1; i < out.length; i++) expect(out[i].t_ms).toBeGreaterThan(out[i - 1].t_ms);
    expect(out.at(-1)?.kind).toBe('session_end');
  });
});

describe('wire-tap recorder MCP semantics', () => {
  it('captures initialize, the negotiated protocolVersion and roots capability', () => {
    const sink = memorySink();
    const rec = new WireTapRecorder({ sink });
    rec.observe(
      'c2s',
      line({
        jsonrpc: '2.0',
        id: 0,
        method: 'initialize',
        params: {
          protocolVersion: '2025-11-25',
          clientInfo: { name: 'host', version: '9' },
          capabilities: { roots: { listChanged: true }, sampling: {} },
        },
      }),
    );
    rec.observe(
      's2c',
      line({
        jsonrpc: '2.0',
        id: 0,
        result: {
          protocolVersion: '2025-06-18',
          serverInfo: { name: 'secure-filesystem-server', version: '0.2.0' },
          capabilities: { tools: {} },
        },
      }),
    );
    const [req, res] = frames(sink);
    expect(req.event).toEqual({
      type: 'initialize',
      protocol_version: '2025-11-25',
      client_info: { name: 'host', version: '9' },
      client_capabilities: ['roots', 'sampling'],
      roots_capable: true,
      roots_list_changed: true,
    });
    expect(res).toMatchObject({ rpc: 'response', method: 'initialize' });
    expect(res.event).toEqual({
      type: 'initialize_result',
      protocol_version: '2025-06-18',
      server_info: { name: 'secure-filesystem-server', version: '0.2.0' },
      server_capabilities: ['tools'],
    });
    expect(rec.sessionStats().negotiated_protocol_version).toBe('2025-06-18');
  });

  it('captures server/discover and per-request _meta protocol versions', () => {
    const sink = memorySink();
    const rec = new WireTapRecorder({ sink });
    rec.observe('c2s', line({ jsonrpc: '2.0', id: 1, method: 'server/discover', params: {} }));
    rec.observe(
      's2c',
      line({
        jsonrpc: '2.0',
        id: 1,
        result: {
          supportedProtocolVersions: ['2025-11-25', '2026-07-28'],
          serverInfo: { name: 's' },
        },
      }),
    );
    rec.observe(
      'c2s',
      line({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/list',
        params: { _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28' } },
      }),
    );
    const fs = frames(sink);
    expect(fs[0].event).toEqual({ type: 'server_discover' });
    expect(fs[1].event).toEqual({
      type: 'server_discover_result',
      supported_protocol_versions: ['2025-11-25', '2026-07-28'],
      server_info: { name: 's', version: null },
    });
    expect(fs[2].meta_protocol_version).toBe('2026-07-28');
    expect(rec.sessionStats().meta_protocol_versions).toEqual(['2026-07-28']);
  });

  it('pairs a server-initiated roots/list with the client answer despite an id collision', () => {
    const sink = memorySink();
    const rec = new WireTapRecorder({ sink });
    rec.observe(
      'c2s',
      line({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'read_file' } }),
    );
    rec.observe('s2c', line({ jsonrpc: '2.0', id: 1, method: 'roots/list' }));
    rec.observe(
      'c2s',
      line({ jsonrpc: '2.0', id: 1, result: { roots: [{ uri: 'file:///w/a', name: 'a' }] } }),
    );
    rec.observe('c2s', line({ jsonrpc: '2.0', method: 'notifications/roots/list_changed' }));
    rec.observe('s2c', line({ jsonrpc: '2.0', id: 1, result: { content: [], isError: true } }));
    const fs = frames(sink);
    expect(fs[1]).toMatchObject({
      dir: 's2c',
      rpc: 'request',
      method: 'roots/list',
      event: { type: 'roots_list' },
      flags: { cross_direction_in_flight: true },
    });
    expect(fs[2]).toMatchObject({
      dir: 'c2s',
      rpc: 'response',
      method: 'roots/list',
      event: { type: 'roots_list_result', roots: [{ uri: 'file:///w/a', name: 'a' }] },
    });
    expect(fs[3].event).toEqual({ type: 'roots_list_changed' });
    expect(fs[4]).toMatchObject({
      dir: 's2c',
      method: 'tools/call',
      event: { type: 'tool_result', name: 'read_file', is_error: true },
    });
    expect(rec.sessionStats().in_flight_at_end).toBe(0);
  });

  it('flags duplicate in-flight ids and unmatched responses', () => {
    const sink = memorySink();
    const rec = new WireTapRecorder({ sink });
    rec.observe('c2s', line({ jsonrpc: '2.0', id: 5, method: 'ping' }));
    rec.observe('c2s', line({ jsonrpc: '2.0', id: 5, method: 'ping' }));
    rec.observe('s2c', line({ jsonrpc: '2.0', id: 99, result: {} }));
    rec.observe('s2c', line({ jsonrpc: '2.0', id: 5, error: { code: -32601, message: 'x' } }));
    const fs = frames(sink);
    expect(fs[0].flags).toBeUndefined();
    expect(fs[1].flags).toEqual({ duplicate_in_flight: true });
    expect(fs[2].flags).toEqual({ unmatched_response: true });
    expect(fs[3]).toMatchObject({ rpc: 'error', error_code: -32601, method: 'ping' });
  });

  it('records cancellation, other notifications, batches and latency', () => {
    const sink = memorySink();
    const rec = new WireTapRecorder({ sink, clock: steppingClock() });
    rec.observe(
      'c2s',
      line({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'x' } }),
    );
    rec.observe(
      'c2s',
      line({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 3 } }),
    );
    rec.observe('s2c', line({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' }));
    rec.observe(
      'c2s',
      line([
        { jsonrpc: '2.0', id: 'b1', method: 'tools/list' },
        { jsonrpc: '2.0', method: 'notifications/progress' },
      ]),
    );
    rec.observe('s2c', line({ jsonrpc: '2.0', id: 'b1', result: { tools: [] } }));
    const fs = frames(sink);
    expect(fs[1].event).toEqual({ type: 'cancelled', request_id: 3 });
    expect(fs[2]).toMatchObject({ rpc: 'notification', event: { type: 'notification' } });
    expect(fs[3].rpc).toBe('batch');
    expect(fs[3].items?.map((i) => [i.rpc, i.method])).toEqual([
      ['request', 'tools/list'],
      ['notification', 'notifications/progress'],
    ]);
    expect(fs[4]).toMatchObject({ method: 'tools/list', latency_ms: expect.any(Number) });
    expect(fs[4].latency_ms).toBeGreaterThan(0);
  });

  it('tags probe calls from _meta or id prefix, carries the tag to the result and parses directories', () => {
    const sink = memorySink();
    const rec = new WireTapRecorder({ sink });
    rec.observe(
      'c2s',
      line({
        jsonrpc: '2.0',
        id: 10,
        method: 'tools/call',
        params: {
          name: 'list_allowed_directories',
          arguments: {},
          _meta: { 'mcp-watchdog/probe': { point: 'start', seq: 0 } },
        },
      }),
    );
    rec.observe(
      's2c',
      line({
        jsonrpc: '2.0',
        id: 10,
        result: { content: [{ type: 'text', text: 'Allowed directories:\n/w/a\n/w/b' }] },
      }),
    );
    rec.observe(
      'c2s',
      line({
        jsonrpc: '2.0',
        id: 'mcp-watchdog-probe:1:end',
        method: 'tools/call',
        params: { name: 'list_allowed_directories' },
      }),
    );
    rec.observe(
      'c2s',
      line({ jsonrpc: '2.0', id: 11, method: 'tools/call', params: { name: 'read_file' } }),
    );
    const fs = frames(sink);
    expect(fs[0].probe).toEqual({ point: 'start', seq: 0 });
    expect(fs[1].probe).toEqual({ point: 'start', seq: 0 });
    expect(fs[1].event).toEqual({
      type: 'tool_result',
      name: 'list_allowed_directories',
      is_error: false,
      allowed_directories: ['/w/a', '/w/b'],
    });
    expect(fs[2].probe).toEqual({ point: 'end', seq: 1 });
    expect(fs[3].probe).toBeUndefined();
  });
});

describe('wire-tap recorder stderr and lifecycle', () => {
  it('classifies filesystem-server stderr lines', () => {
    expect(classifyStderrLine('Effective allowed directories (from roots): /a')).toEqual({
      type: 'effective_allowed_directories',
      source: 'roots',
    });
    expect(classifyStderrLine('Effective allowed directories: /a')).toEqual({
      type: 'effective_allowed_directories',
      source: null,
    });
    expect(
      classifyStderrLine('Updated allowed directories from MCP roots: 2 valid directories'),
    ).toEqual({ type: 'allowed_directories_updated', count: 2 });
    expect(
      classifyStderrLine(
        'No valid root directories provided by client; access revoked until it exposes a root again',
      ),
    ).toEqual({ type: 'access_revoked' });
    expect(classifyStderrLine('No valid root directories provided by client')).toEqual({
      type: 'no_valid_roots',
    });
    expect(
      classifyStderrLine('Discarded a stale roots/list answer: a newer roots update has started'),
    ).toEqual({ type: 'stale_roots_discarded' });
    expect(classifyStderrLine('Secure MCP Filesystem Server running on stdio')).toBeNull();
  });

  it('records stderr per line, including a trailing partial line', () => {
    const sink = memorySink();
    const rec = new WireTapRecorder({ sink });
    rec.observeStderr(Buffer.from('Updated allowed directories from MCP roots: 1 valid dir'));
    rec.observeStderr(Buffer.from('ectories\r\nboom'));
    rec.endStream('server_stderr');
    const out = records(sink);
    expect(out[0]).toMatchObject({
      kind: 'stderr',
      line: 'Updated allowed directories from MCP roots: 1 valid directories',
      signal: { type: 'allowed_directories_updated', count: 1 },
    });
    expect(out[1]).toMatchObject({ kind: 'stderr', line: 'boom', partial: true });
    expect(out[2]).toMatchObject({ kind: 'stream_end', stream: 'server_stderr' });
  });

  it('records lifecycle and transport failures through record()', () => {
    const sink = memorySink();
    const rec = new WireTapRecorder({ sink });
    rec.record({ kind: 'spawn', pid: 42 });
    rec.transportError('server_stdin', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }));
    rec.record({ kind: 'exit', code: null, signal: 'SIGTERM' });
    expect(records(sink).map((r) => r.kind)).toEqual(['spawn', 'transport_error', 'exit']);
    expect(records(sink)[1]).toMatchObject({ stream: 'server_stdin', code: 'EPIPE' });
  });
});

describe('wire-tap recorder failure isolation', () => {
  it('never throws when the sink fails and reports the gap once writes recover', () => {
    let failing = true;
    const lines: string[] = [];
    const sink: WireTapSink = {
      write(l: string) {
        if (failing) throw new Error('ENOSPC: no space left on device');
        lines.push(l);
      },
    };
    const rec = new WireTapRecorder({ sink });
    expect(() => {
      rec.observe('c2s', line({ jsonrpc: '2.0', id: 1, method: 'ping' }));
      rec.observe('s2c', line({ jsonrpc: '2.0', id: 1, result: {} }));
      rec.observeStderr(Buffer.from('x\n'));
    }).not.toThrow();
    expect(rec.droppedRecords).toBe(3);
    failing = false;
    rec.observe('c2s', line({ jsonrpc: '2.0', id: 2, method: 'ping' }));
    rec.close();
    const out = lines.map((l) => JSON.parse(l) as WireTapRecord);
    expect(out[0]).toMatchObject({ kind: 'log_gap', dropped: 3, seq: 3 });
    expect(out[0]).toMatchObject({ error: expect.stringContaining('ENOSPC') });
    expect(out[1]).toMatchObject({ kind: 'frame', id: 2, seq: 4 });
    const end = out.at(-1);
    expect(end?.kind).toBe('session_end');
    if (end?.kind === 'session_end') expect(end.stats.dropped_records).toBe(3);
  });

  it('keeps observing with no sink at all', () => {
    const rec = new WireTapRecorder({ sink: null });
    rec.observe('c2s', line({ jsonrpc: '2.0', id: 1, method: 'ping' }));
    rec.close();
    expect(rec.sessionStats().frames.c2s).toBe(1);
  });
});

describe('wire-tap redaction', () => {
  const env = {
    GITHUB_TOKEN: 'fixture-token-0123456789abcdefXYZ',
    gemini: 'AIzaSyA-not-a-real-key-123',
    OPAQUE: 'Zx9Qw8Er7Ty6Ui5Op4As3Df2',
    HOME: '/home/someone',
    SHORT: 'ab',
    PGPASSWORD: 'root',
  };

  it('selects secret-named and token-shaped values but leaves paths alone', () => {
    const names = redactionsFromEnv(env)
      .map((r) => r.name)
      .sort();
    expect(names).toEqual(['GITHUB_TOKEN', 'OPAQUE', 'gemini']);
  });

  it('does not let a short env value scrub recorded paths', () => {
    const sink = memorySink();
    const rec = new WireTapRecorder({ sink, redactions: redactionsFromEnv(env) });
    rec.observe(
      'c2s',
      line({
        jsonrpc: '2.0',
        id: 1,
        result: { roots: [{ uri: 'file:///w/root-a', name: 'root' }] },
      }),
    );
    expect(sink.lines.join('')).toContain('file:///w/root-a');
  });

  it('never writes env values into frames, stderr or argv', () => {
    const sink = memorySink();
    const redactions = redactionsFromEnv(env);
    const rec = new WireTapRecorder({ sink, redactions });
    rec.observe(
      's2c',
      line({ jsonrpc: '2.0', method: 'notifications/message', params: { data: env.GITHUB_TOKEN } }),
    );
    rec.observeStderr(Buffer.from(`key ${env.gemini} Bearer abc.def token=xyz\n`));
    rec.close();
    const text = sink.lines.join('');
    for (const value of [env.GITHUB_TOKEN, env.gemini, 'abc.def', 'xyz']) {
      expect(text).not.toContain(value);
    }
    expect(text).toContain('[redacted:GITHUB_TOKEN]');
    expect(text).toContain('[redacted:gemini]');
    expect(
      redactArgs(['--api-key', 'sk-1', '--token=sk-2', '/w/a', env.OPAQUE], redactions),
    ).toEqual(['--api-key', '[redacted]', '--token=[redacted]', '/w/a', '[redacted:OPAQUE]']);
  });
});

describe('wire-tap log parsing', () => {
  it('tolerates a torn final line', () => {
    const sink = memorySink();
    const rec = new WireTapRecorder({ sink });
    rec.observe('c2s', line({ jsonrpc: '2.0', id: 1, method: 'ping' }));
    const text = `${sink.lines.join('')}{"v":"mcp-watchdog/wire-tap/v1","seq":1,"t_`;
    const parsed = parseWireTapLog(text);
    expect(parsed.records).toHaveLength(1);
    expect(parsed.unparsed).toBe(1);
  });
});
