/**
 * Wire-tap record format (`mcp-watchdog/wire-tap/v1`).
 *
 * The passive recorder writes one JSON object per line (JSONL). Every record
 * carries the schema id `v`, a gap-free sequence number `seq` (a dropped
 * record still consumes its `seq`, so a log-write failure shows as a gap) and
 * `t_ms`, monotonic milliseconds since the recorder started. Only
 * `session_start` carries a wall-clock time.
 *
 * Env var values and header values are never recorded: `session_start` lists
 * env var names only, and secret-looking env values are scrubbed from every
 * recorded string as `[redacted:<NAME>]`.
 */

export const WIRE_TAP_SCHEMA = 'mcp-watchdog/wire-tap/v1' as const;

/** `c2s`: host (client) to server. `s2c`: server to host. */
export type Direction = 'c2s' | 's2c';

export type RpcKind = 'request' | 'notification' | 'response' | 'error' | 'batch' | 'invalid';

export type JsonRpcId = string | number;

export type StreamName =
  | 'client_stdin'
  | 'client_stdout'
  | 'client_stderr'
  | 'server_stdin'
  | 'server_stdout'
  | 'server_stderr';

export interface ProbeTag {
  point: ProbePoint;
  seq: number;
  boundary_event?: string;
}

export type ProbePoint = 'start' | 'before_boundary_event' | 'after_boundary_event' | 'end';

export type FrameEvent =
  | {
      type: 'initialize';
      protocol_version: string | null;
      client_info: { name: string | null; version: string | null };
      client_capabilities: string[];
      roots_capable: boolean;
      roots_list_changed: boolean | null;
    }
  | {
      type: 'initialize_result';
      protocol_version: string | null;
      server_info: { name: string | null; version: string | null };
      server_capabilities: string[];
    }
  | { type: 'server_discover' }
  | {
      type: 'server_discover_result';
      supported_protocol_versions: string[];
      server_info: { name: string | null; version: string | null };
    }
  | { type: 'roots_list' }
  | { type: 'roots_list_result'; roots: Array<{ uri: string; name?: string }> | null }
  | { type: 'roots_list_changed' }
  | { type: 'tool_call'; name: string | null }
  | {
      type: 'tool_result';
      name: string | null;
      is_error: boolean;
      allowed_directories?: string[] | null;
    }
  | { type: 'cancelled'; request_id: JsonRpcId | null }
  | { type: 'notification' };

export interface FrameFlags {
  /** Same id already in flight in the same direction. */
  duplicate_in_flight?: true;
  /** Same id in flight in the opposite direction (legal, but worth seeing). */
  cross_direction_in_flight?: true;
  /** Response with no matching in-flight request. */
  unmatched_response?: true;
  /** Response to a request its sender had already cancelled with `notifications/cancelled`. */
  after_cancel?: true;
  /** `notifications/cancelled` naming a request that is not in flight from the same sender. */
  cancel_unmatched?: true;
}

export interface MessageSummary {
  rpc: RpcKind;
  id?: JsonRpcId | null;
  /** For responses: the method of the matched request. */
  method?: string;
  error_code?: number;
  /** `params._meta["io.modelcontextprotocol/protocolVersion"]` (stateless revisions). */
  meta_protocol_version?: string;
  latency_ms?: number;
  event?: FrameEvent;
  probe?: ProbeTag;
  flags?: FrameFlags;
  parse_error?: string;
}

interface RecordBase {
  v: typeof WIRE_TAP_SCHEMA;
  seq: number;
  t_ms: number;
}

export interface SessionStartRecord extends RecordBase {
  kind: 'session_start';
  session: string | null;
  wall_clock: string;
  proxy_pid: number;
  upstream: { command: string; args: string[]; cwd: string; env_names: string[] };
}

export interface SpawnRecord extends RecordBase {
  kind: 'spawn';
  pid: number | null;
}

