/**
 * Report input from an effective-access diagnosis of recorded wire-tap
 * sessions: one connection per session, one finding per observation that
 * judges an access (and per boundary change or inconclusive evidence gate),
 * and the trace of every recorded frame, stderr line and lifecycle record.
 */

import type {
  DiagnosisReport,
  ObservationDiagnosis,
  ObservationStatus,
  SessionDiagnosis,
} from '../access/diagnostic/offline';
import type { WireTapRecord } from '../wiretap/format';
import type {
  EnvironmentConnection,
  FindingSeverity,
  FindingStatus,
  ReportFinding,
  ReportGenerator,
  ReportInput,
  ReportObservation,
  ReportSource,
  TraceEvent,
} from './schema';

export interface RecordedSession {
  /** Must match the diagnosis session label at the same index. */
  readonly label: string;
  readonly records: readonly WireTapRecord[];
  /** Digest of the log file the records were read from. */
  readonly source?: ReportSource;
}

export interface FromDiagnosisOptions {
  readonly created_at: string;
  readonly generator: ReportGenerator;
  readonly platform: { readonly platform: string; readonly arch: string; readonly node: string };
  /** Commands that rerun this diagnosis from the same recordings. */
  readonly commands: readonly string[];
  readonly title?: string;
}

const STATUS_FINDING: Readonly<
  Record<
    Exclude<ObservationStatus, 'not_an_access'>,
    { kind: string; severity: FindingSeverity; status: FindingStatus }
  >
> = {
  outside_policy: { kind: 'access.outside_policy', severity: 'failing', status: 'current' },
  superseded: { kind: 'access.superseded', severity: 'attention', status: 'superseded' },
  unknown: { kind: 'access.unknown', severity: 'attention', status: 'indeterminate' },
  holds: { kind: 'access.holds', severity: 'ok', status: 'current' },
};

function observationOf(session: string, o: ObservationDiagnosis): ReportObservation {
  return {
    id: o.receipt_id,
    connection: session,
    record: o.request.record,
    t_ms: o.request.t_ms,
    statement: o.statement,
    fields: {
      status: o.status,
      tool: o.tool_name,
      agent: o.agent_id,
      access: o.access,
      policy_verdict: o.policy_verdict,
      boundary_class: o.boundary_class,
      boundary_since: o.boundary_since.status,
      revision: o.revision,
      effective_scope: o.effective_scope ? o.effective_scope.join(', ') : null,
      evidence_grade: o.evidence_grade,
      response_record: o.response?.record ?? null,
    },
  };
}

function findingsOf(s: SessionDiagnosis): ReportFinding[] {
  const out: ReportFinding[] = [];
  for (const o of s.observations) {
    if (o.status === 'not_an_access') continue;
    const f = STATUS_FINDING[o.status];
    out.push({
      id: `${s.label}/${o.receipt_id}`,
      kind: f.kind,
      connection: s.label,
      statement: o.statement,
      severity: f.severity,
      status: f.status,
      scope: 'session',
      evidence: [o.receipt_id],
      depends_on: [],
      limitations: [...o.unknown_reasons],
    });
  }
  s.boundary_changes.forEach((c, i) => {
    out.push({
      id: `${s.label}/boundary-change-${i + 1}`,
      kind: 'boundary.changed',
      connection: s.label,
      statement: c.statement,
      severity: 'attention',
      status: c.scope_change === 'unknown' ? 'indeterminate' : 'current',
      scope: 'session',
      evidence: [...c.earlier_observations],
      depends_on: [],
      limitations: [],
    });
  });
  if (s.evidence_gate.outcome === 'inconclusive') {
    out.push({
      id: `${s.label}/evidence-gate`,
      kind: 'evidence.inconclusive',
      connection: s.label,
      statement: `The recording of ${s.label} is missing evidence layers, so no access claim is made from it.`,
      severity: 'attention',
      status: 'indeterminate',
      scope: 'session',
      evidence: [],
      depends_on: [],
      limitations: [...s.evidence_gate.reasons],
    });
  }
  return out;
}

const LABEL_MAX = 160;

function clip(text: string): string {
  const one = text.replace(/\s+/g, ' ').trim();
  return one.length > LABEL_MAX ? `${one.slice(0, LABEL_MAX - 1)}…` : one;
}

