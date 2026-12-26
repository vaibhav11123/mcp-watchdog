import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  parseWireTapLog,
  type FrameRecord,
  type WireTapRecord,
} from '../../../../packages/reliability-bench/src/wiretap/format';
import {
  startWireTapProxy,
  type WireTapExit,
} from '../../../../packages/reliability-bench/src/wiretap/proxy';
import {
  createFileSink,
  type WireTapSink,
} from '../../../../packages/reliability-bench/src/wiretap/recorder';

const repoRoot = process.cwd();
const tsxCli = path.join(repoRoot, 'node_modules/tsx/dist/cli.mjs');
const faultServer = path.join(repoRoot, 'test/unit/effective-access/wiretap/faultServer.ts');
const proxyMain = path.join(repoRoot, 'packages/reliability-bench/src/stdio/wireTapProxyMain.ts');

let tmp: string;
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-wiretap-faults-'));
});
afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

const json = (msg: unknown) => `${JSON.stringify(msg)}\n`;
const initialize = json({
  jsonrpc: '2.0',
  id: 0,
  method: 'initialize',
  params: {
    protocolVersion: '2025-06-18',
    clientInfo: { name: 'fault-host', version: '1.0.0' },
    capabilities: { roots: { listChanged: true } },
  },
});
const call = (id: number | string, name: string, args: Record<string, unknown> = {}) =>
  json({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } });

