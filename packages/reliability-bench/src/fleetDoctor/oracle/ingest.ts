/**
 * Reads one run for the oracle and fails closed on anything it cannot trust:
 * a manifest that does not validate or match its digest, a log with a seq gap,
 * time running backwards, an unknown record kind, an episode that has not
 * ended, or a barrier snapshot missing for some connection. Importable without
 * the vscode module; does no I/O (`main.ts` reads the files).
 *
 * Observation records are read for identity and episode-clock time only. The
 * revisions, evidence states and dependencies a producer wrote are diagnostic
 * output and never decide ground truth here.
 */

import { validateFleetEpisodeManifest, type FleetEpisodeManifest } from '../manifest';
import { validateFleetFinding, type FleetFinding, type FleetReport } from '../finding';
import {
  BARRIERS,
  DIMENSIONS,
  FAULT_IDS,
  OBSERVATION_KINDS,
  isOneOf,
  type Barrier,
  type ObservationKind,
} from '../vocabulary';
import {
  CONTROLLER_EVENT_SCHEMA,
  RUN_FILES,
  TOOL_CALL_SCHEMA,
  type ControllerEvent,
  type PredicateResult,
  type SubmitFindingArguments,
  type ToolCall,
  type WitnessRef,
} from './history';

const WIRE_TAP_SCHEMA = 'mcp-watchdog/wire-tap/v1';

/** The files of one run, keyed by POSIX path relative to the run directory. */
export interface RunFiles {
  readonly manifestText: string;
  /** Absolute path the scorer read the manifest from; scanned for as a leak. */
  readonly manifestPath: string | null;
  readonly files: ReadonlyMap<string, string>;
}

export interface ObservationRef {
  readonly line: number;
  readonly observation_id: string;
  readonly connection_id: string;
  readonly kind: ObservationKind;
  readonly request_ms: number;
  readonly response_ms: number;
}

export interface WireHandshake {
  readonly request_seq: number;
  readonly response_seq: number | null;
  readonly requested: string | null;
  readonly negotiated: string | null;
  readonly error: boolean;
}

export interface WireFacts {
  readonly spawn_error_seqs: readonly number[];
  readonly exits: readonly { seq: number; code: number | null; signal: string | null }[];
  readonly handshakes: readonly WireHandshake[];
}

export interface Submission {
  readonly seq: number;
  readonly t_ms: number;
  readonly final: boolean;
  readonly findings: readonly FleetFinding[];
}

export interface IngestedRun {
  readonly manifest: FleetEpisodeManifest;
  readonly events: readonly ControllerEvent[];
  readonly calls: readonly ToolCall[];
  readonly submissions: readonly Submission[];
  readonly observations: ReadonlyMap<string, ObservationRef>;
  readonly wire: ReadonlyMap<string, WireFacts>;
  readonly barrierTime: Readonly<Record<Barrier, number>>;
  readonly budgetStop: { seq: number; t_ms: number } | null;
  readonly report: FleetReport | null;
}

export type IngestResult =
  | { readonly ok: true; readonly run: IngestedRun }
  | {
      readonly ok: false;
      readonly manifest: FleetEpisodeManifest | null;
      readonly failures: readonly PredicateResult[];
    };

function fail(id: string, detail: string, witness: WitnessRef[] = []): PredicateResult {
  return { id, pass: false, detail, witness };
}

function isObj(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function isStrList(v: unknown): v is string[] {
  return Array.isArray(v) && v.every((x) => typeof x === 'string');
}

function jsonl(text: string): { rows: unknown[]; badLine: number | null } {
  const rows: unknown[] = [];
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].trim() === '') continue;
    try {
      rows.push(JSON.parse(lines[i]));
    } catch {
      return { rows, badLine: i + 1 };
    }
  }
  return { rows, badLine: null };
}

export function parseManifest(text: string): {
  manifest: FleetEpisodeManifest | null;
  failures: PredicateResult[];
} {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { manifest: null, failures: [fail('manifest_valid', 'manifest is not JSON')] };
  }
  const v = validateFleetEpisodeManifest(value);
  if (!v.ok)
    return {
      manifest: null,
      failures: [
        fail(
          'manifest_valid',
          v.errors.join('; '),
          v.errors.map((e) => ({ source: 'manifest', seq: null, note: e })),
        ),
      ],
    };
  return { manifest: value as FleetEpisodeManifest, failures: [] };
}

