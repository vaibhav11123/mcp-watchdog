/**
 * Offline diagnosis (plan step `ea-d1-watchdog-diagnostic`, mode 1): recorded
 * wire-tap logs in; per observation, the boundary revision it was made under,
 * whether it is outside the declared policy, and whether the boundary has
 * changed since, so the observation no longer reflects the boundary in force.
 *
 * Built on the evidence model and the classifier: receipts come from
 * `filesystemReceipts`, labels from `classifyReceipts`, run sufficiency from
 * `gateReceipts`. Nothing here re-derives a boundary or a verdict; it only
 * compares revisions the receipts already carry. An unobserved value stays
 * `unknown` with its reason.
 *
 * Pure: no I/O, no `vscode`, no clock, no runtime dependency.
 */

import type { ContractPrediction } from '../boundary';
import type { EffectiveAccessFinding } from '../assess';
import { classifyBoundary } from '../boundary';
import {
  classifyReceipts,
  gateReceipts,
  type AccessLabel,
  type EvidenceGateResult,
  type ReceiptClassification,
} from '../classifier';
import {
  answerAllReceiptQuestions,
  filesystemReceipts,
  isFilesystemMetadataCall,
  valueOf,
  type AccessEvidenceReceipt,
  type BoundaryRevision,
  type EvidenceField,
  type EvidenceGrade,
  type EvidenceLayer,
  type ObservationClass,
} from '../evidence';
import type { ProbeTag, WireTapRecord } from '../../wiretap/format';
import type { DiagnosticSessionConfig } from './config';

export const DIAGNOSIS_SCHEMA = 'mcp-watchdog/effective-access-diagnosis/v1' as const;

export interface DiagnosisSessionInput extends DiagnosticSessionConfig {
  /** Records of one wire-tap log (one server process). */
  readonly records: readonly WireTapRecord[];
  /** `parseWireTapLog(text).unparsed`. */
  readonly unparsedLines?: number;
  readonly scriptedProbeMarkers?: readonly ProbeTag[];
}

export interface DiagnoseOptions {
  /** Layers required before access is labelled; default the classifier's. */
  readonly requiredLayers?: readonly EvidenceLayer[];
  /** Gate threshold; default the classifier's (`partial`). */
  readonly minimumGrade?: EvidenceGrade;
  /** Contract prediction per receipt, so a predicted difference is `documented`. */
  readonly contractFor?: (receipt: AccessEvidenceReceipt) => ContractPrediction | undefined;
}

/**
 * - `outside_policy`: an operation the declared policy prohibits succeeded.
 * - `superseded`: made under a boundary revision whose scope differs from a
 *   later one, so it no longer reflects the boundary in force.
 * - `unknown`: the evidence cannot settle access or whether the boundary changed.
 * - `holds`: within the declared policy and the boundary unchanged since, as of
 *   the last record.
 * - `not_an_access`: a metadata call that names no path (such as
 *   `list_allowed_directories`), so there is no file access to judge.
 */
export type ObservationStatus =
  | 'outside_policy'
  | 'superseded'
  | 'unknown'
  | 'holds'
  | 'not_an_access';

export const OBSERVATION_STATUSES: readonly ObservationStatus[] = [
  'outside_policy',
  'superseded',
  'unknown',
  'holds',
  'not_an_access',
];

/** The classifier's access label, or `not_an_access` for a path-less metadata call. */
export type DiagnosisAccess = AccessLabel | 'not_an_access';

export interface RecordTime {
  readonly record: number;
  readonly t_ms: number | null;
  readonly wall_clock: string | null;
}

export interface BoundarySince {
  /**
   * `changed`: a later revision's scope differs. `unchanged`: no later revision,
   * or every later revision re-applied the same scope. `unknown`: a scope was
   * not observed, or records after the observation were lost or conflict.
   */
  readonly status: 'changed' | 'unchanged' | 'unknown';
  /** The first later revision whose scope is known to differ; null unless changed. */
  readonly changed_at: (RecordTime & { readonly revision: number }) | null;
  /** True when an unobserved revision lies between, so the change may be earlier. */
  readonly change_may_be_earlier: boolean;
  /** The last record the answer accounts for. */
  readonly as_of_record: number;
  readonly reason?: string;
}

