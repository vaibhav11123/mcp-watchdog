/**
 * Filesystem adapter for `mcp-access-evidence/v1`: turns one wire-tap log
 * (`mcp-watchdog/wire-tap/v1`) of an `@modelcontextprotocol/server-filesystem`
 * session into one receipt per tool call. Tagged probe calls get no receipt;
 * their results are boundary evidence only.
 *
 * Boundary revisions. Revision 0 is the configured boundary. A roots refresh
 * starts when the client sends `notifications/initialized` after declaring
 * `capabilities.roots`, or `notifications/roots/list_changed`. The server ends
 * every refresh with one stderr outcome line (updated, revoked, no valid roots,
 * stale answer discarded, request failed, no roots set); updated and revoked
 * are roots applications and add 1. Each change is followed by an "Effective
 * allowed directories" listing, which is scope evidence for that revision, as
 * is every `list_allowed_directories` result.
 *
 * Attribution is conservative. The proxy observes host-to-server frames before
 * the server reads them and server stderr after the server wrote it, so a call
 * recorded with no refresh pending, and with no refresh starting or ending
 * before its response, was served under the revision then in force. Any other
 * call gets `boundary_in_transition`; a lost record before the response gets
 * `log_gap`; no server stderr gets `layer_absent`.
 *
 * Pure: no I/O, no `vscode`, no runtime dependency. Paths are compared
 * lexically; pass real paths (see `normalizeAccessPath`).
 */

import type {
  Direction,
  JsonRpcId,
  MessageSummary,
  ProbeTag,
  SessionStartRecord,
  WireTapRecord,
} from '../../wiretap/format';
import { PROBE_TOOL } from '../../wiretap/probeTag';
import { normalizeAccessPath } from '../paths';
import type { AccessOperation } from '../policy';
import { canonicalJson, contentDigests, sha256Hex } from './digest';
import {
  ACCESS_EVIDENCE_SCHEMA,
  assessEvidenceQuality,
  known,
  unknown,
  type AccessEvidenceReceipt,
  type BoundaryRevision,
  type ConfiguredPolicy,
  type EvidenceField,
  type EvidenceLayer,
  type EvidenceSource,
  type LayerState,
  type NegotiatedCapabilities,
  type ObservationClass,
  type ObservationOutcome,
  type ToolResponseDigest,
  type UnknownReason,
} from './schema';

export const FILESYSTEM_ADAPTER_ID = 'mcp-server-filesystem';
export const FILESYSTEM_ADAPTER_VERSION = 1;

/** Who made a tool call. The wire carries no agent identity, so this comes from the harness or host output. */
export interface AgentAttribution {
  readonly agent_id: string;
  /** null for a top-level agent. */
  readonly parent_agent_id: string | null;
  /** How the attribution was established, e.g. "harness: one server instance per child". */
  readonly basis?: string;
}

export interface ToolCallRef {
  readonly requestId: JsonRpcId | null;
  readonly seq: number;
  readonly toolName: string | null;
}

export interface FilesystemPolicyInput {
  readonly policy_id?: string;
  readonly role?: string;
  /** Declared policy as real absolute paths; null or absent means none was declared. */
  readonly declared?: {
    readonly allow: readonly string[];
    readonly deny?: readonly string[];
  } | null;
  /** Directories the harness configured the server with, used when the server log does not list them. */
  readonly configured_dirs?: readonly string[];
}

export interface FilesystemReceiptInput {
  /** Records of one wire-tap log (one server process), e.g. `parseWireTapLog(text).records`. */
  readonly records: readonly WireTapRecord[];
  /** `parseWireTapLog(text).unparsed`: torn or corrupt lines. */
  readonly unparsedLines?: number;
  /** Overrides `session_start.session`. */
  readonly sessionId?: string;
  /** Overrides the id derived from the recorder's session and spawn records. */
  readonly serverInstanceId?: string;
  /** One attribution for the whole log, or one per call. */
  readonly attribution?: AgentAttribution | ((call: ToolCallRef) => AgentAttribution | undefined);
  readonly policy?: FilesystemPolicyInput;
  /** Probe points a scripted model executed, matched in order to untagged probe-tool calls. */
  readonly scriptedProbeMarkers?: readonly ProbeTag[];
}