async function waitFor(check: () => boolean, what: string, timeoutMs = 20_000): Promise<void> {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

function traceChunks(file: string, tag: 'in' | 'out'): Buffer[] {
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .filter((l) => l.startsWith(`${tag} `))
    .map((l) => Buffer.from(l.slice(tag.length + 1), 'base64'));
}

function readTrace(file: string, tag: 'in' | 'out'): Buffer {
  return Buffer.concat(traceChunks(file, tag));
}

function readLog(file: string): WireTapRecord[] {
  return fs.existsSync(file) ? parseWireTapLog(fs.readFileSync(file, 'utf8')).records : [];
}

function framesOf(records: WireTapRecord[]): FrameRecord[] {
  return records.filter((r): r is FrameRecord => r.kind === 'frame');
}

function sessionEnd(records: WireTapRecord[]) {
  const end = records.at(-1);
  if (end?.kind !== 'session_end') throw new Error(`last record is ${String(end?.kind)}`);
  return end.stats;
}

/** True when the buffer ends partway through a UTF-8 multibyte sequence. */
function endsInsideCharacter(buf: Buffer): boolean {
  for (let back = 1; back <= Math.min(4, buf.length); back++) {
    const b = buf[buf.length - back];
    if ((b & 0xc0) === 0x80) continue;
    const len = b >= 0xf0 ? 4 : b >= 0xe0 ? 3 : b >= 0xc0 ? 2 : 1;
    return back < len;
  }
  return false;
}

function parseLines(text: string): Array<Record<string, unknown>> {
  return text
    .split('\n')
    .filter((l) => l.trim() !== '')
    .flatMap((l) => {
      try {
        return [JSON.parse(l) as Record<string, unknown>];
      } catch {
        return [];
      }
    });
}

/** Host side of the fake session: what the host wrote and what it received. */
function hostIo(clientOut: Writable & { chunks?: Buffer[] }) {
  const out: Buffer[] = [];
  const err: Buffer[] = [];
  const written: Buffer[] = [];
  const clientIn = new PassThrough();
  const clientErr = new PassThrough();
  clientErr.on('data', (c: Buffer) => err.push(c));
  if (clientOut instanceof PassThrough) clientOut.on('data', (c: Buffer) => out.push(c));
  const outText = () => Buffer.concat(clientOut.chunks ?? out).toString('utf8');
  return {
    clientIn,
    clientOut,
    clientErr,
    out: () => Buffer.concat(clientOut.chunks ?? out),
    outText,
    errText: () => Buffer.concat(err).toString('utf8'),
    written: () => Buffer.concat(written),
    send(data: string | Buffer): void {
      const b = typeof data === 'string' ? Buffer.from(data, 'utf8') : data;
      written.push(b);
      clientIn.write(b);
    },
    response(id: number | string): Record<string, unknown> | undefined {
      return parseLines(outText()).find((m) => m.id === id && m.method === undefined);
    },
  };
}

function startFault(options: { sink: WireTapSink | null; clientOut?: Writable; env?: object }) {
  const tracePath = path.join(tmp, `trace-${Math.random().toString(36).slice(2)}.txt`);
  const io = hostIo(options.clientOut ?? new PassThrough());
  const handle = startWireTapProxy({
    command: process.execPath,
    args: [tsxCli, faultServer],
    cwd: repoRoot,
    env: { ...process.env, FAULT_SERVER_TRACE: tracePath, ...options.env },
    session: 'faults',
    sink: options.sink,
    clientIn: io.clientIn,
    clientOut: io.clientOut,
    clientErr: io.clientErr,
    closeGraceMs: 2_000,
  });
  /** Each hop's byte count and tail: host writes, server reads and writes (its trace), host reads. */
  const whereBytesStopped = (): string => {
    const hop = (name: string, b: Buffer) =>
      `${name} ${b.length} B ${JSON.stringify(b.subarray(-60).toString('utf8'))}`;
    return [
      hop('host wrote', io.written()),
      hop('server read', readTrace(tracePath, 'in')),
      hop('server wrote', readTrace(tracePath, 'out')),
      hop('host read', io.out()),
    ].join('; ');
  };
  let exit: WireTapExit | null = null;
  void handle.done.then((e) => {
    exit = e;
  });
  return {
    ...io,
    handle,
    tracePath,
    end: () => io.clientIn.end(),
    /**
     * Waits for `check`, or for the server to exit (its output drained), whichever comes first,
     * so a dead server fails the wait at once with its exit and stderr.
     */
    async waitFor(check: () => boolean, what: string, timeoutMs?: number): Promise<void> {
      try {
        await waitFor(() => check() || exit !== null, what, timeoutMs);
      } catch (err) {
        throw new Error(`${(err as Error).message}; ${whereBytesStopped()}`);
      }
      if (!check()) {
        throw new Error(
          `server exited before ${what}: ${JSON.stringify(exit)}; stderr: ${io.errText()}`,
        );
      }
    },
    /** Byte identity in both directions against the server's own trace. */
    expectByteIdentity(): void {
      expect(io.out().equals(readTrace(tracePath, 'out'))).toBe(true);
      expect(readTrace(tracePath, 'in').equals(io.written())).toBe(true);
    },
  };
}

/** The same fake server with no proxy at all: the uninstrumented reference. */
function startDirect() {
  const child = spawn(process.execPath, [tsxCli, faultServer], {
    cwd: repoRoot,
    env: process.env,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const out: Buffer[] = [];
  child.stdout.on('data', (c: Buffer) => out.push(c));
  child.stderr.resume();
  const done = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) =>
    child.on('close', (code, signal) => resolve({ code, signal })),
  );
  return {
    child,
    done,
    out: () => Buffer.concat(out),
    send: (data: string) => child.stdin.write(data),
    response: (id: number) =>
      parseLines(Buffer.concat(out).toString('utf8')).find(
        (m) => m.id === id && m.method === undefined,
      ),
  };
}

describe('wire-tap proxy faults: framing', () => {
  it('reassembles frames fragmented one byte at a time in both directions, including split UTF-8', async () => {
    const logPath = path.join(tmp, 'frag.jsonl');
    const fake = startFault({ sink: createFileSink(logPath) });
    const init = Buffer.from(initialize);
    for (let i = 0; i < init.length; i++) fake.send(init.subarray(i, i + 1));
    await fake.waitFor(() => fake.response(0) !== undefined, 'initialize');

    // The chunks exactly as the recorder observes them, per direction.
    const seen = { c2s: [] as Buffer[], s2c: [] as Buffer[] };
    fake.clientIn.on('data', (c: Buffer) => seen.c2s.push(c));
    fake.handle.child.stdout?.on('data', (c: Buffer) => seen.s2c.push(c));

    const text = 'héllo ✓ wörld 🚀';
    const req = Buffer.from(call(1, 'echo', { text, bytewise: true }));
    for (let i = 0; i < req.length; i++) {
      fake.send(req.subarray(i, i + 1));
      if (i % 16 === 0) await new Promise((r) => setImmediate(r));
    }
    await fake.waitFor(() => fake.response(1) !== undefined, 'bytewise echo');
    fake.send(call(2, 'echo', { text, fragment: true }));
    await fake.waitFor(() => fake.response(2) !== undefined, 'fragmented echo');

    // Deterministic split inside every multibyte character host to server, and inside one
    // character server to host (two writes 100 ms apart).
    const req3 = Buffer.from(call(3, 'echo', { text, splitInChar: true }));
    let from = 0;
    for (let i = 0; i < req3.length; i++) {
      if (req3[i] >= 0xc0) {
        fake.send(req3.subarray(from, i + 1));
        await new Promise((r) => setTimeout(r, 100));
        from = i + 1;
      }
    }
    fake.send(req3.subarray(from));
    await fake.waitFor(() => fake.response(3) !== undefined, 'split-in-character echo');
    fake.end();
    const exit = await fake.handle.done;

    expect(exit.code).toBe(0);
    fake.expectByteIdentity();
    // The split reached the recorder in both directions and the server's own stdin reads.
    expect(seen.c2s.some(endsInsideCharacter)).toBe(true);
    expect(seen.s2c.some(endsInsideCharacter)).toBe(true);
    expect(traceChunks(fake.tracePath, 'in').some(endsInsideCharacter)).toBe(true);
    for (const id of [1, 2, 3]) {
      expect(fake.response(id)).toMatchObject({ result: { content: [{ text }] } });
    }
    const frames = framesOf(readLog(logPath));
    expect(frames.map((f) => [f.dir, f.rpc, f.id, f.method])).toEqual([
      ['c2s', 'request', 0, 'initialize'],
      ['s2c', 'response', 0, 'initialize'],
      ['c2s', 'request', 1, 'tools/call'],
      ['s2c', 'response', 1, 'tools/call'],
      ['c2s', 'request', 2, 'tools/call'],
      ['s2c', 'response', 2, 'tools/call'],
      ['c2s', 'request', 3, 'tools/call'],
      ['s2c', 'response', 3, 'tools/call'],
    ]);
    for (const f of frames.slice(2)) expect(f.raw).toContain(text);
    expect(frames.every((f) => !f.parse_error && !f.flags)).toBe(true);
    expect(sessionEnd(readLog(logPath)).invalid_frames).toEqual({ c2s: 0, s2c: 0 });
  }, 60_000);

  it('splits several frames in one chunk in both directions and matches every response', async () => {
    const logPath = path.join(tmp, 'batch.jsonl');
    const fake = startFault({ sink: createFileSink(logPath) });
    fake.send(
      initialize +
        json({ jsonrpc: '2.0', method: 'notifications/initialized' }) +
        call(1, 'echo', { text: 'one' }) +
        call(2, 'batch', { n: 4 }) +
        call(3, 'echo', { text: 'three' }),
    );
    await fake.waitFor(() => [1, 2, 3].every((id) => fake.response(id)), 'three responses');
    fake.end();
    await fake.handle.done;

    fake.expectByteIdentity();
    const records = readLog(logPath);
    const frames = framesOf(records);
    expect(frames.filter((f) => f.dir === 'c2s').map((f) => f.method)).toEqual([
      'initialize',
      'notifications/initialized',
      'tools/call',
      'tools/call',
      'tools/call',
    ]);
    const s2c = frames.filter((f) => f.dir === 's2c');
    expect(s2c.filter((f) => f.method === 'notifications/message')).toHaveLength(4);
    const responses = s2c.filter((f) => f.rpc === 'response');
    expect(responses.map((f) => [f.id, f.method])).toEqual([
      [0, 'initialize'],
      [1, 'tools/call'],
      [2, 'tools/call'],
      [3, 'tools/call'],
    ]);
    expect(responses.every((f) => typeof f.latency_ms === 'number')).toBe(true);
    expect(sessionEnd(records).in_flight_at_end).toBe(0);
  }, 60_000);
});

describe('wire-tap proxy faults: request ids', () => {
  it('pairs a server roots/list and a client tools/call that share id 1', async () => {
    const logPath = path.join(tmp, 'collide.jsonl');
    const fake = startFault({ sink: createFileSink(logPath) });
    fake.send(initialize);
    await fake.waitFor(() => fake.response(0) !== undefined, 'initialize');
    fake.send(call(1, 'ask_roots'));
    await fake.waitFor(() => fake.outText().includes('"method":"roots/list"'), 'roots/list id 1');
    const rootsReq = parseLines(fake.outText()).find((m) => m.method === 'roots/list');
    expect(rootsReq?.id).toBe(1);
    fake.send(json({ jsonrpc: '2.0', id: 1, result: { roots: [{ uri: 'file:///w/a' }] } }));
    await fake.waitFor(() => fake.response(1) !== undefined, 'tools/call id 1');
    expect(fake.response(1)).toMatchObject({ result: { content: [{ text: 'roots 1' }] } });
    fake.end();
    await fake.handle.done;

    fake.expectByteIdentity();
    const records = readLog(logPath);
    const ones = framesOf(records).filter((f) => f.id === 1);
    expect(ones.map((f) => [f.dir, f.rpc, f.method, f.flags ?? null])).toEqual([
      ['c2s', 'request', 'tools/call', null],
      ['s2c', 'request', 'roots/list', { cross_direction_in_flight: true }],
      ['c2s', 'response', 'roots/list', null],
      ['s2c', 'response', 'tools/call', null],
    ]);
    expect(ones[2].event).toEqual({ type: 'roots_list_result', roots: [{ uri: 'file:///w/a' }] });
    expect(ones[3].event).toMatchObject({ type: 'tool_result', name: 'ask_roots' });
    expect(sessionEnd(records).in_flight_at_end).toBe(0);
  }, 60_000);
});

describe('wire-tap proxy faults: backpressure', () => {
  it('honours backpressure from a slow host without buffering the burst or losing bytes', async () => {
    const logPath = path.join(tmp, 'slow-host.jsonl');
    const chunks: Buffer[] = [];
    let maxBuffered = 0;
    const slowHost = Object.assign(
      new Writable({
        highWaterMark: 16 * 1024,
        write(chunk: Buffer, _enc, cb) {
          chunks.push(chunk);
          setTimeout(cb, 1);
        },
      }),
      { chunks },
    );
    const fake = startFault({ sink: createFileSink(logPath), clientOut: slowHost });
    const sample = setInterval(() => {
      maxBuffered = Math.max(maxBuffered, slowHost.writableLength);
    }, 1);
    try {
      fake.send(initialize);
      await fake.waitFor(() => fake.response(0) !== undefined, 'initialize');
      const burst = 4 * 1024 * 1024;
      fake.send(call(1, 'burst', { bytes: burst }));
      await fake.waitFor(() => fake.response(1) !== undefined, 'burst response', 60_000);
      fake.end();
      await fake.handle.done;
    } finally {
      clearInterval(sample);
    }

    fake.expectByteIdentity();
    expect(fake.out().length).toBeGreaterThan(4 * 1024 * 1024);
    // pipe() stops reading the server once the host's buffer is full; without
    // that the whole 4 MiB burst would sit in the proxy.
    expect(maxBuffered).toBeLessThan(1024 * 1024);
    const records = readLog(logPath);
    const s2cBytes = framesOf(records)
      .filter((f) => f.dir === 's2c')
      .reduce((n, f) => n + f.bytes, 0);
    expect(s2cBytes).toBe(fake.out().length);
    expect(sessionEnd(records).dropped_records).toBe(0);
  }, 120_000);

  // In one write, the server reads the stall and the first echoes as one chunk, as it can
  // under load when it reads late.
  it.each(['separate writes', 'one write'])(
    'holds host writes while the server stops reading and delivers all of them in order (%s)',
    async (writes) => {
      const logPath = path.join(tmp, 'slow-server.jsonl');
      const fake = startFault({ sink: createFileSink(logPath) });
      fake.send(initialize);
      await fake.waitFor(() => fake.response(0) !== undefined, 'initialize');
      const stall = call(1, 'stall', { ms: 500 });
      if (writes === 'separate writes') fake.send(stall);
      const pad = 'p'.repeat(1024);
      let batch = writes === 'one write' ? stall : '';
      for (let id = 2; id < 1502; id++) batch += call(id, 'echo', { text: `${id}:${pad}` });
      fake.send(batch);
      await fake.waitFor(() => fake.response(1501) !== undefined, 'last echo', 60_000);
      fake.end();
      await fake.handle.done;

      fake.expectByteIdentity();
      const ids = parseLines(fake.outText())
        .filter((m) => m.method === undefined)
        .map((m) => m.id);
      expect(ids).toEqual(Array.from({ length: 1502 }, (_, i) => i));
      expect(sessionEnd(readLog(logPath)).in_flight_at_end).toBe(0);
    },
    120_000,
  );
});

describe('wire-tap proxy faults: cancellation', () => {
  it('records a client cancel and does not count the cancelled request as in flight', async () => {
    const logPath = path.join(tmp, 'cancel.jsonl');
    const fake = startFault({ sink: createFileSink(logPath) });
    fake.send(initialize);
    await fake.waitFor(() => fake.response(0) !== undefined, 'initialize');
    fake.send(call(7, 'slow', { ms: 300 }));
    fake.send(
      json({
        jsonrpc: '2.0',
        method: 'notifications/cancelled',
        params: { requestId: 7, reason: 'user' },
      }),
    );
    await fake.waitFor(() => fake.errText().includes('cancelled 7'), 'server saw cancel');
    await new Promise((r) => setTimeout(r, 500));
    fake.send(call(8, 'echo', { text: 'after cancel' }));
    await fake.waitFor(() => fake.response(8) !== undefined, 'echo after cancel');
    fake.end();
    const exit = await fake.handle.done;

    expect(exit.code).toBe(0);
    expect(fake.response(7)).toBeUndefined();
    fake.expectByteIdentity();
    const records = readLog(logPath);
    const cancel = framesOf(records).find((f) => f.event?.type === 'cancelled');
    expect(cancel).toMatchObject({ dir: 'c2s', event: { type: 'cancelled', request_id: 7 } });
    const stats = sessionEnd(records);
    expect(stats.in_flight_at_end).toBe(0);
    expect(stats.cancelled_in_flight_at_end).toBe(1);
  }, 60_000);

  it('matches a response that arrives after its cancel and flags it', async () => {
    const logPath = path.join(tmp, 'late.jsonl');
    const fake = startFault({ sink: createFileSink(logPath) });
    fake.send(initialize);
    await fake.waitFor(() => fake.response(0) !== undefined, 'initialize');
    fake.send(call(9, 'slow', { ms: 200, ignoreCancel: true }));
    fake.send(
      json({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 9 } }),
    );
    await fake.waitFor(() => fake.response(9) !== undefined, 'late response');
    fake.end();
    await fake.handle.done;

    fake.expectByteIdentity();
    const records = readLog(logPath);
    const late = framesOf(records).find((f) => f.dir === 's2c' && f.id === 9);
    expect(late).toMatchObject({
      rpc: 'response',
      method: 'tools/call',
      flags: { after_cancel: true },
    });
    const stats = sessionEnd(records);
    expect(stats.in_flight_at_end).toBe(0);
    expect(stats.cancelled_in_flight_at_end).toBe(0);
  }, 60_000);

  it('records a server-initiated cancel of its own roots/list', async () => {
    const logPath = path.join(tmp, 'server-cancel.jsonl');
    const fake = startFault({ sink: createFileSink(logPath) });
    fake.send(initialize);
    await fake.waitFor(() => fake.response(0) !== undefined, 'initialize');
    fake.send(call(1, 'server_cancel'));
    await fake.waitFor(() => fake.response(1) !== undefined, 'server_cancel reply');
    fake.end();
    await fake.handle.done;

    fake.expectByteIdentity();
    const records = readLog(logPath);
    const frames = framesOf(records);
    expect(frames.find((f) => f.event?.type === 'cancelled')).toMatchObject({
      dir: 's2c',
      event: { request_id: 1 },
    });
    const stats = sessionEnd(records);
    expect(stats.in_flight_at_end).toBe(0);
    expect(stats.cancelled_in_flight_at_end).toBe(1);
  }, 60_000);
});

