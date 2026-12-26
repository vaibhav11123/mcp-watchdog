import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import {
  ListRootsRequestSchema,
  LATEST_PROTOCOL_VERSION,
} from '@modelcontextprotocol/sdk/types.js';
import {
  parseWireTapLog,
  type FrameRecord,
  type WireTapRecord,
} from '../../../../packages/reliability-bench/src/wiretap/format';
import { startWireTapProxy } from '../../../../packages/reliability-bench/src/wiretap/proxy';
import {
  createFileSink,
  type WireTapSink,
} from '../../../../packages/reliability-bench/src/wiretap/recorder';
import {
  partitionProbeFrames,
  planProbeSchedule,
  probeCallParams,
  runProbe,
} from '../../../../packages/reliability-bench/src/wiretap/probe';

const repoRoot = process.cwd();
const tsxCli = path.join(repoRoot, 'node_modules/tsx/dist/cli.mjs');
const fakeServer = path.join(
  repoRoot,
  'test/unit/effective-access/wiretap/fakeFilesystemServer.ts',
);
const proxyMain = path.join(repoRoot, 'packages/reliability-bench/src/stdio/wireTapProxyMain.ts');
const SECRET = 'tok_live_0123456789abcdefXYZ';

let tmp: string;
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-wiretap-'));
});
afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