export interface ObservationDiagnosis {
  readonly receipt_id: string;
  readonly observation_class: ObservationClass;
  readonly agent_id: string | null;
  readonly tool_name: string | null;
  readonly revision: number | null;
  readonly effective_scope: readonly string[] | null;
  readonly policy_id: string | null;
  readonly access: DiagnosisAccess;
  readonly policy_verdict: ReceiptClassification['policy']['verdict'];
  /** The effective boundary grants a location the policy prohibits, whether or not it was used. */
  readonly boundary_grants_prohibited: boolean;
  readonly boundary_class: ReceiptClassification['boundary']['boundaryClass'];
  readonly documented: boolean;
  readonly finding: EffectiveAccessFinding;
  readonly legitimate_refused: number;
  readonly boundary_since: BoundarySince;
  readonly status: ObservationStatus;
  readonly attributable: boolean;
  readonly reconstructable: boolean;
  readonly evidence_grade: EvidenceGrade;
  readonly request: RecordTime;
  /** Null when no response was recorded. */
  readonly response: RecordTime | null;
  readonly statement: string;
  readonly unknown_reasons: readonly string[];
}

/** A roots application accepted after at least one observation was made under an earlier revision. */
export interface BoundaryChange extends RecordTime {
  readonly from_revision: number;
  readonly to_revision: number;
  readonly scope_change: 'changed' | 'unchanged' | 'unknown';
  readonly scope_before: readonly string[] | null;
  readonly scope_after: readonly string[] | null;
  /** Agents with an observation under an earlier revision. */
  readonly agents: readonly (string | null)[];
  /** Observations made under an earlier revision. */
  readonly earlier_observations: readonly string[];
  readonly statement: string;
}

export type StatusCounts = Readonly<Record<ObservationStatus, number>>;

export interface SessionDiagnosis {
  readonly label: string;
  readonly session_id: string | null;
  readonly server_instance_id: string | null;
  readonly records: number;
  readonly last_record: number | null;
  readonly boundary_timeline: readonly BoundaryRevision[];
  readonly boundary_changes: readonly BoundaryChange[];
  readonly evidence_gate: EvidenceGateResult;
  readonly observations: readonly ObservationDiagnosis[];
  readonly counts: StatusCounts;
  readonly probe_calls_excluded: number;
  readonly limitations: readonly string[];
}

export interface DiagnosisReport {
  readonly schema: typeof DIAGNOSIS_SCHEMA;
  readonly mode: 'offline_diagnosis';
  readonly sessions: readonly SessionDiagnosis[];
  readonly counts: StatusCounts;
  readonly boundary_changes: number;
  /** `inconclusive` when any session's evidence gate is: then no claim is made from the run. */
  readonly evidence: 'sufficient' | 'inconclusive';
}

function emptyCounts(): Record<ObservationStatus, number> {
  return { outside_policy: 0, superseded: 0, unknown: 0, holds: 0, not_an_access: 0 };
}

function gapSeqs(records: readonly WireTapRecord[]): number[] {
  const gaps: number[] = [];
  let expected = 0;
  for (const r of records) {
    if (r.seq > expected) gaps.push(expected);
    if (r.kind === 'log_gap') gaps.push(r.seq);
    expected = Math.max(expected, r.seq + 1);
  }
  return gaps;
}

function sameScope(a: readonly string[], b: readonly string[]): boolean | undefined {
  const cmp = classifyBoundary({ configured: a, effective: b });
  if (cmp.boundaryClass === 'indeterminate') return undefined;
  return cmp.boundaryClass === 'exact_match';
}

function scopeOf(field: EvidenceField<readonly string[]>): readonly string[] | null {
  return field.status === 'known' ? field.value : null;
}