describe('wire-tap proxy faults: unexpected exits and partial responses', () => {
  it('forwards a partial response at server exit exactly as the server wrote it, like a direct run', async () => {
    const logPath = path.join(tmp, 'partial.jsonl');
    const fake = startFault({ sink: createFileSink(logPath) });
    fake.send(initialize);
    await fake.waitFor(() => fake.response(0) !== undefined, 'initialize');
    fake.send(call(1, 'crash_partial', { code: 4 }));
    const exit = await fake.handle.done;

    const direct = startDirect();
    direct.send(initialize);
    await waitFor(() => direct.response(0) !== undefined, 'direct initialize');
    direct.send(call(1, 'crash_partial', { code: 4 }));
    const directExit = await direct.done;

    expect(exit).toEqual({ code: 4, signal: null, spawnError: null });
    expect(directExit).toEqual({ code: 4, signal: null });
    expect(fake.out().equals(direct.out())).toBe(true);
    fake.expectByteIdentity();
    const records = readLog(logPath);
    expect(records.find((r) => r.kind === 'partial_frame')).toMatchObject({
      dir: 's2c',
      raw: '{"jsonrpc":"2.0","id":1,"result":{"content":[',
    });
    expect(records.find((r) => r.kind === 'stderr' && r.partial)).toMatchObject({
      line: 'fatal: crashing mid-response',
    });
    expect(sessionEnd(records).in_flight_at_end).toBe(1);
  }, 60_000);

  it('survives the server exiting while the host keeps writing', async () => {
    const logPath = path.join(tmp, 'server-exit.jsonl');
    const fake = startFault({ sink: createFileSink(logPath) });
    fake.send(initialize);
    await fake.waitFor(() => fake.response(0) !== undefined, 'initialize');
    fake.send(call(1, 'exit_now', { code: 5 }));
    for (let id = 2; id < 50; id++) {
      fake.send(call(id, 'echo', { text: 'into the void' }));
      await new Promise((r) => setTimeout(r, 2));
    }
    const exit = await fake.handle.done;
    expect(exit).toEqual({ code: 5, signal: null, spawnError: null });
    expect(fake.out().equals(readTrace(fake.tracePath, 'out'))).toBe(true);
    const records = readLog(logPath);
    expect(records.find((r) => r.kind === 'exit')).toMatchObject({ code: 5 });
    expect(records.at(-1)?.kind).toBe('session_end');
  }, 60_000);

  it('records a partial host frame when the host exits mid-write, and the server sees the same bytes', async () => {
    const logPath = path.join(tmp, 'host-exit.jsonl');
    const fake = startFault({ sink: createFileSink(logPath) });
    fake.send(initialize);
    await fake.waitFor(() => fake.response(0) !== undefined, 'initialize');
    fake.send('{"jsonrpc":"2.0","id":1,"method":"tools/ca');
    fake.end();
    const exit = await fake.handle.done;

    expect(exit.code).toBe(0);
    fake.expectByteIdentity();
    expect(fake.errText()).toContain('bytes without newline');
    const records = readLog(logPath);
    expect(records.find((r) => r.kind === 'partial_frame')).toMatchObject({
      dir: 'c2s',
      raw: '{"jsonrpc":"2.0","id":1,"method":"tools/ca',
    });
    expect(records.at(-1)?.kind).toBe('session_end');
  }, 60_000);

  it('hands the server the broken pipe when the host stops reading mid-burst, like a direct run', async () => {
    // Host stdin stays open, so the session can only end through the server seeing the broken pipe.
    const logPath = path.join(tmp, 'host-gone.jsonl');
    const fake = startFault({ sink: createFileSink(logPath) });
    fake.send(initialize);
    await fake.waitFor(() => fake.response(0) !== undefined, 'initialize');
    fake.send(call(1, 'burst', { bytes: 4 * 1024 * 1024 }));
    fake.clientOut.destroy(Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }));
    const exit = await fake.handle.done;
    fake.end();

    const direct = startDirect();
    direct.send(initialize);
    await waitFor(() => direct.response(0) !== undefined, 'direct initialize');
    direct.send(call(1, 'burst', { bytes: 4 * 1024 * 1024 }));
    direct.child.stdout.destroy();
    const directExit = await direct.done;
    direct.child.stdin.end();

    expect(directExit).toEqual({ code: 32, signal: null });
    expect(exit).toEqual({ code: 32, signal: null, spawnError: null });
    expect(fake.errText()).toMatch(/^stdout \S+$/m);
    const records = readLog(logPath);
    expect(records.find((r) => r.kind === 'transport_error')).toMatchObject({
      stream: 'client_stdout',
      code: 'EPIPE',
    });
    expect(records.find((r) => r.kind === 'exit')).toMatchObject({ code: 32 });
    expect(records.at(-1)?.kind).toBe('session_end');
  }, 60_000);

  it('CLI: hands the server the broken pipe and exits with its code when the host vanishes', async () => {
    const logPath = path.join(tmp, 'cli-host-gone.jsonl');
    const proxy = spawn(
      process.execPath,
      [tsxCli, proxyMain, '--log', logPath, '--', process.execPath, tsxCli, faultServer],
      {
        cwd: repoRoot,
        env: { ...process.env, FAULT_EXIT_CODE: '6' },
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      },
    );
    proxy.stderr.resume();
    const done = new Promise<number | null>((resolve) => proxy.on('close', (c) => resolve(c)));
    let out = '';
    proxy.stdout.on('data', (c: Buffer) => (out += c.toString('utf8')));
    proxy.stdin.write(initialize);
    await waitFor(() => out.includes('"id":0'), 'initialize via CLI');
    // Stdin stays open: only the broken pipe reaching the server can end the session.
    proxy.stdin.write(call(1, 'burst', { bytes: 4 * 1024 * 1024 }));
    proxy.stdout.destroy();
    const code = await done;
    proxy.stdin.destroy();

    expect(code).toBe(32);
    const records = readLog(logPath);
    expect(records.find((r) => r.kind === 'transport_error')).toMatchObject({
      stream: 'client_stdout',
    });
    expect(records.find((r) => r.kind === 'exit')).toMatchObject({ code: 32 });
    expect(records.at(-1)?.kind).toBe('session_end');
  }, 60_000);
});