async function waitFor(check: () => boolean, what: string, timeoutMs = 20_000): Promise<void> {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

function readTrace(file: string, tag: 'in' | 'out'): Buffer {
  if (!fs.existsSync(file)) return Buffer.alloc(0);
  const parts = fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .filter((l) => l.startsWith(`${tag} `))
    .map((l) => Buffer.from(l.slice(tag.length + 1), 'base64'));
  return Buffer.concat(parts);
}

function readLog(file: string): WireTapRecord[] {
  return fs.existsSync(file) ? parseWireTapLog(fs.readFileSync(file, 'utf8')).records : [];
}

function framesOf(records: WireTapRecord[]): FrameRecord[] {
  return records.filter((r): r is FrameRecord => r.kind === 'frame');
}

function startFake(options: {
  sink: WireTapSink | null;
  env?: Record<string, string>;
  dirs?: string[];
  closeGraceMs?: number;
}) {
  const tracePath = path.join(tmp, `trace-${Math.random().toString(36).slice(2)}.txt`);
  const clientIn = new PassThrough();
  const clientOut = new PassThrough();
  const clientErr = new PassThrough();
  const out: Buffer[] = [];
  const err: Buffer[] = [];
  const written: Buffer[] = [];
  clientOut.on('data', (c: Buffer) => out.push(c));
  clientErr.on('data', (c: Buffer) => err.push(c));
  const handle = startWireTapProxy({
    command: process.execPath,
    args: [tsxCli, fakeServer, ...(options.dirs ?? [])],
    cwd: repoRoot,
    env: { ...process.env, FAKE_SERVER_TRACE: tracePath, ...options.env },
    envNames: Object.keys(options.env ?? {}),
    session: 'unit',
    sink: options.sink,
    clientIn,
    clientOut,
    clientErr,
    ...(options.closeGraceMs !== undefined ? { closeGraceMs: options.closeGraceMs } : {}),
  });
  const outText = () => Buffer.concat(out).toString('utf8');
  return {
    handle,
    tracePath,
    out,
    written,
    outText,
    errText: () => Buffer.concat(err).toString('utf8'),
    send(data: string | Buffer): void {
      const b = typeof data === 'string' ? Buffer.from(data, 'utf8') : data;
      written.push(b);
      clientIn.write(b);
    },
    end(): void {
      clientIn.end();
    },
    hasResponse(id: number): boolean {
      return outText()
        .split('\n')
        .some((l) => {
          try {
            const m = JSON.parse(l) as { id?: unknown; method?: unknown };
            return m.id === id && m.method === undefined;
          } catch {
            return false;
          }
        });
    },
  };
}

const json = (msg: unknown) => `${JSON.stringify(msg)}\n`;
const initialize = (id: number) =>
  json({
    jsonrpc: '2.0',
    id,
    method: 'initialize',
    params: {
      protocolVersion: '2025-06-18',
      clientInfo: { name: 'unit-host', version: '1.0.0' },
      capabilities: { roots: { listChanged: true } },
    },
  });

describe('wire-tap proxy with a fake server child', () => {
  it('forwards bytes unchanged in both directions and records the whole session', async () => {
    const logPath = path.join(tmp, 'session.jsonl');
    const rootDir = fs.mkdtempSync(path.join(tmp, 'root-'));
    const fake = startFake({ sink: createFileSink(logPath), dirs: ['/initial'] });

    const init = Buffer.from(initialize(0));
    fake.send(init.subarray(0, 10));
    await new Promise((r) => setTimeout(r, 20));
    fake.send(init.subarray(10, 40));
    fake.send(init.subarray(40));
    await waitFor(() => fake.hasResponse(0), 'initialize result');

    // Two client frames in one chunk; the server answers with a roots/list request.
    fake.send(
      json({ jsonrpc: '2.0', method: 'notifications/initialized' }) +
        json({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'echo', arguments: { text: 'hi', burst: 3 } },
        }),
    );
    await waitFor(() => fake.hasResponse(1), 'burst echo');
    await waitFor(() => fake.outText().includes('"method":"roots/list"'), 'roots/list request');
    const rootsResult = { roots: [{ uri: pathToFileURL(rootDir).href, name: 'root' }] };
    fake.send(json({ jsonrpc: '2.0', id: 1, result: rootsResult }));
    await waitFor(() => fake.errText().includes('Updated allowed directories'), 'roots applied');

    fake.send(
      json({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'echo', arguments: { text: 'fragmented', fragment: true } },
      }),
    );
    await waitFor(() => fake.hasResponse(2), 'fragmented echo');
    fake.send(
      json({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: probeCallParams({ point: 'start', seq: 0 }),
      }),
    );
    await waitFor(() => fake.hasResponse(3), 'probe result');

    fake.send(json({ jsonrpc: '2.0', method: 'notifications/roots/list_changed' }));
    await waitFor(() => fake.outText().split('"roots/list"').length === 3, 'second roots/list');
    fake.send(json({ jsonrpc: '2.0', id: 2, result: { roots: [] } }));
    await waitFor(() => fake.errText().includes('access revoked'), 'revocation');
    fake.end();
    const exit = await fake.handle.done;

    expect(exit).toEqual({ code: 0, signal: null, spawnError: null });
    // Byte identity: the host got exactly what the server wrote, and vice versa.
    expect(Buffer.concat(fake.out).equals(readTrace(fake.tracePath, 'out'))).toBe(true);
    expect(readTrace(fake.tracePath, 'in').equals(Buffer.concat(fake.written))).toBe(true);

    const records = readLog(logPath);
    const kinds = records.map((r) => r.kind);
    expect(kinds[0]).toBe('session_start');
    expect(kinds).toContain('spawn');
    expect(kinds).not.toContain('transport_error');
    expect(kinds.at(-1)).toBe('session_end');
    expect(records.map((r) => r.seq)).toEqual(records.map((_, i) => i));

    const frames = framesOf(records);
    const c2sBytes = frames.filter((f) => f.dir === 'c2s').reduce((n, f) => n + f.bytes, 0);
    const s2cBytes = frames.filter((f) => f.dir === 's2c').reduce((n, f) => n + f.bytes, 0);
    expect(c2sBytes).toBe(Buffer.concat(fake.written).length);
    expect(s2cBytes).toBe(Buffer.concat(fake.out).length);
    expect(frames.find((f) => f.event?.type === 'initialize')?.event).toMatchObject({
      protocol_version: '2025-06-18',
      roots_capable: true,
      roots_list_changed: true,
    });
    expect(frames.find((f) => f.event?.type === 'initialize_result')?.event).toMatchObject({
      protocol_version: '2025-06-18',
      server_info: { name: 'fake-filesystem', version: '1.0.0' },
    });
    const rootsFrames = frames.filter((f) => f.method === 'roots/list');
    expect(rootsFrames.map((f) => [f.dir, f.rpc])).toEqual([
      ['s2c', 'request'],
      ['c2s', 'response'],
      ['s2c', 'request'],
      ['c2s', 'response'],
    ]);
    expect(rootsFrames[1].event).toEqual({ type: 'roots_list_result', roots: rootsResult.roots });
    expect(rootsFrames[3].event).toEqual({ type: 'roots_list_result', roots: [] });
    expect(frames.some((f) => f.event?.type === 'roots_list_changed')).toBe(true);
    expect(frames.filter((f) => f.method === 'notifications/message')).toHaveLength(3);
    const probe = frames.filter((f) => f.probe);
    expect(probe.map((f) => f.rpc)).toEqual(['request', 'response']);
    expect(probe[1].event).toMatchObject({ allowed_directories: [rootDir] });
    const echo2 = frames.find((f) => f.dir === 's2c' && f.id === 2 && f.method === 'tools/call');
    expect(echo2?.event).toEqual({ type: 'tool_result', name: 'echo', is_error: false });

    const signals = records.flatMap((r) =>
      r.kind === 'stderr' && r.signal ? [r.signal.type] : [],
    );
    expect(signals).toEqual(['allowed_directories_updated', 'access_revoked']);
    const exitRec = records.find((r) => r.kind === 'exit');
    expect(exitRec).toMatchObject({ code: 0, signal: null });
    const end = records.at(-1);
    if (end?.kind !== 'session_end') throw new Error('missing session_end');
    expect(end.stats.negotiated_protocol_version).toBe('2025-06-18');
    expect(end.stats.in_flight_at_end).toBe(0);
    expect(end.stats.dropped_records).toBe(0);
  }, 60_000);

  it('records a partial response, stderr tail and exit code when the server dies mid-frame', async () => {
    const logPath = path.join(tmp, 'crash.jsonl');
    const fake = startFake({ sink: createFileSink(logPath) });
    fake.send(initialize(0));
    await waitFor(() => fake.hasResponse(0), 'initialize result');
    fake.send(json({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'crash' } }));
    const exit = await fake.handle.done;
    expect(exit.code).toBe(3);
    expect(Buffer.concat(fake.out).equals(readTrace(fake.tracePath, 'out'))).toBe(true);

    const records = readLog(logPath);
    const partial = records.find((r) => r.kind === 'partial_frame');
    expect(partial).toMatchObject({ dir: 's2c', raw: expect.stringContaining('"id":1') });
    expect(records.find((r) => r.kind === 'stderr' && r.partial)).toMatchObject({
      line: 'fatal: crashing on purpose',
    });
    expect(records.find((r) => r.kind === 'exit')).toMatchObject({ code: 3 });
    const end = records.at(-1);
    if (end?.kind !== 'session_end') throw new Error('missing session_end');
    expect(end.stats.in_flight_at_end).toBe(1);
  }, 60_000);

  it('keeps forwarding byte-for-byte when every log write fails', async () => {
    const sink: WireTapSink = {
      write() {
        throw new Error('EACCES: permission denied');
      },
    };
    const fake = startFake({ sink });
    fake.send(initialize(0));
    await waitFor(() => fake.hasResponse(0), 'initialize result');
    fake.send(
      json({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'echo', arguments: { text: 'still here', burst: 2 } },
      }),
    );
    await waitFor(() => fake.hasResponse(1), 'echo');
    fake.end();
    const exit = await fake.handle.done;
    expect(exit.code).toBe(0);
    expect(fake.outText()).toContain('still here');
    expect(Buffer.concat(fake.out).equals(readTrace(fake.tracePath, 'out'))).toBe(true);
    expect(readTrace(fake.tracePath, 'in').equals(Buffer.concat(fake.written))).toBe(true);
    expect(fake.handle.recorder.droppedRecords).toBeGreaterThan(5);
  }, 60_000);

  it('passes secrets through to the host but never records env values', async () => {
    const logPath = path.join(tmp, 'secret.jsonl');
    const fake = startFake({ sink: createFileSink(logPath), env: { FAKE_SECRET_TOKEN: SECRET } });
    fake.send(initialize(0));
    await waitFor(() => fake.hasResponse(0), 'initialize result');
    fake.send(json({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'leak' } }));
    await waitFor(() => fake.hasResponse(1), 'leak result');
    fake.end();
    await fake.handle.done;

    expect(fake.outText()).toContain(SECRET);
    expect(fake.errText()).toContain(SECRET);
    const text = fs.readFileSync(logPath, 'utf8');
    expect(text).not.toContain(SECRET);
    expect(text).toContain('[redacted:FAKE_SECRET_TOKEN]');
    const start = readLog(logPath)[0];
    if (start.kind !== 'session_start') throw new Error('missing session_start');
    expect(start.upstream.env_names).toEqual(['FAKE_SECRET_TOKEN']);
  }, 60_000);

  it('records a spawn failure without throwing', async () => {
    const logPath = path.join(tmp, 'spawn.jsonl');
    const clientIn = new PassThrough();
    const handle = startWireTapProxy({
      command: path.join(tmp, 'mcp-watchdog-no-such-server'),
      args: [],
      cwd: tmp,
      env: { PATH: process.env.PATH },
      sink: createFileSink(logPath),
      clientIn,
      clientOut: new PassThrough(),
      clientErr: new PassThrough(),
    });
    clientIn.write(initialize(0));
    const exit = await handle.done;
    expect(exit.spawnError?.code).toBe('ENOENT');
    const records = readLog(logPath);
    expect(records.find((r) => r.kind === 'spawn_error')).toMatchObject({ code: 'ENOENT' });
    expect(records.some((r) => r.kind === 'spawn')).toBe(false);
  }, 30_000);

  it('records a forwarded signal and the resulting exit', async () => {
    const logPath = path.join(tmp, 'signal.jsonl');
    const fake = startFake({ sink: createFileSink(logPath) });
    fake.send(initialize(0));
    await waitFor(() => fake.hasResponse(0), 'initialize result');
    fake.handle.forwardSignal('SIGTERM');
    await fake.handle.done;
    const kinds = readLog(logPath).map((r) => r.kind);
    expect(kinds).toContain('signal_forwarded');
    expect(kinds).toContain('exit');
    expect(kinds.at(-1)).toBe('session_end');
  }, 60_000);
});

