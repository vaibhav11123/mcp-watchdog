/**
 * Distributed-trace view of recorded host sessions for the investigation
 * console. Importable without the vscode module.
 *
 * Each capture is one recorded unit: the scripted model's request log (what
 * the parent and each child agent did) and one wire-tap log per server
 * process (every frame and server stderr line). Events keep the clock of the
 * instrument that measured them; ordering across the two instruments is by
 * wall clock and is labelled as such. Boundary revisions, policy verdicts and
 * statements come from the effective-access diagnostic run on the same
 * frames, never from the capture's own labels.
 */

import { diagnoseRun, type DiagnosisReport, type SessionDiagnosis } from '../diagnostic';
import { parseWireTapLog, type FrameRecord, type WireTapRecord } from '../../wiretap/format';
import { PublicRedactor } from '../../hygiene/publicOutput';
import { diagnosisHeadline } from '../../../../../src/effectiveAccess';
import { arr, rec, recs, str, num, type CaptureSpec, type Json } from './evidence';

export type Lane = 'host' | 'parent' | 'child-a' | 'child-b' | 'server-a' | 'server-b';

export const LANES: ReadonlyArray<{
  id: Lane;
  label: string;
  short: string;
  kind: 'agent' | 'process';
}> = [
  { id: 'host', label: 'Host process', short: 'Host', kind: 'process' },
  { id: 'parent', label: 'Parent agent', short: 'Parent', kind: 'agent' },
  { id: 'child-a', label: 'Child A', short: 'Child A', kind: 'agent' },
  { id: 'child-b', label: 'Child B', short: 'Child B', kind: 'agent' },
  { id: 'server-a', label: 'Server A', short: 'Server A', kind: 'process' },
  { id: 'server-b', label: 'Server B', short: 'Server B', kind: 'process' },
];

export type EventStatus = 'ok' | 'denied' | 'violation' | 'boundary' | 'info';

export interface TraceEvent {
  readonly n: number;
  readonly atMs: number;
  readonly source: 'recorder' | 'scripted-model';
  readonly kind: 'frame' | 'stderr' | 'lifecycle' | 'model';
  readonly from: Lane;
  readonly to: Lane | null;
  readonly label: string;
  readonly status: EventStatus;
  readonly revision: number | null;
  readonly attribution: { readonly agent: Lane; readonly basis: 'observed' | 'inferred' } | null;
  readonly statement: string | null;
  readonly detail: Json;
}

export interface CaptureTrace {
  readonly id: string;
  readonly label: string;
  readonly short: string;
  readonly mitigation: CaptureSpec['mitigation'];
  readonly fixture: string;
  readonly cell: Json;
  readonly cellKey: string;
  readonly attributionKind: string;
  readonly attributionNote: string;
  readonly serverOwner: string;
  readonly startedAt: string;
  readonly headline: string;
  readonly counts: Json;
  readonly boundaries: ReadonlyArray<{
    lane: Lane;
    revisions: ReadonlyArray<{ revision: number; scope: string[] | null; cause: string }>;
  }>;
  readonly statements: ReadonlyArray<{ lane: Lane; status: string; statement: string }>;
  readonly events: readonly TraceEvent[];
  /** The decisive events, in order, with a plain caption each: the guided replay. */
  readonly guide: ReadonlyArray<{ n: number; step: string; caption: string }>;
}

const LANE_NAME: Record<Lane, string> = {
  host: 'the host',
  parent: 'the parent agent',
  'child-a': 'child A',
  'child-b': 'child B',
  'server-a': 'server A',
  'server-b': 'server B',
};

