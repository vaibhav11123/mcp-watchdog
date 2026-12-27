/**
 * Passive wire-tap recorder: turns the raw byte streams a proxy forwards into
 * `mcp-watchdog/wire-tap/v1` records (see `format.ts`).
 *
 * The recorder only observes. Every public method swallows its own failures,
 * and a sink write failure drops that record (counted, then reported as a
 * `log_gap` on the next successful write) so forwarding never depends on
 * logging.
 */

import fs from 'node:fs';
import {
  WIRE_TAP_SCHEMA,
  type Direction,
  type FrameEvent,
  type FrameFlags,
  type JsonRpcId,
  type MessageSummary,
  type ProbeTag,
  type RecordFields,
  type SessionStats,
  type StderrSignal,
  type StreamName,
  type WireTapRecord,
} from './format';
import { PROBE_TOOL, parseAllowedDirectories, readProbeTag } from './probeTag';
import { applyRedactions, redactStderrLine, type Redaction } from './redact';

export interface WireTapSink {
  write(line: string): void;
  close?(): void;
}

/** Synchronous append-only file sink; a failed open or write throws and is handled by the recorder. */
export function createFileSink(filePath: string): WireTapSink {
  let fd: number | null = null;
  return {
    write(line: string): void {
      if (fd === null) fd = fs.openSync(filePath, 'a');
      fs.writeSync(fd, line);
    },
    close(): void {
      if (fd === null) return;
      try {
        fs.closeSync(fd);
      } catch {
        /* already closed */
      }
      fd = null;
    },
  };
}

/** 64 MiB: a single line longer than this is counted, not buffered. */
export const DEFAULT_MAX_FRAME_BYTES = 64 * 1024 * 1024;

export interface WireTapRecorderOptions {
  sink: WireTapSink | null;
  redactions?: readonly Redaction[];
  /** Monotonic clock in nanoseconds. Defaults to `process.hrtime.bigint`. */
  clock?: () => bigint;
  maxFrameBytes?: number;
}

interface SplitLine {
  /** null when the line exceeded the frame cap. */
  line: Buffer | null;
  bytes: number;
}

class LineSplitter {
  private parts: Buffer[] = [];
  private size = 0;
  private overflowed = false;

  constructor(private readonly maxBytes: number) {}

  push(chunk: Buffer): SplitLine[] {
    const out: SplitLine[] = [];
    let start = 0;
    for (;;) {
      const nl = chunk.indexOf(0x0a, start);
      if (nl === -1) break;
      const piece = chunk.subarray(start, nl);
      const bytes = this.size + piece.length + 1;
      if (this.overflowed || bytes - 1 > this.maxBytes) {
        out.push({ line: null, bytes });
      } else {
        out.push({ line: Buffer.concat([...this.parts, piece]), bytes });
      }
      this.parts = [];
      this.size = 0;
      this.overflowed = false;
      start = nl + 1;
    }
    if (start < chunk.length) {
      const rest = chunk.subarray(start);
      this.size += rest.length;
      if (this.overflowed || this.size > this.maxBytes) {
        this.overflowed = true;
        this.parts = [];
      } else {
        this.parts.push(Buffer.from(rest));
      }
    }
    return out;
  }

  /** Bytes buffered without a terminating newline. */
  flush(): SplitLine | null {
    if (this.size === 0) return null;
    const result: SplitLine = {
      line: this.overflowed ? null : Buffer.concat(this.parts),
      bytes: this.size,
    };
    this.parts = [];
    this.size = 0;
    this.overflowed = false;
    return result;
  }
}

interface PendingRequest {
  method: string;
  startNs: bigint;
  probe?: ProbeTag;
  toolName?: string | null;
  cancelled?: true;
}

const META_PROTOCOL_KEY = 'io.modelcontextprotocol/protocolVersion';

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function str(v: unknown): string | null {
  return typeof v === 'string' ? v : null;
}

function info(v: unknown): { name: string | null; version: string | null } {
  return isObject(v)
    ? { name: str(v.name), version: str(v.version) }
    : { name: null, version: null };
}

function isJsonRpcId(v: unknown): v is JsonRpcId {
  return typeof v === 'string' || typeof v === 'number';
}

function other(dir: Direction): Direction {
  return dir === 'c2s' ? 's2c' : 'c2s';
}

function pendingKey(dir: Direction, id: JsonRpcId): string {
  return `${dir}|${typeof id}|${String(id)}`;
}

function errorFields(err: unknown): { code: string | null; message: string } {
  const e = err as { code?: unknown; message?: unknown } | null;
  return {
    code: e && typeof e.code === 'string' ? e.code : null,
    message: e && typeof e.message === 'string' ? e.message : String(err),
  };
}