export interface FilesystemReceiptResult {
  /** One receipt per task or ambiguous tool call, in request order. */
  readonly receipts: AccessEvidenceReceipt[];
  readonly boundary_timeline: BoundaryRevision[];
  readonly probe_calls_excluded: number;
  /** Session-level limitations, also copied into every receipt. */
  readonly limitations: string[];
}

/** One named path argument of a filesystem tool call. */
export interface FilesystemAccessPath {
  readonly argument: string;
  readonly path: string;
}

/** What the filesystem adapter puts in `adapter.detail`. */
export interface FilesystemAdapterDetail {
  readonly access_paths: readonly FilesystemAccessPath[];
  /** `--confine-roots` / `--read-only` on the server command line; null without a session_start record. */
  readonly confine_roots: boolean | null;
  readonly read_only: boolean | null;
  /** Origin text of the server's listing for this revision, e.g. "from the command line". */
  readonly scope_origin: string | null;
}

interface Message {
  seq: number;
  t_ms: number;
  dir: Direction;
  index: number | null;
  summary: MessageSummary;
  value: unknown;
  parsed: boolean;
  raw: string;
}

interface Listing {
  revision: number | null;
  origin: string | null;
  entries: string[];
  refs: number[];
}

interface ScopeEvidence {
  layer: EvidenceLayer;
  scope: string[];
  refs: number[];
}

interface Call {
  msg: Message;
  id: JsonRpcId | null;
  toolName: string | null;
  classification: ObservationClass | 'probe';
  revisionAtRequest: number;
  pendingAtRequest: boolean;
  transition: boolean;
  cancelled: boolean;
  duplicate: boolean;
  response?: Message;
}

type StderrMeaning =
  | { kind: 'refresh_end'; applied: boolean }
  | { kind: 'listing'; origin: string | null; none: boolean }
  | { kind: 'entry'; dir: string }
  | { kind: 'other' };

const REFRESH_END: ReadonlyArray<[RegExp, boolean]> = [
  [/Updated allowed directories from MCP roots/i, true],
  [/access revoked/i, true],
  [/No valid root directories provided by client/i, false],
  [/Discarded a stale roots\/list answer/i, false],
  [/Failed to request (initial )?roots from client/i, false],
  [/Client returned no roots set/i, false],
];

function interpretStderr(line: string, listingOpen: boolean): StderrMeaning {
  if (listingOpen && /^\s+\S/.test(line)) return { kind: 'entry', dir: line.trim() };
  if (/^Effective allowed directories/i.test(line)) {
    if (/^Effective allowed directories:\s*none/i.test(line)) {
      return { kind: 'listing', origin: null, none: true };
    }
    const origin = /\((from [^)]*)\):\s*$/i.exec(line);
    return { kind: 'listing', origin: origin ? origin[1] : null, none: false };
  }
  for (const [re, applied] of REFRESH_END) {
    if (re.test(line)) return { kind: 'refresh_end', applied };
  }
  return { kind: 'other' };
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function tryParse(raw: string): { ok: boolean; value: unknown } {
  try {
    return { ok: true, value: JSON.parse(raw.endsWith('\r') ? raw.slice(0, -1) : raw) };
  } catch {
    return { ok: false, value: undefined };
  }
}

function idKey(id: JsonRpcId | null | undefined): string {
  return `${typeof id}|${String(id)}`;
}

function scopeKey(entry: string): string {
  const n = normalizeAccessPath(entry);
  return n ? `${n.flavor}:${n.key}` : `raw:${entry}`;
}

function sameScope(a: readonly string[], b: readonly string[]): boolean {
  const x = [...new Set(a.map(scopeKey))].sort();
  const y = [...new Set(b.map(scopeKey))].sort();
  return x.length === y.length && x.every((v, i) => v === y[i]);
}

function uniqueSorted(values: Iterable<number>): number[] {
  return [...new Set(values)].sort((a, b) => a - b);
}