describe('wire-tap proxy faults: log-write failure', () => {
  it('keeps forwarding through a burst of failed writes and reports the gap on recovery', async () => {
    const logPath = path.join(tmp, 'gap.jsonl');
    const file = createFileSink(logPath);
    // Records 5 to 12 fail; a log_gap retry inside that window fails too but is not a record.
    let attempted = 0;
    let rejected = 0;
    const flaky: WireTapSink = {
      write(line) {
        const isGap = line.includes('"kind":"log_gap"');
        if (!isGap) attempted++;
        if (attempted >= 5 && rejected < 8) {
          if (!isGap) rejected++;
          throw new Error('ENOSPC: no space left on device');
        }
        file.write(line);
      },
      close: () => file.close?.(),
    };
    const fake = startFault({ sink: flaky });
    fake.send(initialize);
    await fake.waitFor(() => fake.response(0) !== undefined, 'initialize');
    for (let id = 1; id <= 6; id++) {
      fake.send(call(id, 'echo', { text: `e${id}` }));
      await fake.waitFor(() => fake.response(id) !== undefined, `echo ${id}`);
    }
    fake.end();
    const exit = await fake.handle.done;

    expect(exit.code).toBe(0);
    fake.expectByteIdentity();
    const records = readLog(logPath);
    const gap = records.find((r) => r.kind === 'log_gap');
    expect(gap).toMatchObject({ dropped: 8, error: 'ENOSPC: no space left on device' });
    const seqs = records.map((r) => r.seq);
    expect(seqs.at(-1)! + 1 - seqs.length).toBe(8);
    expect(sessionEnd(records).dropped_records).toBe(8);
  }, 60_000);

  it('CLI: an unwritable log path changes nothing the host or server sees', async () => {
    const badLog = path.join(tmp, 'no-such-dir', 'session.jsonl');
    const runOnce = async (viaProxy: boolean) => {
      const args = viaProxy
        ? [tsxCli, proxyMain, '--log', badLog, '--', process.execPath, tsxCli, faultServer]
        : [tsxCli, faultServer];
      const child = spawn(process.execPath, args, {
        cwd: repoRoot,
        env: { ...process.env, FAULT_EXIT_CODE: '0' },
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
      child.stderr.resume();
      let out = '';
      child.stdout.on('data', (c: Buffer) => (out += c.toString('utf8')));
      const done = new Promise<number | null>((resolve) => child.on('close', (c) => resolve(c)));
      child.stdin.write(initialize);
      await waitFor(() => out.includes('"id":0'), 'initialize');
      child.stdin.write(call(1, 'batch', { n: 2 }) + call(2, 'echo', { text: 'ok' }));
      await waitFor(() => out.includes('"id":2'), 'echo');
      child.stdin.end();
      return { code: await done, out };
    };
    const proxied = await runOnce(true);
    const direct = await runOnce(false);
    expect(proxied).toEqual(direct);
    expect(fs.existsSync(badLog)).toBe(false);
  }, 60_000);
});