function snapshotErrors(state: unknown): string | null {
  if (!isObj(state)) return 'state must be an object';
  if (typeof state.alive !== 'boolean') return 'state.alive must be boolean';
  const c = state.catalog;
  if (!isObj(c) || !isStrList(c.authoritative) || !isStrList(c.failed_calls))
    return 'state.catalog invalid';
  if (c.host !== null && !isStrList(c.host)) return 'state.catalog.host invalid';
  if (c.model_facing !== null && !isStrList(c.model_facing))
    return 'state.catalog.model_facing invalid';
  if (
    !isObj(state.access) ||
    (state.access.effective !== null && !isStrList(state.access.effective))
  )
    return 'state.access invalid';
  const h = state.handshake;
  if (h !== null && (!isObj(h) || typeof h.error !== 'boolean')) return 'state.handshake invalid';
  return null;
}

function eventError(e: Record<string, unknown>, connections: ReadonlySet<string>): string | null {
  const conn = () =>
    typeof e.connection_id === 'string' && connections.has(e.connection_id)
      ? null
      : `unknown connection_id ${String(e.connection_id)}`;
  switch (e.kind) {
    case 'episode_start':
      return typeof e.episode_id === 'string' && typeof e.manifest_digest === 'string'
        ? null
        : 'episode_start needs episode_id and manifest_digest';
    case 'barrier':
      return isOneOf(BARRIERS, e.barrier) ? null : 'barrier invalid';
    case 'mutation':
      if (typeof e.event_id !== 'string') return 'mutation needs event_id';
      return isOneOf(DIMENSIONS, e.dimension) ? conn() : 'mutation dimension invalid';
    case 'fault':
      if (!isOneOf(FAULT_IDS, e.fault_id)) return 'fault_id invalid';
      return e.phase === 'fired' || e.phase === 'cleared' ? conn() : 'fault phase invalid';
    case 'process':
      if (typeof e.server_instance_id !== 'string') return 'process needs server_instance_id';
      if (!['spawned', 'spawn_failed', 'exited'].includes(String(e.event)))
        return 'process event invalid';
      return conn();
    case 'snapshot':
      if (!isOneOf(BARRIERS, e.barrier)) return 'snapshot barrier invalid';
      return conn() ?? snapshotErrors(e.state);
    case 'budget_stop':
      return typeof e.reason === 'string' ? null : 'budget_stop needs reason';
    case 'episode_end':
      return null;
    default:
      return `unknown kind ${String(e.kind)}`;
  }
}

/** Gap-free seq and non-decreasing time over one log. */
function orderFailure(
  source: string,
  rows: readonly { seq: number; t: number }[],
): PredicateResult | null {
  for (let i = 1; i < rows.length; i++) {
    if (rows[i].seq !== rows[i - 1].seq + 1)
      return fail(`${source}_complete`, `seq gap between ${rows[i - 1].seq} and ${rows[i].seq}`, [
        { source, seq: rows[i - 1].seq, note: 'last record before the gap' },
        { source, seq: rows[i].seq, note: 'first record after the gap' },
      ]);
    if (rows[i].t < rows[i - 1].t)
      return fail(`${source}_ordered`, `time runs backwards at seq ${rows[i].seq}`, [
        { source, seq: rows[i].seq, note: 'earlier than its predecessor' },
      ]);
  }
  return null;
}