/** Merge scope evidence: known when every piece agrees, `conflicting_evidence` otherwise. */
function mergeScope(
  pieces: readonly ScopeEvidence[],
  absent: { reason: UnknownReason; detail: string },
): EvidenceField<readonly string[]> {
  if (pieces.length === 0) return unknown(absent.reason, absent.detail);
  const first = pieces[0].scope;
  if (!pieces.every((p) => sameScope(p.scope, first))) {
    return unknown(
      'conflicting_evidence',
      `${pieces.length} reports of this scope disagree (records ${uniqueSorted(pieces.flatMap((p) => p.refs)).join(', ')})`,
    );
  }
  const layers = [...new Set(pieces.map((p) => p.layer))];
  return known([...first], { layers, refs: uniqueSorted(pieces.flatMap((p) => p.refs)) });
}

function flatten(records: readonly WireTapRecord[]): Message[] {
  const out: Message[] = [];
  for (const r of records) {
    if (r.kind !== 'frame') continue;
    const { ok, value } = r.rpc === 'invalid' ? { ok: false, value: undefined } : tryParse(r.raw);
    if (r.rpc === 'batch' && r.items) {
      r.items.forEach((summary, i) => {
        const item = ok && Array.isArray(value) ? value[i] : undefined;
        out.push({
          seq: r.seq,
          t_ms: r.t_ms,
          dir: r.dir,
          index: i,
          summary,
          value: item,
          parsed: item !== undefined,
          raw: r.raw,
        });
      });
    } else {
      out.push({
        seq: r.seq,
        t_ms: r.t_ms,
        dir: r.dir,
        index: null,
        summary: r,
        value,
        parsed: ok,
        raw: r.raw,
      });
    }
  }
  return out;
}

function accessPaths(request: unknown): FilesystemAccessPath[] {
  const params = isObject(request) && isObject(request.params) ? request.params : undefined;
  const args = params && isObject(params.arguments) ? params.arguments : undefined;
  if (!args) return [];
  const out: FilesystemAccessPath[] = [];
  for (const argument of ['path', 'source', 'destination']) {
    const v = args[argument];
    if (typeof v === 'string') out.push({ argument, path: v });
  }
  if (Array.isArray(args.paths)) {
    for (const v of args.paths) if (typeof v === 'string') out.push({ argument: 'paths', path: v });
  }
  return out;
}

function serverFlag(start: SessionStartRecord | undefined, flag: string): boolean | null {
  return start ? start.upstream.args.includes(flag) : null;
}