function traceOf(connection: string, records: readonly WireTapRecord[]): TraceEvent[] {
  const events: Omit<TraceEvent, 'n'>[] = [];
  const base = (r: WireTapRecord) => ({
    connection,
    record: r.seq,
    t_ms: r.t_ms,
    method: null,
    tool: null,
    request_id: null,
    latency_ms: null,
  });
  for (const r of records) {
    switch (r.kind) {
      case 'frame': {
        const tool =
          r.event?.type === 'tool_call' || r.event?.type === 'tool_result' ? r.event.name : null;
        const method = r.method ?? null;
        const what = [method ?? r.rpc, tool].filter(Boolean).join(' ');
        const label =
          r.rpc === 'response'
            ? `${what} result`
            : r.rpc === 'error'
              ? `${what} error${r.error_code === undefined ? '' : ` ${r.error_code}`}`
              : what;
        events.push({
          ...base(r),
          dir: r.dir,
          type: r.rpc,
          method,
          tool,
          request_id: r.id ?? null,
          latency_ms: r.latency_ms ?? null,
          label,
          body: r.raw,
        });
        break;
      }
      case 'stderr':
        events.push({
          ...base(r),
          dir: 'stderr',
          type: 'stderr',
          label: clip(r.line),
          body: r.line,
        });
        break;
      case 'session_start':
        events.push({ ...base(r), dir: 'lifecycle', type: r.kind, label: 'recording started' });
        break;
      case 'spawn':
        events.push({
          ...base(r),
          dir: 'lifecycle',
          type: r.kind,
          label: 'server process started',
        });
        break;
      case 'spawn_error':
        events.push({
          ...base(r),
          dir: 'lifecycle',
          type: r.kind,
          label: `server failed to start${r.code ? ` (${r.code})` : ''}`,
        });
        break;
      case 'exit':
        events.push({
          ...base(r),
          dir: 'lifecycle',
          type: r.kind,
          label: r.signal ? `server exited on ${r.signal}` : `server exited with code ${r.code}`,
        });
        break;
      case 'log_gap':
        events.push({
          ...base(r),
          dir: 'lifecycle',
          type: r.kind,
          label: `${r.dropped} records dropped by a failed log write`,
        });
        break;
      case 'partial_frame':
      case 'oversize_frame':
        events.push({
          ...base(r),
          dir: 'lifecycle',
          type: r.kind,
          label: `${r.kind === 'partial_frame' ? 'unterminated' : 'oversize'} ${r.dir} frame, ${r.bytes} bytes`,
        });
        break;
      case 'transport_error':
        events.push({
          ...base(r),
          dir: 'lifecycle',
          type: r.kind,
          label: `transport error on ${r.stream}${r.code ? ` (${r.code})` : ''}`,
        });
        break;
      case 'session_end':
        events.push({ ...base(r), dir: 'lifecycle', type: r.kind, label: 'recording ended' });
        break;
      default:
        break;
    }
  }
  return events as TraceEvent[];
}

function environmentOf(label: string, records: readonly WireTapRecord[]): EnvironmentConnection {
  const start = records.find((r) => r.kind === 'session_start');
  const end = records.find((r) => r.kind === 'session_end');
  return {
    id: label,
    command: start?.kind === 'session_start' ? start.upstream.command : null,
    args: start?.kind === 'session_start' ? start.upstream.args : [],
    cwd: start?.kind === 'session_start' ? start.upstream.cwd : null,
    env_names: start?.kind === 'session_start' ? [...start.upstream.env_names].sort() : [],
    negotiated_protocol_version:
      end?.kind === 'session_end' ? end.stats.negotiated_protocol_version : null,
    started_at: start?.kind === 'session_start' ? start.wall_clock : null,
  };
}

function isWatchdogCli(arg: string | undefined): boolean {
  const cli = (arg ?? '').replace(/\\/g, '/');
  return cli.endsWith('/dist/cli.js') || cli.endsWith('/bin/mcp-watchdog.mjs');
}

/** True when the recorded upstream was Watchdog Catalog Guard wrapping the server. */
export function recordedThroughCatalogGuard(records: readonly WireTapRecord[]): boolean {
  const start = records.find((r) => r.kind === 'session_start');
  if (start?.kind !== 'session_start') return false;
  const { command, args } = start.upstream;
  const sep = args.indexOf('--');
  const own = sep >= 0 ? args.slice(0, sep) : args;
  if (isWatchdogCli(args[0])) return own.slice(1).includes('guard');
  return /(^|[\\/])mcp-watchdog(\.cmd|\.mjs)?$/.test(command) && own[0] === 'guard';
}

const GUARD_NOTE =
  'Sessions marked through Catalog Guard were recorded between the host and Watchdog Catalog Guard: their frames show what the host sent and received with Catalog Guard in place.';

export function reportFromDiagnosis(
  diagnosis: DiagnosisReport,
  sessions: readonly RecordedSession[],
  opts: FromDiagnosisOptions,
): ReportInput {
  if (sessions.length !== diagnosis.sessions.length) {
    throw new Error(
      `report: ${sessions.length} recordings for ${diagnosis.sessions.length} diagnosed sessions`,
    );
  }
  diagnosis.sessions.forEach((s, i) => {
    if (sessions[i].label !== s.label) {
      throw new Error(
        `report: recording ${i + 1} is ${sessions[i].label}, diagnosis has ${s.label}`,
      );
    }
  });

  const guarded = new Set(
    sessions.filter((s) => recordedThroughCatalogGuard(s.records)).map((s) => s.label),
  );
  const events: TraceEvent[] = [];
  for (const s of sessions) {
    for (const e of traceOf(s.label, s.records)) events.push({ ...e, n: events.length });
  }

  return {
    kind: 'investigate',
    title: opts.title ?? 'MCP Watchdog investigation',
    created_at: opts.created_at,
    generator: opts.generator,
    connections: diagnosis.sessions.map((s) => ({
      id: s.label,
      label: s.label,
      transport: 'stdio',
      evidence_scope: 'session',
      records: s.records,
      limitations: [...s.limitations],
      ...(guarded.has(s.label) ? { through_catalog_guard: true as const } : {}),
    })),
    findings: diagnosis.sessions.flatMap(findingsOf),
    observations: diagnosis.sessions.flatMap((s) =>
      s.observations.map((o) => observationOf(s.label, o)),
    ),
    trace: {
      lanes: [
        { id: 'host', label: 'Host (MCP client)' },
        ...sessions.map((s) => ({ id: s.label, label: s.label })),
      ],
      events,
    },
    environment: {
      ...opts.platform,
      connections: sessions.map((s) => environmentOf(s.label, s.records)),
    },
    reproduction: {
      commands: [...opts.commands],
      notes: [
        'The diagnosis is deterministic: rerunning it on the same recordings gives the same findings.',
        "The recordings capture one host session; a new session can differ with the host's and the model's choices.",
        ...(guarded.size > 0 ? [GUARD_NOTE] : []),
      ],
    },
    sources: sessions.flatMap((s) => (s.source ? [s.source] : [])),
  };
}