function readEvents(
  text: string | undefined,
  manifest: FleetEpisodeManifest,
): { events: ControllerEvent[]; failures: PredicateResult[] } {
  if (text === undefined)
    return { events: [], failures: [fail('events_present', `${RUN_FILES.events} missing`)] };
  const { rows, badLine } = jsonl(text);
  if (badLine !== null)
    return {
      events: [],
      failures: [
        fail('events_parse', `line ${badLine} is not JSON`, [
          { source: 'events', seq: null, note: `line ${badLine}` },
        ]),
      ],
    };
  const connections = new Set(manifest.connections_spec.map((c) => c.connection_id));
  const failures: PredicateResult[] = [];
  const events: ControllerEvent[] = [];
  for (const row of rows) {
    if (!isObj(row) || row.schema !== CONTROLLER_EVENT_SCHEMA) {
      failures.push(fail('events_schema', `record is not ${CONTROLLER_EVENT_SCHEMA}`));
      continue;
    }
    if (!Number.isInteger(row.seq) || typeof row.t_ms !== 'number') {
      failures.push(fail('events_schema', 'record needs integer seq and numeric t_ms'));
      continue;
    }
    const err = eventError(row, connections);
    if (err) {
      failures.push(
        fail('events_schema', err, [{ source: 'events', seq: row.seq as number, note: err }]),
      );
      continue;
    }
    events.push(row as unknown as ControllerEvent);
  }
  if (failures.length) return { events, failures };

  const order = orderFailure(
    'events',
    events.map((e) => ({ seq: e.seq, t: e.t_ms })),
  );
  if (order) failures.push(order);
  const first = events[0];
  if (!first || first.kind !== 'episode_start')
    failures.push(fail('episode_started', 'first controller record is not episode_start'));
  else {
    if (first.episode_id !== manifest.episode_id)
      failures.push(
        fail('episode_matches_manifest', `history is for ${first.episode_id}`, [
          { source: 'events', seq: first.seq, note: 'episode_start' },
        ]),
      );
    if (first.manifest_digest !== manifest.manifest_digest)
      failures.push(
        fail('manifest_digest_committed', 'history committed a different manifest digest', [
          { source: 'events', seq: first.seq, note: 'episode_start' },
          { source: 'manifest', seq: null, note: 'manifest_digest' },
        ]),
      );
  }
  const last = events[events.length - 1];
  if (!last || last.kind !== 'episode_end')
    failures.push(fail('episode_ended', 'the scorer runs only after episode_end'));

  const barriers = events.filter((e) => e.kind === 'barrier');
  const seen = barriers.map((e) => (e.kind === 'barrier' ? e.barrier : null));
  if (seen.join(',') !== BARRIERS.join(','))
    failures.push(
      fail('barriers_complete', `barriers recorded: ${seen.join(',') || 'none'}`, [
        ...barriers.map((e) => ({ source: 'events', seq: e.seq, note: 'barrier' })),
      ]),
    );
  const b2Snaps = new Set(
    events.flatMap((e) => (e.kind === 'snapshot' && e.barrier === 'B2' ? [e.connection_id] : [])),
  );
  const missing = [...connections].filter((c) => !b2Snaps.has(c));
  if (missing.length)
    failures.push(fail('b2_snapshots_complete', `no B2 snapshot for ${missing.join(', ')}`));
  const scheduled = new Set(manifest.scheduled_events.map((s) => s.event_id));
  for (const e of events)
    if (e.kind === 'mutation' && !scheduled.has(e.event_id))
      failures.push(
        fail('mutations_scheduled', `mutation ${e.event_id} is not in the manifest`, [
          { source: 'events', seq: e.seq, note: 'unscheduled mutation' },
        ]),
      );
  return { events, failures };
}