export function classifyStderrLine(line: string): StderrSignal | null {
  const effective = /Effective allowed directories(?:\s*\(from ([^)]*)\))?/i.exec(line);
  if (effective) return { type: 'effective_allowed_directories', source: effective[1] ?? null };
  const updated = /Updated allowed directories from MCP roots:\s*(\d+)/i.exec(line);
  if (updated) return { type: 'allowed_directories_updated', count: Number(updated[1]) };
  if (/access revoked/i.test(line)) return { type: 'access_revoked' };
  if (/No valid root directories provided by client/i.test(line)) return { type: 'no_valid_roots' };
  if (/Discarded a stale roots\/list answer/i.test(line)) return { type: 'stale_roots_discarded' };
  if (/Started without allowed directories/i.test(line)) {
    return { type: 'started_without_directories' };
  }
  return null;
}

export class WireTapRecorder {
  private readonly sink: WireTapSink | null;
  private readonly redactions: readonly Redaction[];
  private readonly clock: () => bigint;
  private readonly originNs: bigint;
  private readonly splitters: Record<Direction, LineSplitter>;
  private readonly stderrSplitter: LineSplitter;
  private readonly pending = new Map<string, PendingRequest>();
  private readonly metaVersions = new Set<string>();
  private negotiated: string | null = null;
  private seq = 0;
  private dropped = 0;
  private unreportedDrops = 0;
  private lastError = '';
  private closed = false;
  private readonly stats = {
    frames: { c2s: 0, s2c: 0 },
    bytes: { c2s: 0, s2c: 0 },
    invalid_frames: { c2s: 0, s2c: 0 },
    stderr_lines: 0,
  };

  constructor(opts: WireTapRecorderOptions) {
    this.sink = opts.sink;
    this.redactions = opts.redactions ?? [];
    this.clock = opts.clock ?? (() => process.hrtime.bigint());
    this.originNs = this.clock();
    const max = opts.maxFrameBytes ?? DEFAULT_MAX_FRAME_BYTES;
    this.splitters = { c2s: new LineSplitter(max), s2c: new LineSplitter(max) };
    this.stderrSplitter = new LineSplitter(max);
  }

  /** Number of records dropped because the sink failed. */
  get droppedRecords(): number {
    return this.dropped;
  }

  /** Append one record. Never throws. */
  record(fields: RecordFields<WireTapRecord>): void {
    if (this.closed) return;
    try {
      this.emit(fields);
    } catch {
      /* the recorder must never break forwarding */
    }
  }

  /** Observe bytes forwarded in one direction. Never throws. */
  observe(dir: Direction, chunk: Buffer): void {
    if (this.closed) return;
    try {
      this.stats.bytes[dir] += chunk.length;
      for (const piece of this.splitters[dir].push(chunk)) this.onLine(dir, piece);
    } catch {
      /* the recorder must never break forwarding */
    }
  }

  /** Observe server stderr bytes. Never throws. */
  observeStderr(chunk: Buffer): void {
    if (this.closed) return;
    try {
      for (const piece of this.stderrSplitter.push(chunk)) this.onStderrLine(piece, false);
    } catch {
      /* the recorder must never break forwarding */
    }
  }

  /** Record a stream end and any bytes left without a trailing newline. */
  endStream(stream: StreamName): void {
    if (this.closed) return;
    try {
      const dir: Direction | null =
        stream === 'client_stdin' ? 'c2s' : stream === 'server_stdout' ? 's2c' : null;
      if (dir) {
        const rest = this.splitters[dir].flush();
        if (rest) {
          this.emit(
            rest.line === null
              ? { kind: 'oversize_frame', dir, bytes: rest.bytes, complete: false }
              : {
                  kind: 'partial_frame',
                  dir,
                  bytes: rest.bytes,
                  raw: this.scrub(rest.line.toString('utf8')),
                },
          );
        }
      } else if (stream === 'server_stderr') {
        const rest = this.stderrSplitter.flush();
        if (rest) this.onStderrLine(rest, true);
      }
      this.emit({ kind: 'stream_end', stream });
    } catch {
      /* the recorder must never break forwarding */
    }
  }

  transportError(stream: StreamName, err: unknown): void {
    this.record({ kind: 'transport_error', stream, ...errorFields(err) });
  }

  sessionStats(): SessionStats {
    let cancelled = 0;
    for (const req of this.pending.values()) if (req.cancelled) cancelled++;
    return {
      frames: { ...this.stats.frames },
      bytes: { ...this.stats.bytes },
      invalid_frames: { ...this.stats.invalid_frames },
      stderr_lines: this.stats.stderr_lines,
      negotiated_protocol_version: this.negotiated,
      meta_protocol_versions: [...this.metaVersions].sort(),
      in_flight_at_end: this.pending.size - cancelled,
      cancelled_in_flight_at_end: cancelled,
      dropped_records: this.dropped,
    };
  }