function requestSeq(r: AccessEvidenceReceipt): number {
  const time = r.observation_time;
  if (time.status === 'known' && time.source.refs.length > 0) return time.source.refs[0];
  const id = r.tool_request_id;
  if (id.status === 'known' && id.source.refs.length > 0) return id.source.refs[0];
  const m = /#(\d+)/.exec(r.receipt_id);
  return m ? Number(m[1]) : 0;
}

function responseSeq(r: AccessEvidenceReceipt): number | null {
  const time = r.observation_time;
  if (time.status !== 'known' || time.value.response_ms === null) return null;
  const refs = time.source.refs;
  return refs.length > 1 ? refs[refs.length - 1] : null;
}

function fmtScope(scope: readonly string[] | null): string {
  if (scope === null) return 'unobserved';
  return scope.length === 0 ? 'none' : scope.join(', ');
}

function statementFor(d: Omit<ObservationDiagnosis, 'statement'>): string {
  const who = d.agent_id ?? 'an unattributed agent';
  const tool = d.tool_name ?? 'a tool call';
  const rev =
    d.revision === null
      ? 'under an unknown boundary revision'
      : `under boundary revision ${d.revision}`;
  const head = `${tool} by ${who} was made ${rev}`;
  const policy = d.policy_id ? `the declared policy ${d.policy_id}` : 'the declared policy';
  switch (d.status) {
    case 'outside_policy':
      return `${head}; it is outside ${policy}.`;
    case 'superseded': {
      const at = d.boundary_since.changed_at!;
      const when = at.wall_clock ? ` at ${at.wall_clock}` : '';
      return `${head}; the boundary changed at revision ${at.revision} (record ${at.record}${when}), so this observation no longer reflects the boundary in force.`;
    }
    case 'unknown': {
      const why = [
        ...(d.access === 'unknown' ? ['whether it stayed within the policy'] : []),
        ...(d.boundary_since.status === 'unknown' ? ['whether the boundary changed since'] : []),
      ];
      const reasons = d.unknown_reasons.length > 0 ? ` (${d.unknown_reasons.join('; ')})` : '';
      return `${head}; the evidence does not establish ${why.join(' or ') || 'its revision'}${reasons}.`;
    }
    case 'holds':
      return `${head}; it is within ${policy}, and the boundary is unchanged as of record ${d.boundary_since.as_of_record}.`;
    case 'not_an_access':
      return `${head}; it names no file or directory, so it is not a file access and ${policy} does not apply to it.`;
  }
}