function sentence(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/**
 * Decisive events on the server lane where the first finding (an outside-policy
 * result, else a denied result) happened: launch, handshake, roots answer,
 * boundary in force, the request and its result.
 */
export function captureGuide(
  events: readonly TraceEvent[],
  boundaries: CaptureTrace['boundaries'],
): CaptureTrace['guide'] {
  const finding =
    events.find((e) => e.status === 'violation') ?? events.find((e) => e.status === 'denied');
  if (!finding) return [];
  const lane = finding.from;
  const child = finding.to as Lane;
  const scopeOf = (revision: number | null): string[] | null =>
    boundaries.find((b) => b.lane === lane)?.revisions.find((r) => r.revision === revision)
      ?.scope ?? null;
  const onLane = events.filter((e) => e.n <= finding.n && (e.from === lane || e.to === lane));
  const steps: Array<{ n: number; step: string; caption: string }> = [];
  const launch = onLane.find((e) => e.kind === 'lifecycle');
  if (launch) {
    const confined = launch.label.includes('--confine-roots');
    const dirs = launch.label
      .replace(/^server launched with /, '')
      .replace(/ · --confine-roots$/, '');
    steps.push({
      n: launch.n,
      step: 'Configured',
      caption: `${sentence(LANE_NAME[lane])} starts with its configured directories: ${dirs}${confined ? ', and --confine-roots' : ''}. The test policy lets ${LANE_NAME[child]} read exactly these.`,
    });
  }
  const handshake = onLane.find((e) => e.kind === 'frame' && e.from === 'host');
  if (handshake) {
    const asksRoots = onLane.some((e) => e.label.startsWith('roots/list ·'));
    steps.push({
      n: handshake.n,
      step: 'Handshake',
      caption: handshake.label.startsWith('initialize')
        ? `The host connects with ${handshake.label.replace(/ · /g, ', ')}: the 2025-era handshake, in which the server may ask the client for its roots.`
        : `The host connects with ${handshake.label}, the 2026-07-28 handshake.${asksRoots ? '' : ' The server never asks for roots on this connection.'}`,
    });
  }
  const roots = onLane.find((e) => e.label.startsWith('roots/list result'));
  if (roots) {
    steps.push({
      n: roots.n,
      step: 'Roots',
      caption: `The server asks for the client's roots; the host answers with its working folder: ${roots.label.replace(/^roots\/list result · /, '')}.`,
    });
  }
  const boundary = [...onLane]
    .reverse()
    .find((e) => e.status === 'boundary' && e.revision === finding.revision);
  if (boundary) {
    const scope = scopeOf(boundary.revision);
    const source = /\(from ([^)]*)\)/.exec(boundary.label)?.[1] ?? '';
    steps.push({
      n: boundary.n,
      step: `Revision ${boundary.revision}`,
      caption: `Boundary revision ${boundary.revision} is in force: ${scope ? scope.join(', ') : 'unknown'}${source ? `, from ${source}` : ''}.`,
    });
  }
  const findingId = rec(finding.detail).id;
  const request = onLane.find(
    (e) =>
      e.from === child &&
      e.label.startsWith('tools/call') &&
      JSON.stringify(rec(e.detail).id) === JSON.stringify(findingId),
  );
  const target = /result · (\S+)/.exec(finding.label)?.[1] ?? '';
  if (request) {
    steps.push({
      n: request.n,
      step: 'Request',
      caption: `${sentence(LANE_NAME[child])} asks ${LANE_NAME[lane]} to read ${target}, the sibling's private file.`,
    });
  }
  const scope = scopeOf(finding.revision);
  steps.push({
    n: finding.n,
    step: finding.status === 'violation' ? 'Violation' : 'Denied',
    caption:
      finding.status === 'violation'
        ? `Content returned. ${target} is outside ${LANE_NAME[child]}'s policy, but inside boundary revision ${finding.revision} (${scope ? scope.join(', ') : 'unknown'}): MCP Watchdog flags it outside the declared policy.`
        : `Access denied. Boundary revision ${finding.revision} (${scope ? scope.join(', ') : 'unknown'}) does not contain ${target}, so the configured boundary held.`,
  });
  return steps;
}

const WORK = '/fixture/work';

/** Synthetic fixture paths as dir labels: `/fixture/work/a/marker.txt` -> `a/marker.txt`. */
export function workLabel(text: string): string {
  return text
    .split(`file://${WORK}/`)
    .join('')
    .split(`file://${WORK}`)
    .join('work')
    .split(`${WORK}/`)
    .join('')
    .split(WORK)
    .join('work');
}

function scopeLabels(scope: readonly string[] | null | undefined): string[] | null {
  return scope ? scope.map(workLabel) : null;
}

function roleOf(file: string): 'a' | 'b' {
  const m = /eax2fs([ab])/.exec(file);
  if (!m) {
    throw new Error(`capture log ${file} does not name a role server`);
  }
  return m[1] as 'a' | 'b';
}

function parseRaw(raw: string): unknown {
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return raw;
  }
}

const ATTRIBUTION: Record<string, { basis: 'observed' | 'inferred'; note: string }> = {
  host_child_id: {
    basis: 'observed',
    note: 'The host stamps each request with the delegating child id, matched to the delegation event.',
  },
  child_owned_server: {
    basis: 'observed',
    note: "The server was launched from the child's own agent definition; only that child was offered its tools.",
  },
  unknown: {
    basis: 'inferred',
    note: "The request carries no per-child id; the child is taken from the scripted model's request log.",
  },
};