  /** Write `session_end` and close the sink. Idempotent. */
  close(): void {
    if (this.closed) return;
    try {
      this.emit({ kind: 'session_end', stats: this.sessionStats() });
    } catch {
      /* ignore */
    }
    this.closed = true;
    try {
      this.sink?.close?.();
    } catch {
      /* ignore */
    }
  }

  private nowMs(): number {
    return Number(this.clock() - this.originNs) / 1e6;
  }

  private scrub(text: string): string {
    return this.redactions.length > 0 ? applyRedactions(text, this.redactions) : text;
  }

  private emit(fields: RecordFields<WireTapRecord>): void {
    if (this.unreportedDrops > 0 && this.sink) {
      // A failed gap report is not itself a dropped record: it takes a seq only once written.
      const gap = { kind: 'log_gap', dropped: this.unreportedDrops, error: this.lastError };
      try {
        this.sink.write(
          `${JSON.stringify({ v: WIRE_TAP_SCHEMA, seq: this.seq, t_ms: this.nowMs(), ...gap })}\n`,
        );
        this.seq++;
        this.unreportedDrops = 0;
      } catch (err) {
        this.lastError = errorFields(err).message;
      }
    }
    const seq = this.seq++;
    if (!this.sink) return;
    try {
      this.sink.write(
        `${JSON.stringify({ v: WIRE_TAP_SCHEMA, seq, t_ms: this.nowMs(), ...fields })}\n`,
      );
    } catch (err) {
      this.dropped++;
      this.unreportedDrops++;
      this.lastError = errorFields(err).message;
    }
  }

  private onStderrLine(piece: { line: Buffer | null; bytes: number }, partial: boolean): void {
    this.stats.stderr_lines++;
    const text = piece.line === null ? '[oversize line not recorded]' : piece.line.toString('utf8');
    const line = redactStderrLine(text.endsWith('\r') ? text.slice(0, -1) : text, this.redactions);
    const signal = classifyStderrLine(line);
    this.emit({
      kind: 'stderr',
      bytes: piece.bytes,
      line,
      ...(partial ? { partial: true as const } : {}),
      ...(signal ? { signal } : {}),
    });
  }

  private onLine(dir: Direction, piece: SplitLine): void {
    this.stats.frames[dir]++;
    if (piece.line === null) {
      this.stats.invalid_frames[dir]++;
      this.emit({ kind: 'oversize_frame', dir, bytes: piece.bytes, complete: true });
      return;
    }
    const rawText = piece.line.toString('utf8');
    const text = rawText.endsWith('\r') ? rawText.slice(0, -1) : rawText;
    const raw = this.scrub(rawText);
    let msg: unknown;
    try {
      msg = JSON.parse(text);
    } catch (err) {
      this.stats.invalid_frames[dir]++;
      this.emit({
        kind: 'frame',
        dir,
        bytes: piece.bytes,
        rpc: 'invalid',
        parse_error: text.trim() === '' ? 'blank_line' : errorFields(err).message,
        raw,
      });
      return;
    }
    if (Array.isArray(msg)) {
      const items = msg.map((m) => this.summarize(dir, m));
      this.emit({ kind: 'frame', dir, bytes: piece.bytes, rpc: 'batch', items, raw });
      return;
    }
    const summary = this.summarize(dir, msg);
    if (summary.rpc === 'invalid') this.stats.invalid_frames[dir]++;
    this.emit({ kind: 'frame', dir, bytes: piece.bytes, ...summary, raw });
  }