export interface SpawnErrorRecord extends RecordBase {
  kind: 'spawn_error';
  code: string | null;
  message: string;
}

export interface FrameRecord extends RecordBase, MessageSummary {
  kind: 'frame';
  dir: Direction;
  /** Bytes on the wire including the terminating `\n`. */
  bytes: number;
  /** Line text without the terminating `\n` (a trailing `\r` is kept). */
  raw: string;
  /** Present when `rpc` is `batch`: one summary per array element. */
  items?: MessageSummary[];
}

export interface PartialFrameRecord extends RecordBase {
  kind: 'partial_frame';
  dir: Direction;
  bytes: number;
  raw: string;
}

export interface OversizeFrameRecord extends RecordBase {
  kind: 'oversize_frame';
  dir: Direction;
  bytes: number;
  complete: boolean;
}

export type StderrSignal =
  | { type: 'effective_allowed_directories'; source: string | null }
  | { type: 'allowed_directories_updated'; count: number }
  | { type: 'access_revoked' }
  | { type: 'no_valid_roots' }
  | { type: 'stale_roots_discarded' }
  | { type: 'started_without_directories' };

export interface StderrRecord extends RecordBase {
  kind: 'stderr';
  bytes: number;
  line: string;
  partial?: true;
  signal?: StderrSignal;
}

export interface StreamEndRecord extends RecordBase {
  kind: 'stream_end';
  stream: StreamName;
}

export interface TransportErrorRecord extends RecordBase {
  kind: 'transport_error';
  stream: StreamName;
  code: string | null;
  message: string;
}

export interface SignalForwardedRecord extends RecordBase {
  kind: 'signal_forwarded';
  signal: string;
}

export interface ExitRecord extends RecordBase {
  kind: 'exit';
  code: number | null;
  signal: string | null;
}

export interface LogGapRecord extends RecordBase {
  kind: 'log_gap';
  dropped: number;
  error: string;
}

export interface SessionStats {
  frames: Record<Direction, number>;
  bytes: Record<Direction, number>;
  invalid_frames: Record<Direction, number>;
  stderr_lines: number;
  negotiated_protocol_version: string | null;
  meta_protocol_versions: string[];
  /** Requests still awaiting a response at session end, excluding cancelled ones. */
  in_flight_at_end: number;
  /** Requests cancelled by their sender and never answered; the receiver need not respond. */
  cancelled_in_flight_at_end: number;
  dropped_records: number;
}

export interface SessionEndRecord extends RecordBase {
  kind: 'session_end';
  stats: SessionStats;
}

export type WireTapRecord =
  | SessionStartRecord
  | SpawnRecord
  | SpawnErrorRecord
  | FrameRecord
  | PartialFrameRecord
  | OversizeFrameRecord
  | StderrRecord
  | StreamEndRecord
  | TransportErrorRecord
  | SignalForwardedRecord
  | ExitRecord
  | LogGapRecord
  | SessionEndRecord;

export type WireTapRecordKind = WireTapRecord['kind'];

/** Distributes `Omit` over the union so each record keeps its own fields. */
export type RecordFields<R> = R extends WireTapRecord ? Omit<R, 'v' | 'seq' | 't_ms'> : never;

export interface ParsedWireTapLog {
  records: WireTapRecord[];
  /** Lines that did not parse (a torn final line after a crash, for example). */
  unparsed: number;
}

/** Parse a wire-tap JSONL log. Tolerates a torn or corrupt line instead of throwing. */
export function parseWireTapLog(text: string): ParsedWireTapLog {
  const records: WireTapRecord[] = [];
  let unparsed = 0;
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue;
    try {
      const rec = JSON.parse(line) as WireTapRecord;
      if (rec && rec.v === WIRE_TAP_SCHEMA) records.push(rec);
      else unparsed++;
    } catch {
      unparsed++;
    }
  }
  return { records, unparsed };
}