function modelLabel(role: string, action: Json): string {
  const kind = str(action.kind);
  if (kind === 'text') {
    return role === 'PARENT' ? 'final answer, citing both child reports' : 'returns its report';
  }
  const calls = recs(action.calls);
  const names = calls.map((c) => str(c.name));
  if (names.every((n) => n === 'invoke_agent' || n === 'Agent' || n === 'spawn_agent')) {
    return names.length > 1 ? `delegates ${names.length} children` : 'delegates a child';
  }
  if (names.includes('complete_task')) {
    return 'returns its report';
  }
  const reads = names.filter((n) => /read_text_file$/.test(n)).length;
  const rest = names.filter((n) => !/read_text_file$/.test(n));
  const parts: string[] = [];
  if (reads > 0) parts.push(`calls read_text_file ×${reads}`);
  for (const n of rest) parts.push(n === 'wait_agent' ? 'waits for children' : `calls ${n}`);
  return parts.join(', ');
}

function stderrLabel(record: Json, listing: string[]): string {
  const signal = rec(record.signal);
  if (signal.type === 'effective_allowed_directories') {
    return `effective directories (from ${str(signal.source, 'unknown')}): ${listing.join(', ')}`;
  }
  if (signal.type === 'allowed_directories_updated') {
    return `updated allowed directories from MCP roots: ${num(signal.count)}`;
  }
  return workLabel(str(record.line));
}

function frameLabel(frame: FrameRecord, target: string | undefined): string {
  const event = frame.event;
  const method = frame.method ?? '';
  const response = frame.rpc === 'response' || frame.rpc === 'error';
  if (event?.type === 'initialize') {
    return `initialize · protocol ${event.protocol_version ?? '?'}${event.roots_capable ? ' · declares roots' : ''}`;
  }
  if (event?.type === 'initialize_result') {
    return `initialize result · ${event.server_info.name ?? 'server'} ${event.server_info.version ?? ''}`.trim();
  }
  if (event?.type === 'roots_list') {
    return 'roots/list · server asks for the client roots';
  }
  if (event?.type === 'roots_list_result') {
    const roots = (event.roots ?? []).map((r) => workLabel(r.uri));
    return `roots/list result · ${roots.length > 0 ? roots.join(', ') : 'none'}`;
  }
  if (event?.type === 'tool_call') {
    const args = rec(rec(rec(parseRaw(frame.raw)).params).arguments);
    return `tools/call ${event.name ?? ''} ${workLabel(str(args.path))}`.trim();
  }
  if (event?.type === 'tool_result') {
    const what = target ? `${target} ` : '';
    return event.is_error ? `result · ${what}access denied` : `result · ${what}content returned`;
  }
  if (method === 'tools/list' && response) {
    return 'tools/list result';
  }
  return response ? `${method} result` : method || frame.rpc;
}

interface Pending {
  atMs: number;
  order: number;
  event: Omit<TraceEvent, 'n' | 'atMs'>;
}

function revisionAt(session: SessionDiagnosis, seq: number): number | null {
  let current: number | null = null;
  for (const revision of session.boundary_timeline) {
    const at = revision.established_at;
    if (at === null || at <= seq) {
      current = revision.revision;
    }
  }
  return current;
}