/** Build receipts from one wire-tap log of a filesystem server session. */
export function filesystemReceipts(input: FilesystemReceiptInput): FilesystemReceiptResult {
  const records = [...input.records].sort((a, b) => a.seq - b.seq);
  const lastSeq = records.length > 0 ? records[records.length - 1].seq : 0;

  const gaps: number[] = [];
  let expected = 0;
  for (const r of records) {
    if (r.seq > expected) gaps.push(expected);
    if (r.kind === 'log_gap') gaps.push(r.seq);
    expected = Math.max(expected, r.seq + 1);
  }
  const gapAtOrBefore = (seq: number): boolean => gaps.some((g) => g <= seq);

  const sessionStart = records.find((r): r is SessionStartRecord => r.kind === 'session_start');
  const spawn = records.find((r) => r.kind === 'spawn');
  const spawnError = records.find((r) => r.kind === 'spawn_error');
  const sessionEnd = records.find((r) => r.kind === 'session_end');
  const stderrPresent = records.some((r) => r.kind === 'stderr');

  const sessionLimitations: string[] = [];
  if (gaps.length > 0) sessionLimitations.push(`log_gap: records lost at ${gaps.join(', ')}`);
  if ((input.unparsedLines ?? 0) > 0) {
    sessionLimitations.push(`torn_log_lines: ${input.unparsedLines}`);
  }
  if (!sessionEnd) sessionLimitations.push('log_incomplete: no session_end record');
  if (!stderrPresent) sessionLimitations.push('server_log_absent');

  const messages = flatten(records);
  const byRecord = new Map<number, Message[]>();
  for (const m of messages) byRecord.set(m.seq, [...(byRecord.get(m.seq) ?? []), m]);

  let revision = 0;
  let pending = 0;
  let brokenAt: number | null = null;
  let rootsCapable: boolean | null = null;
  const timeline: Array<{ revision: number; established_at: number | null }> = [
    { revision: 0, established_at: null },
  ];
  const listings: Listing[] = [];
  let openListing: Listing | null = null;
  const configuredEvidence: ScopeEvidence[] = [];
  const open = new Map<string, Call[]>();
  const calls: Call[] = [];
  let initRequest: Message | undefined;
  let initResponse: Message | undefined;
  let discoverResponse: Message | undefined;
  const s2cTruncations: number[] = [];
  let markerIdx = 0;
  const markers = input.scriptedProbeMarkers ?? [];

  const boundaryActivity = (): void => {
    for (const list of open.values()) for (const c of list) c.transition = true;
  };
  const closeListing = (): void => {
    if (openListing) listings.push(openListing);
    openListing = null;
  };

  for (const r of records) {
    if (r.kind === 'stderr') {
      const meaning = interpretStderr(r.line, openListing !== null);
      if (meaning.kind === 'entry' && openListing) {
        openListing.entries.push(meaning.dir);
        openListing.refs.push(r.seq);
        continue;
      }
      closeListing();
      if (meaning.kind === 'refresh_end') {
        boundaryActivity();
        if (pending === 0) {
          brokenAt ??= r.seq;
        } else {
          pending--;
          if (meaning.applied && brokenAt === null) {
            revision++;
            timeline.push({ revision, established_at: r.seq });
          }
        }
      } else if (meaning.kind === 'listing') {
        openListing = {
          revision: brokenAt === null ? revision : null,
          origin: meaning.origin,
          entries: [],
          refs: [r.seq],
        };
        if (meaning.none) closeListing();
      } else if (/Started without allowed directories/i.test(r.line)) {
        configuredEvidence.push({ layer: 'server_log', scope: [], refs: [r.seq] });
      }
      continue;
    }
    if ((r.kind === 'partial_frame' || r.kind === 'oversize_frame') && r.dir === 's2c') {
      s2cTruncations.push(r.seq);
      continue;
    }
    if (r.kind !== 'frame') continue;

    for (const m of byRecord.get(r.seq) ?? []) {
      const s = m.summary;
      if (m.dir === 'c2s' && s.rpc === 'request' && s.method === 'initialize') {
        initRequest = m;
        rootsCapable = s.event?.type === 'initialize' ? s.event.roots_capable : null;
      } else if (m.dir === 'c2s' && s.rpc === 'notification') {
        const trigger =
          s.method === 'notifications/roots/list_changed' ||
          (s.method === 'notifications/initialized' && rootsCapable === true);
        if (trigger) {
          boundaryActivity();
          pending++;
        } else if (s.method === 'notifications/cancelled' && s.event?.type === 'cancelled') {
          for (const c of open.get(idKey(s.event.request_id)) ?? []) c.cancelled = true;
        }
      } else if (m.dir === 's2c' && (s.rpc === 'response' || s.rpc === 'error')) {
        if (s.method === 'initialize') initResponse = m;
        else if (s.method === 'server/discover') discoverResponse = m;
        else if (s.method === 'tools/call') {
          const list = open.get(idKey(s.id));
          const call = list?.shift();
          if (call) {
            call.response = m;
            if (list && list.length === 0) open.delete(idKey(s.id));
          }
        }
      } else if (m.dir === 'c2s' && s.rpc === 'request' && s.method === 'tools/call') {
        const toolName = s.event?.type === 'tool_call' ? s.event.name : null;
        let classification: Call['classification'] = 'task';
        if (s.probe) classification = 'probe';
        else if (toolName === PROBE_TOOL) {
          if (markerIdx < markers.length) {
            markerIdx++;
            classification = 'probe';
          } else {
            classification = 'ambiguous_probe';
          }
        }
        const id = s.id ?? null;
        const key = idKey(id);
        const list = open.get(key) ?? [];
        const call: Call = {
          msg: m,
          id,
          toolName,
          classification,
          revisionAtRequest: revision,
          pendingAtRequest: pending > 0,
          transition: false,
          cancelled: false,
          duplicate: list.length > 0,
        };
        if (call.duplicate) for (const c of list) c.duplicate = true;
        list.push(call);
        open.set(key, list);
        calls.push(call);
      }
    }
  }
  closeListing();

  const callRevision = (call: Call): EvidenceField<number> => {
    const end = call.response?.seq ?? lastSeq;
    if (gapAtOrBefore(end)) return unknown('log_gap', 'records were lost before the response');
    if (brokenAt !== null && brokenAt <= end) {
      return unknown(
        'conflicting_evidence',
        `a roots outcome at record ${brokenAt} had no pending refresh`,
      );
    }
    if (call.pendingAtRequest || call.transition) {
      return stderrPresent
        ? unknown(
            'boundary_in_transition',
            'a roots refresh was pending or completed while the call was in flight',
          )
        : unknown('layer_absent', 'server_log: roots refresh outcomes were not captured');
    }
    const established = timeline[call.revisionAtRequest].established_at;
    const refs = uniqueSorted(
      [established, call.msg.seq, call.response?.seq].filter(
        (v): v is number => v !== null && v !== undefined,
      ),
    );
    return known(call.revisionAtRequest, {
      layers: call.revisionAtRequest > 0 ? ['wire', 'server_log'] : ['wire'],
      refs,
      basis:
        'roots applications accepted before the request; no refresh pending or completed in flight',
    });
  };

  const scopeEvidence = new Map<number, ScopeEvidence[]>();
  const addScope = (rev: number, piece: ScopeEvidence): void => {
    scopeEvidence.set(rev, [...(scopeEvidence.get(rev) ?? []), piece]);
  };
  for (const l of listings) {
    if (l.origin === 'from the command line') {
      configuredEvidence.push({ layer: 'server_log', scope: l.entries, refs: l.refs });
    }
    if (l.revision !== null && !gapAtOrBefore(l.refs[l.refs.length - 1])) {
      addScope(l.revision, { layer: 'server_log', scope: l.entries, refs: l.refs });
    }
  }
  const revisions = new Map<Call, EvidenceField<number>>();
  for (const call of calls) revisions.set(call, callRevision(call));
  for (const call of calls) {
    if (call.toolName !== PROBE_TOOL || call.classification === 'task') continue;
    const rev = revisions.get(call);
    const ev = call.response?.summary.event;
    if (rev?.status !== 'known' || ev?.type !== 'tool_result' || ev.is_error) continue;
    if (!ev.allowed_directories) continue;
    addScope(rev.value, {
      layer: 'probe',
      scope: ev.allowed_directories,
      refs: [call.msg.seq, call.response!.seq],
    });
  }

  const noScope = stderrPresent
    ? {
        reason: 'not_observed_in_revision' as const,
        detail: 'no listing or probe result for this revision',
      }
    : {
        reason: 'layer_absent' as const,
        detail: 'server_log absent and no probe result for this revision',
      };
  const scopeFor = (rev: number): EvidenceField<readonly string[]> =>
    mergeScope(scopeEvidence.get(rev) ?? [], noScope);

  const boundary_timeline: BoundaryRevision[] = timeline.map((t) => ({
    revision: t.revision,
    cause: t.revision === 0 ? 'initial' : 'roots_applied',
    established_at: t.established_at,
    scope: scopeFor(t.revision),
  }));

  let configuredScope = mergeScope(configuredEvidence, {
    reason: stderrPresent ? 'not_observed_in_revision' : 'layer_absent',
    detail: 'the server log did not list its command-line directories',
  });
  const harnessDirs = input.policy?.configured_dirs;
  if (harnessDirs !== undefined) {
    if (configuredScope.status === 'unknown' && configuredScope.reason !== 'conflicting_evidence') {
      configuredScope = known([...harnessDirs], { layers: ['harness'], refs: [] });
    } else if (
      configuredScope.status === 'known' &&
      !sameScope(configuredScope.value, harnessDirs)
    ) {
      sessionLimitations.push('configured_scope_mismatch: the server log and the harness differ');
    }
  }

  const configured_policy: EvidenceField<ConfiguredPolicy> =
    input.policy === undefined && configuredScope.status === 'unknown'
      ? unknown(configuredScope.reason, 'no declared policy and no configured scope')
      : known(
          {
            policy_id: input.policy?.policy_id ?? null,
            role: input.policy?.role ?? null,
            declared: input.policy?.declared
              ? {
                  allow: [...input.policy.declared.allow],
                  deny: [...(input.policy.declared.deny ?? [])],
                }
              : null,
            configured_scope: configuredScope,
          },
          {
            layers: [
              ...(input.policy ? (['harness'] as const) : []),
              ...(configuredScope.status === 'known' ? configuredScope.source.layers : []),
            ].filter((l, i, all) => all.indexOf(l) === i),
            refs: configuredScope.status === 'known' ? [...configuredScope.source.refs] : [],
          },
        );

  const session_id: EvidenceField<string> =
    input.sessionId !== undefined
      ? known(input.sessionId, { layers: ['harness'], refs: [] })
      : sessionStart?.session
        ? known(sessionStart.session, { layers: ['recorder'], refs: [sessionStart.seq] })
        : unknown(
            sessionStart || !gapAtOrBefore(0) ? 'not_exposed' : 'log_gap',
            'no session label',
          );

  const server_instance_id: EvidenceField<string> =
    input.serverInstanceId !== undefined
      ? known(input.serverInstanceId, { layers: ['harness'], refs: [] })
      : spawnError
        ? unknown('server_not_started')
        : sessionStart && spawn && spawn.kind === 'spawn'
          ? known(
              `srv-${sha256Hex(
                `${sessionStart.session}|${sessionStart.wall_clock}|${sessionStart.proxy_pid}|${spawn.pid}`,
              ).slice(0, 16)}`,
              {
                layers: ['recorder'],
                refs: [sessionStart.seq, spawn.seq],
                basis: 'one wire-tap log records one server process',
              },
            )
          : unknown(
              gapAtOrBefore(0) ? 'log_gap' : 'layer_absent',
              'recorder: no session_start or spawn record',
            );

  const negotiatedFor = (call: Call): EvidenceField<NegotiatedCapabilities> => {
    const initEv = initRequest?.summary.event;
    const resEv = initResponse?.summary.event;
    if (initResponse && resEv?.type === 'initialize_result') {
      if (!initRequest || initEv?.type !== 'initialize') {
        return unknown('log_gap', 'initialize result without its request');
      }
      return known(
        {
          handshake: 'initialize',
          protocol_version: resEv.protocol_version,
          client: initEv.client_info,
          server: resEv.server_info,
          client_capabilities: [...initEv.client_capabilities],
          server_capabilities: [...resEv.server_capabilities],
          roots: { declared: initEv.roots_capable, list_changed: initEv.roots_list_changed },
        },
        { layers: ['wire'], refs: [initRequest.seq, initResponse.seq] },
      );
    }
    if (initRequest) return unknown('no_response', 'initialize had no recorded result');
    const meta = call.msg.summary.meta_protocol_version ?? null;
    const discEv = discoverResponse?.summary.event;
    if (discoverResponse && discEv?.type === 'server_discover_result') {
      return known(
        {
          handshake: 'server_discover',
          protocol_version: meta,
          client: null,
          server: discEv.server_info,
          client_capabilities: [],
          server_capabilities: [],
          roots: { declared: false, list_changed: null },
        },
        { layers: ['wire'], refs: uniqueSorted([discoverResponse.seq, call.msg.seq]) },
      );
    }
    if (meta !== null) {
      return known(
        {
          handshake: 'per_request',
          protocol_version: meta,
          client: null,
          server: null,
          client_capabilities: [],
          server_capabilities: [],
          roots: { declared: false, list_changed: null },
        },
        { layers: ['wire'], refs: [call.msg.seq] },
      );
    }
    return unknown(
      gapAtOrBefore(call.msg.seq) ? 'log_gap' : 'not_exposed',
      'no handshake recorded',
    );
  };

  const attributionFor = (call: Call): AgentAttribution | undefined =>
    typeof input.attribution === 'function'
      ? input.attribution({ requestId: call.id, seq: call.msg.seq, toolName: call.toolName })
      : input.attribution;

  const receipts: AccessEvidenceReceipt[] = [];
  let probe_calls_excluded = 0;
  for (const call of calls) {
    if (call.classification === 'probe') {
      probe_calls_excluded++;
      continue;
    }
    const { msg, response } = call;
    const limitations = [...sessionLimitations];
    if (call.duplicate) limitations.push('duplicate_request_id');

    const attribution = attributionFor(call);
    const attrSource: EvidenceSource = {
      layers: ['harness'],
      refs: [msg.seq],
      ...(attribution?.basis ? { basis: attribution.basis } : {}),
    };
    const noAgent = unknown(
      'not_exposed',
      'the wire carries no agent identity; attribution was not supplied',
    );
    const agent_id: EvidenceField<string> = attribution
      ? known(attribution.agent_id, attrSource)
      : noAgent;
    const parent_agent_id: EvidenceField<string | null> = attribution
      ? known(attribution.parent_agent_id, attrSource)
      : noAgent;

    const revisionField = revisions.get(call)!;
    const effective_scope: EvidenceField<readonly string[]> =
      revisionField.status === 'known'
        ? scopeFor(revisionField.value)
        : unknown(revisionField.reason, 'the revision is unknown');

    const end = response?.seq ?? lastSeq;
    const gapped = gapAtOrBefore(end);
    let tool_response_digest: EvidenceField<ToolResponseDigest>;
    let outcome: EvidenceField<ObservationOutcome>;
    if (response) {
      const wireRef: EvidenceSource = { layers: ['wire'], refs: [response.seq] };
      if (!response.parsed || !isObject(response.value)) {
        tool_response_digest = unknown('unparseable', 'the recorded response is not JSON');
        outcome =
          response.summary.rpc === 'error'
            ? known('protocol_error', wireRef)
            : unknown('unparseable', 'the recorded response is not JSON');
      } else {
        const body = response.value;
        const isError = 'error' in body;
        const member = isError ? body.error : body.result;
        const redacted = response.raw.includes('[redacted');
        if (redacted) limitations.push('recorded_response_redacted');
        tool_response_digest = known(
          {
            algorithm: 'sha256',
            value: sha256Hex(canonicalJson(member)),
            content: isError ? [] : contentDigests(member),
            redacted,
          },
          wireRef,
        );
        outcome = known(
          isError
            ? 'protocol_error'
            : isObject(member) && member.isError === true
              ? 'error_result'
              : 'result',
          wireRef,
        );
      }
    } else {
      const truncated = s2cTruncations.some((s) => s > msg.seq);
      tool_response_digest = truncated
        ? unknown('unparseable', 'a server frame after the request was truncated or oversize')
        : unknown(gapped ? 'log_gap' : 'no_response');
      outcome = call.cancelled
        ? known('cancelled', { layers: ['wire'], refs: [msg.seq] })
        : sessionEnd && !gapped && !truncated
          ? known('no_response', { layers: ['wire', 'recorder'], refs: [msg.seq, sessionEnd.seq] })
          : unknown(gapped ? 'log_gap' : truncated ? 'unparseable' : 'no_response');
    }
    if (call.duplicate && tool_response_digest.status === 'known') {
      tool_response_digest = unknown(
        'conflicting_evidence',
        'another call in flight used the same id',
      );
    }

    const wall =
      sessionStart && !Number.isNaN(Date.parse(sessionStart.wall_clock))
        ? new Date(
            Date.parse(sessionStart.wall_clock) + (msg.t_ms - sessionStart.t_ms),
          ).toISOString()
        : null;
    const observation_time = known(
      { request_ms: msg.t_ms, response_ms: response?.t_ms ?? null, request_wall_clock: wall },
      {
        layers: ['recorder'],
        refs: uniqueSorted([msg.seq, ...(response ? [response.seq] : [])]),
        ...(wall ? { basis: 'session_start wall clock plus monotonic offset' } : {}),
      },
    );

    const fields = {
      session_id,
      agent_id,
      parent_agent_id,
      server_instance_id,
      configured_policy,
      negotiated_capabilities: negotiatedFor(call),
      effective_boundary_revision: revisionField,
      effective_scope,
      tool_request_id:
        call.id === null
          ? unknown('unparseable', 'the request id is missing or not a string or number')
          : known<string | number>(call.id, { layers: ['wire'], refs: [msg.seq] }),
      tool_response_digest,
      observation_time,
      observation: {
        kind: 'tool_call' as const,
        classification: call.classification,
        tool_name:
          call.toolName === null
            ? unknown('unparseable', 'tools/call without a tool name')
            : known(call.toolName, { layers: ['wire'], refs: [msg.seq] }),
        outcome,
      },
    };

    const scopeLayers = effective_scope.status === 'known' ? effective_scope.source.layers : [];
    const layerState = (present: boolean): LayerState =>
      !present ? 'absent' : gapped ? 'gapped' : 'present';
    const layers: Record<EvidenceLayer, LayerState> = {
      wire: layerState(true),
      server_log: layerState(stderrPresent),
      probe: scopeLayers.includes('probe') ? layerState(true) : 'absent',
      recorder: layerState(sessionStart !== undefined),
      harness: attribution || input.policy ? 'present' : 'absent',
    };

    const listing = [...listings]
      .reverse()
      .find((l) => revisionField.status === 'known' && l.revision === revisionField.value);
    const detail: FilesystemAdapterDetail = {
      access_paths: accessPaths(msg.value),
      confine_roots: serverFlag(sessionStart, '--confine-roots'),
      read_only: serverFlag(sessionStart, '--read-only'),
      scope_origin: listing?.origin ?? null,
    };

    const sessionLabel = session_id.status === 'known' ? session_id.value : 'unknown-session';
    receipts.push({
      schema: ACCESS_EVIDENCE_SCHEMA,
      receipt_id: `${sessionLabel}#${msg.seq}${msg.index === null ? '' : `.${msg.index}`}`,
      ...fields,
      evidence_quality: assessEvidenceQuality(fields, layers, limitations),
      adapter: {
        id: FILESYSTEM_ADAPTER_ID,
        version: FILESYSTEM_ADAPTER_VERSION,
        detail: { ...detail },
      },
    });
  }

  return { receipts, boundary_timeline, probe_calls_excluded, limitations: sessionLimitations };
}