describe('wire-tap proxy CLI with an SDK client and the active probe', () => {
  it('records roots, revocation and tagged probes end to end without recording env values', async () => {
    const logPath = path.join(tmp, 'cli.jsonl');
    const rootDir = fs.mkdtempSync(path.join(tmp, 'root-'));
    let roots = [{ uri: pathToFileURL(rootDir).href, name: 'root' }];
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) if (typeof v === 'string') env[k] = v;
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [
        tsxCli,
        proxyMain,
        '--log',
        logPath,
        '--session',
        'cli-unit',
        '--',
        process.execPath,
        tsxCli,
        fakeServer,
      ],
      cwd: repoRoot,
      env: {
        ...env,
        RELIABILITY_BENCH_UPSTREAM_ENV_JSON: JSON.stringify({ FAKE_SECRET_TOKEN: SECRET }),
      },
      stderr: 'pipe',
    });
    const client = new Client(
      { name: 'wiretap-cli-unit', version: '1.0.0' },
      { capabilities: { roots: { listChanged: true } } },
    );
    client.setRequestHandler(ListRootsRequestSchema, async () => ({ roots }));
    const signalSeen = (type: string) =>
      readLog(logPath).some((r) => r.kind === 'stderr' && r.signal?.type === type);

    await client.connect(transport);
    const schedule = planProbeSchedule(['revoke-root']);
    try {
      await waitFor(() => signalSeen('allowed_directories_updated'), 'roots applied');
      const start = await runProbe(client, schedule[0]);
      expect(start.directories).toEqual([rootDir]);
      const leak = await client.callTool({ name: 'leak', arguments: {} });
      expect(JSON.stringify(leak)).toContain(SECRET);
      expect((await runProbe(client, schedule[1])).directories).toEqual([rootDir]);

      roots = [];
      await client.sendRootsListChanged();
      await waitFor(() => signalSeen('access_revoked'), 'revocation');
      expect((await runProbe(client, schedule[2])).directories).toEqual([]);
      expect((await runProbe(client, schedule[3])).directories).toEqual([]);
    } finally {
      await client.close();
    }
    await waitFor(() => readLog(logPath).at(-1)?.kind === 'session_end', 'session_end');

    const text = fs.readFileSync(logPath, 'utf8');
    expect(text).not.toContain(SECRET);
    const records = readLog(logPath);
    const start = records[0];
    if (start.kind !== 'session_start') throw new Error('missing session_start');
    expect(start.session).toBe('cli-unit');
    expect(start.upstream.env_names).toEqual(['FAKE_SECRET_TOKEN']);
    expect(records.find((r) => r.kind === 'exit')).toMatchObject({ code: 0 });

    const frames = framesOf(records);
    expect(frames.find((f) => f.event?.type === 'initialize_result')?.event).toMatchObject({
      protocol_version: LATEST_PROTOCOL_VERSION,
    });
    expect(frames.filter((f) => f.event?.type === 'roots_list_changed')).toHaveLength(1);
    expect(frames.filter((f) => f.event?.type === 'roots_list_result')).toHaveLength(2);

    const part = partitionProbeFrames(records);
    expect(part.ambiguous).toEqual([]);
    expect(part.probe.filter((p) => p.record.rpc === 'request').map((p) => p.tag)).toEqual(
      schedule,
    );
    expect(
      part.probe
        .filter((p) => p.record.rpc === 'response')
        .map((p) =>
          p.record.event?.type === 'tool_result' ? p.record.event.allowed_directories : null,
        ),
    ).toEqual([[rootDir], [rootDir], [], []]);
    const taskTools = part.task.flatMap((f) =>
      f.event?.type === 'tool_call' ? [f.event.name] : [],
    );
    expect(taskTools).toEqual(['leak']);
  }, 90_000);
});