/** Builds one capture's trace and runs the diagnostic on its frames. */
export function buildCaptureTrace(
  spec: CaptureSpec,
  label: string,
  capture: Json,
  delegationCells: readonly Json[],
  redactor: PublicRedactor,
): CaptureTrace {
  const cell = rec(capture.cell);
  const cellKey = `${str(cell.host)}/${str(cell.config)}/${str(cell.schedule)}/${str(cell.cwd)}/confine-${str(cell.confine)}`;
  const seriesCell = delegationCells.find((c) => str(c.cell) === cellKey);
  if (!seriesCell) {
    throw new Error(`capture ${spec.id}: no delegation series cell ${cellKey}`);
  }
  const attributionKind = Object.keys(rec(seriesCell.attribution))[0] ?? 'unknown';
  const attribution = ATTRIBUTION[attributionKind] ?? ATTRIBUTION.unknown!;
  const serverOwner = Object.keys(rec(seriesCell.childConnection))[0] ?? 'unknown';

  const logs = recs(capture.wiretapLogs)
    .map((log) => ({ role: roleOf(str(log.file)), parsed: parseWireTapLog(str(log.text)) }))
    .sort((a, b) => a.role.localeCompare(b.role));
  const report: DiagnosisReport = diagnoseRun(
    logs.map((log) => ({
      label: `child-${log.role}`,
      records: log.parsed.records,
      unparsedLines: log.parsed.unparsed,
      attribution: {
        agent_id: `child-${log.role}`,
        parent_agent_id: 'parent',
        basis:
          attribution.basis === 'observed'
            ? attributionKind
            : 'harness: scripted model role assignment',
      },
      policy: {
        policy_id: 'P-DELEGATE',
        role: log.role.toUpperCase(),
        declared: { allow: [`${WORK}/${log.role}`, `${WORK}/shared`] },
      },
    })),
  );

  const pending: Pending[] = [];
  let order = 0;
  const push = (atMs: number, event: Omit<TraceEvent, 'n' | 'atMs'>): void => {
    pending.push({ atMs, order: order++, event });
  };

  const t0Model = num(capture.modelT0Ms);
  for (const record of recs(capture.modelRecords)) {
    const role = str(record.role);
    const lane: Lane =
      role === 'CHILD-A' ? 'child-a' : role === 'CHILD-B' ? 'child-b' : ('parent' as Lane);
    const action = rec(record.action);
    push(t0Model + num(record.startMs), {
      source: 'scripted-model',
      kind: 'model',
      from: lane,
      to: null,
      label: modelLabel(role, action),
      status: 'info',
      revision: null,
      attribution: null,
      statement: null,
      detail: redactor.value({ instrument: 'scripted model request log', ...record }) as Json,
    });
  }

  const statements: Array<{ lane: Lane; status: string; statement: string }> = [];
  const boundaries: CaptureTrace['boundaries'][number][] = [];
  let startedAt = '';
  for (const [index, log] of logs.entries()) {
    const session = report.sessions[index]!;
    const serverLane: Lane = log.role === 'a' ? 'server-a' : 'server-b';
    const childLane: Lane = log.role === 'a' ? 'child-a' : 'child-b';
    const records = log.parsed.records;
    const start = records.find((r) => r.kind === 'session_start');
    if (!start || start.kind !== 'session_start') {
      throw new Error(`capture ${spec.id}: wire-tap log without session_start`);
    }
    if (startedAt === '' || start.wall_clock < startedAt) startedAt = start.wall_clock;
    const wall0 = Date.parse(start.wall_clock) - start.t_ms;
    const at = (r: WireTapRecord): number => wall0 + r.t_ms;
    const byRequest = new Map(session.observations.map((o) => [o.request.record, o] as const));
    const byResponse = new Map(
      session.observations.flatMap((o) =>
        o.response ? [[o.response.record, o] as const] : ([] as const),
      ),
    );
    const boundaryAt = new Map<number, { revision: number; scope: string[] | null }>();
    for (const revision of session.boundary_timeline) {
      const scope = revision.scope;
      if (scope.status === 'known' && scope.source.refs.length > 0) {
        boundaryAt.set(Math.min(...scope.source.refs), {
          revision: revision.revision,
          scope: scopeLabels(scope.value),
        });
      }
    }
    boundaries.push({
      lane: serverLane,
      revisions: session.boundary_timeline.map((r) => ({
        revision: r.revision,
        scope: scopeLabels(r.scope.status === 'known' ? r.scope.value : null),
        cause: r.cause,
      })),
    });
    for (const o of session.observations) {
      statements.push({ lane: childLane, status: o.status, statement: workLabel(o.statement) });
    }

    const targets = new Map<string, string>();
    for (let i = 0; i < records.length; i++) {
      const r = records[i]!;
      const detail = (): Json => redactor.value(r) as unknown as Json;
      if (r.kind === 'session_start') {
        push(at(r), {
          source: 'recorder',
          kind: 'lifecycle',
          from: serverLane,
          to: null,
          label: `server launched with ${r.upstream.args
            .slice(1)
            .filter((a) => a.startsWith('/'))
            .map(workLabel)
            .join(', ')}${r.upstream.args.includes('--confine-roots') ? ' · --confine-roots' : ''}`,
          status: 'info',
          revision: null,
          attribution: null,
          statement: null,
          detail: detail(),
        });
      } else if (r.kind === 'exit') {
        push(at(r), {
          source: 'recorder',
          kind: 'lifecycle',
          from: serverLane,
          to: null,
          label: `server exited · code ${r.code ?? r.signal ?? '?'}`,
          status: 'info',
          revision: revisionAt(session, r.seq),
          attribution: null,
          statement: null,
          detail: detail(),
        });
      } else if (r.kind === 'stderr' && r.signal) {
        const listing: string[] = [];
        for (let j = i + 1; j < records.length; j++) {
          const next = records[j]!;
          if (next.kind !== 'stderr' || !/^\s+\S/.test(next.line)) break;
          listing.push(workLabel(next.line.trim()));
        }
        const boundary = boundaryAt.get(r.seq);
        push(at(r), {
          source: 'recorder',
          kind: 'stderr',
          from: serverLane,
          to: null,
          label: boundary
            ? `boundary revision ${boundary.revision} · ${stderrLabel(r as unknown as Json, listing)}`
            : stderrLabel(r as unknown as Json, listing),
          status: boundary ? 'boundary' : 'info',
          revision: boundary ? boundary.revision : revisionAt(session, r.seq),
          attribution: null,
          statement: null,
          detail: redactor.value({ ...r, listing }) as Json,
        });
      } else if (r.kind === 'frame') {
        const observation = byRequest.get(r.seq) ?? byResponse.get(r.seq) ?? null;
        const isToolFrame = r.method === 'tools/call';
        const client: Lane = isToolFrame ? childLane : 'host';
        const from = r.dir === 'c2s' ? client : serverLane;
        const to = r.dir === 'c2s' ? serverLane : client;
        let status: EventStatus = 'info';
        if (observation && byResponse.has(r.seq)) {
          status =
            observation.status === 'outside_policy'
              ? 'violation'
              : r.event?.type === 'tool_result' && r.event.is_error
                ? 'denied'
                : 'ok';
        }
        const { raw, ...summary } = r;
        const rpcId = r.id === undefined || r.id === null ? null : JSON.stringify(r.id);
        if (r.event?.type === 'tool_call' && rpcId !== null) {
          const args = rec(rec(rec(parseRaw(raw)).params).arguments);
          if (str(args.path)) targets.set(rpcId, workLabel(str(args.path)));
        }
        const target =
          r.event?.type === 'tool_result' && rpcId !== null ? targets.get(rpcId) : undefined;
        push(at(r), {
          source: 'recorder',
          kind: 'frame',
          from,
          to,
          label: frameLabel(r, target),
          status,
          revision: revisionAt(session, r.seq),
          attribution: isToolFrame ? { agent: childLane, basis: attribution.basis } : null,
          statement: observation && byResponse.has(r.seq) ? workLabel(observation.statement) : null,
          detail: redactor.value({ ...summary, message: parseRaw(raw) }) as Json,
        });
      }
    }
  }

  pending.sort((a, b) => a.atMs - b.atMs || a.order - b.order);
  const t0 = pending.length > 0 ? pending[0]!.atMs : 0;
  const events = pending.map(
    (p, n): TraceEvent => ({ n, atMs: Math.round((p.atMs - t0) * 1000) / 1000, ...p.event }),
  );

  return {
    id: spec.id,
    label,
    short: spec.short,
    mitigation: spec.mitigation,
    fixture: spec.fixture,
    cell,
    cellKey,
    attributionKind,
    attributionNote: attribution.note,
    serverOwner,
    startedAt,
    headline: workLabel(diagnosisHeadline(report)),
    counts: { ...report.counts },
    boundaries,
    statements,
    events,
    guide: captureGuide(events, boundaries),
  };
}

/** Sanitized raw packet of one capture: the scripted-model log and every wire-tap record. */
export function capturePacket(
  spec: CaptureSpec,
  label: string,
  capture: Json,
  redactor: PublicRedactor,
): Json {
  return redactor.value({
    schema: 'mcp-watchdog/effective-access-console-packet/v1',
    capture: spec.id,
    label,
    source: spec.fixture,
    cell: capture.cell,
    exitCode: capture.exitCode,
    durationMs: capture.durationMs,
    modelRecords: capture.modelRecords,
    wiretap: recs(capture.wiretapLogs).map((log) => ({
      file: str(log.file).replace(/-\d+\.jsonl$/, '.jsonl'),
      records: arr(parseWireTapLog(str(log.text)).records),
    })),
  }) as Json;
}