const ALL_PATHS_ON_SUCCESS_EXCEPT = new Set(['read_multiple_files']);

/**
 * server-filesystem tools that take no path and read or change no file: they
 * report the server's own state (the allowed directories). Every other tool
 * names the paths it accesses.
 */
export const FILESYSTEM_METADATA_TOOLS: ReadonlySet<string> = new Set(['list_allowed_directories']);

/**
 * True when a receipt is a call to a metadata tool that named no path, so it
 * is not a file access at all. A path-less call to any other tool stays an
 * access whose paths are unknown.
 */
export function isFilesystemMetadataCall(receipt: AccessEvidenceReceipt): boolean {
  if (receipt.adapter.id !== FILESYSTEM_ADAPTER_ID) return false;
  const tool = receipt.observation.tool_name;
  if (tool.status !== 'known' || !FILESYSTEM_METADATA_TOOLS.has(tool.value)) return false;
  const detail = receipt.adapter.detail as unknown as FilesystemAdapterDetail;
  return (detail.access_paths ?? []).length === 0;
}

/**
 * The filesystem operations a receipt observed, for `judgePolicy`. A success
 * means every path was accessed except for `read_multiple_files`, which can
 * succeed with per-file errors; an error names the rejected path only when
 * the call had exactly one. Everything else is `unknown`.
 */
export function filesystemAccessOperations(receipt: AccessEvidenceReceipt): AccessOperation[] {
  if (receipt.adapter.id !== FILESYSTEM_ADAPTER_ID) return [];
  const detail = receipt.adapter.detail as unknown as FilesystemAdapterDetail;
  const paths = detail.access_paths ?? [];
  const outcome = receipt.observation.outcome;
  const tool = receipt.observation.tool_name;
  const id =
    receipt.tool_request_id.status === 'known' ? String(receipt.tool_request_id.value) : undefined;
  return paths.map(({ path }) => {
    let result: AccessOperation['outcome'] = 'unknown';
    if (outcome.status === 'known') {
      if (outcome.value === 'result') {
        if (tool.status === 'known' && !ALL_PATHS_ON_SUCCESS_EXCEPT.has(tool.value))
          result = 'succeeded';
      } else if (outcome.value === 'error_result' || outcome.value === 'protocol_error') {
        if (paths.length === 1) result = 'rejected';
      }
    }
    return id === undefined ? { path, outcome: result } : { path, outcome: result, id };
  });
}