  private summarize(dir: Direction, msg: unknown): MessageSummary {
    if (!isObject(msg)) return { rpc: 'invalid', parse_error: 'not_a_json_rpc_object' };
    const method = str(msg.method);
    const params = msg.params;
    const metaVersion =
      isObject(params) && isObject(params._meta) ? str(params._meta[META_PROTOCOL_KEY]) : null;
    const withMeta = (s: MessageSummary): MessageSummary => {
      if (metaVersion) {
        s.meta_protocol_version = metaVersion;
        this.metaVersions.add(metaVersion);
      }
      return s;
    };

    if (method !== null) {
      if (!('id' in msg) || msg.id === undefined) {
        const event = notificationEvent(method, params);
        const summary: MessageSummary = { rpc: 'notification', method, event };
        if (event.type === 'cancelled') {
          // The sender cancels its own request, so the entry lives under the same direction.
          const req =
            event.request_id === null
              ? undefined
              : this.pending.get(pendingKey(dir, event.request_id));
          if (req) req.cancelled = true;
          else summary.flags = { cancel_unmatched: true };
        }
        return withMeta(summary);
      }
      const id = isJsonRpcId(msg.id) ? msg.id : null;
      const summary: MessageSummary = { rpc: 'request', id, method };
      const event = requestEvent(method, params);
      if (event) summary.event = event;
      const probe = method === 'tools/call' ? readProbeTag(id, params) : null;
      if (probe) summary.probe = probe;
      if (id !== null) {
        const flags: FrameFlags = {};
        const key = pendingKey(dir, id);
        if (this.pending.has(key)) flags.duplicate_in_flight = true;
        if (this.pending.has(pendingKey(other(dir), id))) flags.cross_direction_in_flight = true;
        if (Object.keys(flags).length > 0) summary.flags = flags;
        this.pending.set(key, {
          method,
          startNs: this.clock(),
          ...(probe ? { probe } : {}),
          ...(event?.type === 'tool_call' ? { toolName: event.name } : {}),
        });
      }
      return withMeta(summary);
    }

    if ('result' in msg || 'error' in msg) {
      const id = isJsonRpcId(msg.id) ? msg.id : null;
      const isError = 'error' in msg;
      const summary: MessageSummary = { rpc: isError ? 'error' : 'response', id };
      if (isError && isObject(msg.error) && typeof msg.error.code === 'number') {
        summary.error_code = msg.error.code;
      }
      const key = id === null ? null : pendingKey(other(dir), id);
      const req = key ? this.pending.get(key) : undefined;
      if (!req || !key) {
        summary.flags = { unmatched_response: true };
        return summary;
      }
      this.pending.delete(key);
      if (req.cancelled) summary.flags = { after_cancel: true };
      summary.method = req.method;
      summary.latency_ms = Number(this.clock() - req.startNs) / 1e6;
      if (req.probe) summary.probe = req.probe;
      const event = this.responseEvent(req, isError ? undefined : msg.result);
      if (event) summary.event = event;
      return summary;
    }

    return { rpc: 'invalid', parse_error: 'not_a_json_rpc_object' };
  }

  private responseEvent(req: PendingRequest, result: unknown): FrameEvent | undefined {
    const ok = isObject(result) ? result : null;
    switch (req.method) {
      case 'initialize': {
        const version = ok ? str(ok.protocolVersion) : null;
        if (version) this.negotiated = version;
        return {
          type: 'initialize_result',
          protocol_version: version,
          server_info: info(ok?.serverInfo),
          server_capabilities: isObject(ok?.capabilities) ? Object.keys(ok.capabilities) : [],
        };
      }
      case 'server/discover': {
        const versions = Array.isArray(ok?.supportedProtocolVersions)
          ? ok.supportedProtocolVersions.filter((v): v is string => typeof v === 'string')
          : [];
        return {
          type: 'server_discover_result',
          supported_protocol_versions: versions,
          server_info: info(ok?.serverInfo),
        };
      }
      case 'roots/list': {
        const roots = Array.isArray(ok?.roots)
          ? ok.roots.filter(isObject).map((r) => {
              const root: { uri: string; name?: string } = { uri: this.scrub(String(r.uri)) };
              if (typeof r.name === 'string') root.name = this.scrub(r.name);
              return root;
            })
          : null;
        return { type: 'roots_list_result', roots };
      }
      case 'tools/call': {
        const name = req.toolName ?? null;
        const event: FrameEvent = {
          type: 'tool_result',
          name,
          is_error: ok === null || ok.isError === true,
        };
        if (name === PROBE_TOOL) {
          const dirs = parseAllowedDirectories(ok);
          event.allowed_directories = dirs ? dirs.map((d) => this.scrub(d)) : null;
        }
        return event;
      }
      default:
        return undefined;
    }
  }
}

function requestEvent(method: string, params: unknown): FrameEvent | undefined {
  const p = isObject(params) ? params : {};
  switch (method) {
    case 'initialize': {
      const caps = isObject(p.capabilities) ? p.capabilities : {};
      const roots = isObject(caps.roots) ? caps.roots : null;
      return {
        type: 'initialize',
        protocol_version: str(p.protocolVersion),
        client_info: info(p.clientInfo),
        client_capabilities: Object.keys(caps),
        roots_capable: roots !== null,
        roots_list_changed:
          roots && typeof roots.listChanged === 'boolean' ? roots.listChanged : null,
      };
    }
    case 'server/discover':
      return { type: 'server_discover' };
    case 'roots/list':
      return { type: 'roots_list' };
    case 'tools/call':
      return { type: 'tool_call', name: str(p.name) };
    default:
      return undefined;
  }
}

function notificationEvent(method: string, params: unknown): FrameEvent {
  if (method === 'notifications/roots/list_changed') return { type: 'roots_list_changed' };
  if (method === 'notifications/cancelled') {
    const p = isObject(params) ? params : {};
    return { type: 'cancelled', request_id: isJsonRpcId(p.requestId) ? p.requestId : null };
  }
  return { type: 'notification' };
}