function readCalls(
  text: string | undefined,
  manifest: FleetEpisodeManifest,
): { calls: ToolCall[]; submissions: Submission[]; failures: PredicateResult[] } {
  if (text === undefined)
    return {
      calls: [],
      submissions: [],
      failures: [fail('tool_calls_present', `${RUN_FILES.toolCalls} missing`)],
    };
  const { rows, badLine } = jsonl(text);
  if (badLine !== null)
    return {
      calls: [],
      submissions: [],
      failures: [fail('tool_calls_parse', `line ${badLine} is not JSON`)],
    };
  const failures: PredicateResult[] = [];
  const calls: ToolCall[] = [];
  const submissions: Submission[] = [];
  for (const row of rows) {
    if (
      !isObj(row) ||
      row.schema !== TOOL_CALL_SCHEMA ||
      !Number.isInteger(row.seq) ||
      typeof row.t_request_ms !== 'number' ||
      typeof row.t_response_ms !== 'number' ||
      typeof row.tool !== 'string' ||
      !isObj(row.arguments) ||
      !isStrList(row.observation_ids) ||
      typeof row.is_error !== 'boolean'
    ) {
      failures.push(fail('tool_calls_schema', `record is not ${TOOL_CALL_SCHEMA}`));
      continue;
    }
    const call = row as unknown as ToolCall;
    if (call.t_response_ms < call.t_request_ms)
      failures.push(
        fail('tool_calls_ordered', 'response before request', [
          { source: 'tool-calls', seq: call.seq, note: 'response before request' },
        ]),
      );
    calls.push(call);
    if (call.tool !== 'submit_finding' || call.is_error) continue;
    const args = call.arguments as Partial<SubmitFindingArguments>;
    const findingErrors = Array.isArray(args.findings)
      ? args.findings.flatMap((f, i) => validateFleetFinding(f).map((e) => `finding ${i}: ${e}`))
      : ['findings must be an array'];
    if (typeof args.final !== 'boolean') findingErrors.push('final must be boolean');
    for (const f of Array.isArray(args.findings) ? args.findings : [])
      if (f?.episode_id !== manifest.episode_id)
        findingErrors.push(`finding ${String(f?.finding_id)} is for another episode`);
    if (findingErrors.length) {
      failures.push(
        fail('submissions_valid', `tool server accepted an invalid submission`, [
          { source: 'tool-calls', seq: call.seq, note: findingErrors.join('; ') },
        ]),
      );
      continue;
    }
    submissions.push({
      seq: call.seq,
      t_ms: call.t_request_ms,
      final: args.final as boolean,
      findings: args.findings as FleetFinding[],
    });
  }
  const order = orderFailure(
    'tool-calls',
    calls.map((c) => ({ seq: c.seq, t: c.t_request_ms })),
  );
  if (order) failures.push(order);
  return { calls, submissions, failures };
}

function readObservations(
  text: string | undefined,
  manifest: FleetEpisodeManifest,
): { observations: Map<string, ObservationRef>; failures: PredicateResult[] } {
  const observations = new Map<string, ObservationRef>();
  if (text === undefined) return { observations, failures: [] };
  const connections = new Set(manifest.connections_spec.map((c) => c.connection_id));
  const failures: PredicateResult[] = [];
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].trim() === '') continue;
    let o: unknown;
    try {
      o = JSON.parse(lines[i]);
    } catch {
      failures.push(fail('observations_parse', `line ${i + 1} is not JSON`));
      continue;
    }
    const t = isObj(o) && isObj(o.monotonic_time) ? o.monotonic_time : null;
    if (
      !isObj(o) ||
      typeof o.observation_id !== 'string' ||
      typeof o.connection_id !== 'string' ||
      !connections.has(o.connection_id) ||
      o.episode_id !== manifest.episode_id ||
      !isOneOf(OBSERVATION_KINDS, o.kind) ||
      t === null ||
      typeof t.request_ms !== 'number' ||
      (t.response_ms !== null && typeof t.response_ms !== 'number')
    ) {
      failures.push(
        fail('observations_schema', `line ${i + 1} is not a usable fleet-evidence/v1 record`, [
          { source: 'observations', seq: i + 1, note: 'line number' },
        ]),
      );
      continue;
    }
    if (observations.has(o.observation_id)) {
      failures.push(
        fail('observations_unique', `observation_id ${o.observation_id} recorded twice`, [
          { source: 'observations', seq: i + 1, note: 'duplicate' },
        ]),
      );
      continue;
    }
    observations.set(o.observation_id, {
      line: i + 1,
      observation_id: o.observation_id,
      connection_id: o.connection_id,
      kind: o.kind,
      request_ms: t.request_ms as number,
      // An observation with no response never settled; treat it as open to the end of time.
      response_ms: t.response_ms === null ? Number.POSITIVE_INFINITY : (t.response_ms as number),
    });
  }
  return { observations, failures };
}