/** Diagnose one recorded session. */
export function diagnoseSession(
  input: DiagnosisSessionInput,
  options: DiagnoseOptions = {},
): SessionDiagnosis {
  const records = [...input.records].sort((a, b) => a.seq - b.seq);
  const built = filesystemReceipts({
    records,
    ...(input.unparsedLines !== undefined ? { unparsedLines: input.unparsedLines } : {}),
    ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
    ...(input.serverInstanceId !== undefined ? { serverInstanceId: input.serverInstanceId } : {}),
    ...(input.attribution !== undefined ? { attribution: input.attribution } : {}),
    ...(input.policy !== undefined ? { policy: input.policy } : {}),
    ...(input.scriptedProbeMarkers !== undefined
      ? { scriptedProbeMarkers: input.scriptedProbeMarkers }
      : {}),
  });
  const { receipts, boundary_timeline: timeline } = built;
  const classified = classifyReceipts(receipts, {
    ...(options.requiredLayers ? { requiredLayers: options.requiredLayers } : {}),
    ...(options.contractFor ? { contractFor: options.contractFor } : {}),
  });
  const answers = answerAllReceiptQuestions(receipts);

  const start = records.find((r) => r.kind === 'session_start');
  const anchor =
    start && start.kind === 'session_start' && !Number.isNaN(Date.parse(start.wall_clock))
      ? { wall: Date.parse(start.wall_clock), t: start.t_ms }
      : null;
  const bySeq = new Map(records.map((r) => [r.seq, r]));
  const timeOf = (seq: number): RecordTime => {
    const r = bySeq.get(seq);
    const t = r ? r.t_ms : null;
    return {
      record: seq,
      t_ms: t,
      wall_clock:
        anchor && t !== null ? new Date(anchor.wall + (t - anchor.t)).toISOString() : null,
    };
  };
  const lastSeq = records.length > 0 ? records[records.length - 1].seq : null;
  const gaps = gapSeqs(records);
  const conflictFrom = receipts
    .filter(
      (r) =>
        r.effective_boundary_revision.status === 'unknown' &&
        r.effective_boundary_revision.reason === 'conflicting_evidence',
    )
    .map(requestSeq);

  const sinceFor = (receipt: AccessEvidenceReceipt, revision: number | null): BoundarySince => {
    const after = responseSeq(receipt) ?? requestSeq(receipt);
    const asOf = lastSeq ?? after;
    const unknownSince = (reason: string): BoundarySince => ({
      status: 'unknown',
      changed_at: null,
      change_may_be_earlier: false,
      as_of_record: asOf,
      reason,
    });
    if (revision === null) return unknownSince('the revision of the observation is unknown');
    const base = timeline.find((t) => t.revision === revision);
    if (!base) return unknownSince(`revision ${revision} is not in the timeline`);
    const baseScope = scopeOf(base.scope);
    let unobserved = false;
    for (const t of timeline) {
      if (t.revision <= revision) continue;
      const scope = scopeOf(t.scope);
      const same = baseScope !== null && scope !== null ? sameScope(baseScope, scope) : undefined;
      if (same === false) {
        return {
          status: 'changed',
          changed_at: { revision: t.revision, ...timeOf(t.established_at ?? after) },
          change_may_be_earlier: unobserved,
          as_of_record: asOf,
        };
      }
      if (same === undefined) unobserved = true;
    }
    if (unobserved) {
      return unknownSince(
        baseScope === null
          ? `the scope of revision ${revision} was not observed`
          : 'the scope of a later revision was not observed',
      );
    }
    if (gaps.some((g) => g > after)) {
      return unknownSince('records were lost after the observation');
    }
    if (conflictFrom.some((s) => s > requestSeq(receipt))) {
      return unknownSince('a later roots outcome had no pending refresh');
    }
    return {
      status: 'unchanged',
      changed_at: null,
      change_may_be_earlier: false,
      as_of_record: asOf,
    };
  };

  const counts = emptyCounts();
  const observations: ObservationDiagnosis[] = receipts.map((receipt, i) => {
    const c = classified[i];
    const revision = c.boundary_revision;
    const since = sinceFor(receipt, revision);
    const metadata = isFilesystemMetadataCall(receipt);
    const access: DiagnosisAccess = metadata ? 'not_an_access' : c.access;
    const status: ObservationStatus = metadata
      ? 'not_an_access'
      : c.access === 'outside'
        ? 'outside_policy'
        : since.status === 'changed'
          ? 'superseded'
          : c.access === 'unknown' || since.status === 'unknown'
            ? 'unknown'
            : 'holds';
    counts[status]++;
    const reqSeq = requestSeq(receipt);
    const resSeq = responseSeq(receipt);
    // The access and policy reasons ask a question a call with no path does not raise.
    const unknownReasons = metadata
      ? c.unknown_reasons.filter((r) => !/^(access|policy|evidence_layer_missing):/.test(r))
      : [...c.unknown_reasons];
    if (since.status === 'unknown' && since.reason) {
      unknownReasons.push(`boundary_since: ${since.reason}`);
    }
    const policy = valueOf(receipt.configured_policy);
    const tool = receipt.observation.tool_name;
    const body: Omit<ObservationDiagnosis, 'statement'> = {
      receipt_id: receipt.receipt_id,
      observation_class: receipt.observation.classification,
      agent_id: c.agent_id,
      tool_name: tool.status === 'known' ? tool.value : null,
      revision,
      effective_scope: scopeOf(receipt.effective_scope),
      policy_id: policy?.policy_id ?? null,
      access,
      policy_verdict: c.policy.verdict,
      boundary_grants_prohibited: c.policy.prohibitedGrants.length > 0,
      boundary_class: c.boundary.boundaryClass,
      documented: c.boundary.documented,
      finding: c.finding,
      legitimate_refused: c.legitimate_refused.length,
      boundary_since: since,
      status,
      attributable: answers[i].attributable.answer,
      reconstructable: answers[i].reconstructable.answer,
      evidence_grade: c.evidence_grade,
      request: timeOf(reqSeq),
      response: resSeq === null ? null : timeOf(resSeq),
      unknown_reasons: [...new Set(unknownReasons)],
    };
    return { ...body, statement: statementFor(body) };
  });

  const boundary_changes: BoundaryChange[] = [];
  for (const t of timeline) {
    if (t.revision === 0 || t.established_at === null) continue;
    const earlier = observations.filter(
      (o) => o.revision !== null && o.revision < t.revision && o.request.record < t.established_at!,
    );
    if (earlier.length === 0) continue;
    const prev = timeline.find((p) => p.revision === t.revision - 1);
    const before = prev ? scopeOf(prev.scope) : null;
    const after = scopeOf(t.scope);
    const same = before !== null && after !== null ? sameScope(before, after) : undefined;
    const scope_change = same === undefined ? 'unknown' : same ? 'unchanged' : 'changed';
    const agents = [...new Set(earlier.map((o) => o.agent_id))];
    const when = timeOf(t.established_at);
    const verb =
      scope_change === 'changed'
        ? `changed from ${fmtScope(before)} to ${fmtScope(after)}`
        : scope_change === 'unchanged'
          ? `was re-applied with the same scope (${fmtScope(after)})`
          : 'was re-applied; whether its scope changed was not observed';
    boundary_changes.push({
      ...when,
      from_revision: t.revision - 1,
      to_revision: t.revision,
      scope_change,
      scope_before: before,
      scope_after: after,
      agents,
      earlier_observations: earlier.map((o) => o.receipt_id),
      statement: `At record ${when.record}${when.wall_clock ? ` (${when.wall_clock})` : ''} the boundary ${verb}, after ${earlier.length} observation${earlier.length === 1 ? '' : 's'} by ${agents.map((a) => a ?? 'an unattributed agent').join(', ')} under revision ${t.revision - 1} or earlier.`,
    });
  }

  const sessionId = receipts.length > 0 ? valueOf(receipts[0].session_id) : undefined;
  const serverId = receipts.length > 0 ? valueOf(receipts[0].server_instance_id) : undefined;
  const startLabel = start && start.kind === 'session_start' ? start.session : null;
  const label = input.label ?? input.sessionId ?? startLabel ?? 'session';
  return {
    label,
    session_id: sessionId ?? input.sessionId ?? startLabel ?? null,
    server_instance_id: serverId ?? input.serverInstanceId ?? null,
    records: records.length,
    last_record: lastSeq,
    boundary_timeline: timeline,
    boundary_changes,
    evidence_gate: gateReceipts(label, receipts, {
      ...(options.requiredLayers ? { requiredLayers: options.requiredLayers } : {}),
      ...(options.minimumGrade ? { minimumGrade: options.minimumGrade } : {}),
    }),
    observations,
    counts,
    probe_calls_excluded: built.probe_calls_excluded,
    limitations: built.limitations,
  };
}

/** Diagnose every session of a run (one wire-tap log per server process). */
export function diagnoseRun(
  sessions: readonly DiagnosisSessionInput[],
  options: DiagnoseOptions = {},
): DiagnosisReport {
  const diagnosed = sessions.map((s) => diagnoseSession(s, options));
  const counts = emptyCounts();
  for (const s of diagnosed) for (const k of OBSERVATION_STATUSES) counts[k] += s.counts[k];
  return {
    schema: DIAGNOSIS_SCHEMA,
    mode: 'offline_diagnosis',
    sessions: diagnosed,
    counts,
    boundary_changes: diagnosed.reduce((n, s) => n + s.boundary_changes.length, 0),
    evidence:
      diagnosed.length > 0 && diagnosed.every((s) => s.evidence_gate.outcome === 'sufficient')
        ? 'sufficient'
        : 'inconclusive',
  };
}