/** Handshakes and process facts from one wire-tap log, parsed from the raw frames. */
export function readWire(text: string): WireFacts {
  const spawn_error_seqs: number[] = [];
  const exits: { seq: number; code: number | null; signal: string | null }[] = [];
  const pending = new Map<string, { seq: number; requested: string | null }>();
  const handshakes: WireHandshake[] = [];
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue;
    let rec: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(line);
      if (!isObj(parsed) || parsed.v !== WIRE_TAP_SCHEMA) continue;
      rec = parsed;
    } catch {
      continue;
    }
    const seq = Number(rec.seq);
    if (rec.kind === 'spawn_error') spawn_error_seqs.push(seq);
    if (rec.kind === 'exit')
      exits.push({
        seq,
        code: typeof rec.code === 'number' ? rec.code : null,
        signal: typeof rec.signal === 'string' ? rec.signal : null,
      });
    if (rec.kind !== 'frame' || typeof rec.raw !== 'string') continue;
    let msg: unknown;
    try {
      msg = JSON.parse(rec.raw);
    } catch {
      continue;
    }
    if (!isObj(msg) || msg.id === undefined || msg.id === null) continue;
    const key = JSON.stringify(msg.id);
    if (rec.dir === 'c2s' && msg.method === 'initialize') {
      const params = isObj(msg.params) ? msg.params : {};
      pending.set(key, {
        seq,
        requested: typeof params.protocolVersion === 'string' ? params.protocolVersion : null,
      });
    } else if (rec.dir === 's2c' && pending.has(key)) {
      const req = pending.get(key)!;
      pending.delete(key);
      const result = isObj(msg.result) ? msg.result : null;
      handshakes.push({
        request_seq: req.seq,
        response_seq: seq,
        requested: req.requested,
        negotiated:
          result && typeof result.protocolVersion === 'string' ? result.protocolVersion : null,
        error: msg.error !== undefined,
      });
    }
  }
  for (const req of pending.values())
    handshakes.push({
      request_seq: req.seq,
      response_seq: null,
      requested: req.requested,
      negotiated: null,
      error: true,
    });
  handshakes.sort((a, b) => a.request_seq - b.request_seq);
  return { spawn_error_seqs, exits, handshakes };
}

function readReport(text: string | undefined): {
  report: FleetReport | null;
  failures: PredicateResult[];
} {
  if (text === undefined) return { report: null, failures: [] };
  try {
    const value: unknown = JSON.parse(text);
    if (isObj(value) && value.schema === 'fleet-report/v1' && Array.isArray(value.findings))
      return { report: value as unknown as FleetReport, failures: [] };
  } catch {
    /* fall through */
  }
  return {
    report: null,
    failures: [fail('findings_report_valid', `${RUN_FILES.findings} is not fleet-report/v1`)],
  };
}

export function ingestRun(input: RunFiles): IngestResult {
  const parsed = parseManifest(input.manifestText);
  if (!parsed.manifest) return { ok: false, manifest: null, failures: parsed.failures };
  const manifest = parsed.manifest;
  const ev = readEvents(input.files.get(RUN_FILES.events), manifest);
  const tc = readCalls(input.files.get(RUN_FILES.toolCalls), manifest);
  const ob = readObservations(input.files.get(RUN_FILES.observations), manifest);
  const rp = readReport(input.files.get(RUN_FILES.findings));
  const failures = [...ev.failures, ...tc.failures, ...ob.failures, ...rp.failures];

  for (const call of tc.calls)
    for (const id of call.observation_ids)
      if (!ob.observations.has(id))
        failures.push(
          fail('observations_complete', `call cites ${id}, which observations.jsonl lacks`, [
            { source: 'tool-calls', seq: call.seq, note: id },
          ]),
        );
  if (failures.length) return { ok: false, manifest, failures };

  const wire = new Map<string, WireFacts>();
  for (const c of manifest.connections_spec) {
    const text = input.files.get(`${RUN_FILES.wireDir}/${c.connection_id}.jsonl`);
    if (text !== undefined) wire.set(c.connection_id, readWire(text));
  }
  const barrierTime = Object.fromEntries(
    ev.events.flatMap((e) => (e.kind === 'barrier' ? [[e.barrier, e.t_ms]] : [])),
  ) as Record<Barrier, number>;
  const stop = ev.events.find((e) => e.kind === 'budget_stop');
  return {
    ok: true,
    run: {
      manifest,
      events: ev.events,
      calls: tc.calls,
      submissions: tc.submissions,
      observations: ob.observations,
      wire,
      barrierTime,
      budgetStop: stop ? { seq: stop.seq, t_ms: stop.t_ms } : null,
      report: rp.report,
    },
  };
}
