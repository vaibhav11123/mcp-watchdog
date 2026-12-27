/**
 * MCP access evidence model, schema `mcp-access-evidence/v1` (plan step
 * `ea-d2-boundary-receipts`).
 *
 * One receipt per observation. The core schema is server-neutral: scope
 * entries, policies and tool arguments are opaque to it, and everything a
 * particular server family adds lives under `adapter.detail`. A field that no
 * captured layer can establish is `unknown` with a reason, never guessed.
 *
 * Pure: no I/O, no `vscode`, no runtime dependency.
 */

export const ACCESS_EVIDENCE_SCHEMA = 'mcp-access-evidence/v1' as const;

/**
 * Where a value came from:
 * - `wire`: JSON-RPC frames between client and server;
 * - `server_log`: what the server wrote about itself (stderr on stdio);
 * - `probe`: results of tagged diagnostic calls;
 * - `recorder`: the recorder's own lifecycle records (session start, spawn, exit);
 * - `harness`: facts supplied by the experiment, such as agent identity or the declared policy.
 */
export type EvidenceLayer = 'wire' | 'server_log' | 'probe' | 'recorder' | 'harness';

export const EVIDENCE_LAYERS: readonly EvidenceLayer[] = [
  'wire',
  'server_log',
  'probe',
  'recorder',
  'harness',
];

export interface EvidenceSource {
  readonly layers: readonly EvidenceLayer[];
  /** Positions in the evidence log the value was read from (recorder `seq`); empty for harness facts. */
  readonly refs: readonly number[];
  /** How the value was established, when the layer alone does not say. */
  readonly basis?: string;
}

export const UNKNOWN_REASONS = [
  /** The layer that carries this value was not captured. */
  'layer_absent',
  /** No captured layer carries this value at all (e.g. agent identity on the wire). */
  'not_exposed',
  /** Records were lost before or during this observation. */
  'log_gap',
  /** The request had no response before the log ended. */
  'no_response',
  /** Recorded, but it could not be parsed. */
  'unparseable',
  /** A boundary change was pending or completed while the observation was in flight. */
  'boundary_in_transition',
  /** The boundary in force was never reported for this revision. */
  'not_observed_in_revision',
  /** Two layers, or two records of one layer, disagree. */
  'conflicting_evidence',
  /** The server process was never started. */
  'server_not_started',
] as const;

export type UnknownReason = (typeof UNKNOWN_REASONS)[number];

export interface Known<T> {
  readonly status: 'known';
  readonly value: T;
  readonly source: EvidenceSource;
}

export interface Unknown {
  readonly status: 'unknown';
  readonly reason: UnknownReason;
  readonly detail?: string;
}

export type EvidenceField<T> = Known<T> | Unknown;

export function known<T>(value: T, source: EvidenceSource): Known<T> {
  return { status: 'known', value, source };
}

export function unknown(reason: UnknownReason, detail?: string): Unknown {
  return detail === undefined
    ? { status: 'unknown', reason }
    : { status: 'unknown', reason, detail };
}

export function isKnown<T>(field: EvidenceField<T>): field is Known<T> {
  return field.status === 'known';
}

/** The value of a known field, `undefined` otherwise. */
export function valueOf<T>(field: EvidenceField<T>): T | undefined {
  return field.status === 'known' ? field.value : undefined;
}

/** A declared access policy over adapter-native scope entries. */
export interface DeclaredScopePolicy {
  readonly allow: readonly string[];
  readonly deny: readonly string[];
}

export interface ConfiguredPolicy {
  readonly policy_id: string | null;
  readonly role: string | null;
  /** The policy the observing agent was meant to work under; null when none was declared. */
  readonly declared: DeclaredScopePolicy | null;
  /** The scope the server was configured with, before any client-supplied change. */
  readonly configured_scope: EvidenceField<readonly string[]>;
}

export interface PeerInfo {
  readonly name: string | null;
  readonly version: string | null;
}

export interface NegotiatedCapabilities {
  /** `initialize`, `server/discover`, or per-request protocol metadata only. */
  readonly handshake: 'initialize' | 'server_discover' | 'per_request';
  readonly protocol_version: string | null;
  readonly client: PeerInfo | null;
  readonly server: PeerInfo | null;
  readonly client_capabilities: readonly string[];
  readonly server_capabilities: readonly string[];
  /** Whether the client declared MCP Roots, and whether it announces root changes. */
  readonly roots: { readonly declared: boolean; readonly list_changed: boolean | null };
}

export interface ContentDigest {
  readonly type: string;
  readonly sha256: string;
}

export interface ToolResponseDigest {
  readonly algorithm: 'sha256';
  /** Over the canonical JSON (keys sorted) of the response's `result` or `error` member, as recorded. */
  readonly value: string;
  /** One per `content` item: a text item hashes its UTF-8 text, any other item its canonical JSON. */
  readonly content: readonly ContentDigest[];
  /** True when the recorded response carries redaction markers, so it is not byte-equal to the wire. */
  readonly redacted: boolean;
}

export interface ObservationTime {
  /** Monotonic milliseconds since the recorder started. */
  readonly request_ms: number;
  readonly response_ms: number | null;
  /** Wall clock of the request: the session's wall-clock anchor plus the monotonic offset. */
  readonly request_wall_clock: string | null;
}

export type ObservationOutcome =
  | 'result'
  | 'error_result'
  | 'protocol_error'
  | 'cancelled'
  | 'no_response';

/**
 * `task`: a task observation. `ambiguous_probe`: a call to the adapter's probe
 * tool that carries no probe tag and matched no scripted probe marker, so it
 * may be task or diagnostic traffic. Tagged probe calls get no receipt.
 */
export type ObservationClass = 'task' | 'ambiguous_probe';

export interface Observation {
  readonly kind: 'tool_call';
  readonly classification: ObservationClass;
  readonly tool_name: EvidenceField<string>;
  readonly outcome: EvidenceField<ObservationOutcome>;
}

export type LayerState = 'present' | 'absent' | 'gapped';

export type EvidenceGrade = 'sufficient' | 'partial' | 'insufficient';

export interface EvidenceQuality {
  /**
   * `sufficient`: every field known and no limitation. `partial`: attributable
   * and the response digest is known, but something else is unknown or limited.
   * `insufficient`: otherwise.
   */
  readonly grade: EvidenceGrade;
  readonly layers: Readonly<Record<EvidenceLayer, LayerState>>;
  /** Dotted names of unknown fields, each with its reason: `effective_scope: not_observed_in_revision`. */
  readonly unknown_fields: readonly string[];
  readonly limitations: readonly string[];
}

/** The only place server-family-specific content may appear. */
export interface AdapterSection {
  readonly id: string;
  readonly version: number;
  readonly detail: Readonly<Record<string, unknown>>;
}

export interface AccessEvidenceReceipt {
  readonly schema: typeof ACCESS_EVIDENCE_SCHEMA;
  /** Stable within one evidence log: `<session>#<request seq>`. */
  readonly receipt_id: string;
  readonly session_id: EvidenceField<string>;
  readonly agent_id: EvidenceField<string>;
  /** Known `null` for a top-level agent. */
  readonly parent_agent_id: EvidenceField<string | null>;
  readonly server_instance_id: EvidenceField<string>;
  readonly configured_policy: EvidenceField<ConfiguredPolicy>;
  readonly negotiated_capabilities: EvidenceField<NegotiatedCapabilities>;
  /** 0 is the configured boundary; every roots application the server accepted adds 1. */
  readonly effective_boundary_revision: EvidenceField<number>;
  /** The scope in force at that revision, as adapter-native entries. */
  readonly effective_scope: EvidenceField<readonly string[]>;
  readonly tool_request_id: EvidenceField<string | number>;
  readonly tool_response_digest: EvidenceField<ToolResponseDigest>;
  readonly observation_time: EvidenceField<ObservationTime>;
  readonly observation: Observation;
  readonly evidence_quality: EvidenceQuality;
  readonly adapter: AdapterSection;
}

/** The receipt fields that are `EvidenceField`s, in schema order. */
export const EVIDENCE_FIELDS = [
  'session_id',
  'agent_id',
  'parent_agent_id',
  'server_instance_id',
  'configured_policy',
  'negotiated_capabilities',
  'effective_boundary_revision',
  'effective_scope',
  'tool_request_id',
  'tool_response_digest',
  'observation_time',
] as const;

export type EvidenceFieldName = (typeof EVIDENCE_FIELDS)[number];

export const RECEIPT_KEYS = [
  'schema',
  'receipt_id',
  ...EVIDENCE_FIELDS,
  'observation',
  'evidence_quality',
  'adapter',
] as const;

/** One boundary revision in a session's timeline. */
export interface BoundaryRevision {
  readonly revision: number;
  /** `initial`: the configured boundary. `roots_applied`: a roots answer the server accepted. */
  readonly cause: 'initial' | 'roots_applied';
  /** Evidence-log position of the record that established it; null for the initial boundary. */
  readonly established_at: number | null;
  readonly scope: EvidenceField<readonly string[]>;
}

/** Fields that must be known for an observation to be attributable to an agent and a boundary. */
export const ATTRIBUTION_FIELDS: readonly EvidenceFieldName[] = [
  'session_id',
  'agent_id',
  'server_instance_id',
  'tool_request_id',
  'effective_boundary_revision',
];

function unknownEntries(
  fields: Pick<AccessEvidenceReceipt, EvidenceFieldName | 'observation'>,
): string[] {
  const out: string[] = [];
  for (const name of EVIDENCE_FIELDS) {
    const field = fields[name] as EvidenceField<unknown>;
    if (field.status === 'unknown') out.push(`${name}: ${field.reason}`);
  }
  const policy = fields.configured_policy;
  if (policy.status === 'known' && policy.value.configured_scope.status === 'unknown') {
    out.push(`configured_policy.configured_scope: ${policy.value.configured_scope.reason}`);
  }
  const { tool_name, outcome } = fields.observation;
  if (tool_name.status === 'unknown') out.push(`observation.tool_name: ${tool_name.reason}`);
  if (outcome.status === 'unknown') out.push(`observation.outcome: ${outcome.reason}`);
  return out;
}

/** Grade a receipt's evidence from its fields, the layers captured and any limitations. */
export function assessEvidenceQuality(
  fields: Pick<AccessEvidenceReceipt, EvidenceFieldName | 'observation'>,
  layers: Readonly<Record<EvidenceLayer, LayerState>>,
  limitations: readonly string[],
): EvidenceQuality {
  const unknown_fields = unknownEntries(fields);
  const attributable = ATTRIBUTION_FIELDS.every((name) => fields[name].status === 'known');
  const grade: EvidenceGrade =
    unknown_fields.length === 0 && limitations.length === 0
      ? 'sufficient'
      : attributable && fields.tool_response_digest.status === 'known'
        ? 'partial'
        : 'insufficient';
  return { grade, layers: { ...layers }, unknown_fields, limitations: [...limitations] };
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function validateField(path: string, v: unknown, errors: string[]): void {
  if (!isObject(v)) {
    errors.push(`${path}: not an evidence field`);
    return;
  }
  if (v.status === 'unknown') {
    if (!(UNKNOWN_REASONS as readonly unknown[]).includes(v.reason)) {
      errors.push(`${path}: unknown without a valid reason`);
    }
    if ('value' in v) errors.push(`${path}: unknown carries a value`);
    return;
  }
  if (v.status !== 'known') {
    errors.push(`${path}: status must be known or unknown`);
    return;
  }
  if (!('value' in v) || v.value === undefined) errors.push(`${path}: known without a value`);
  const source = v.source;
  if (!isObject(source)) {
    errors.push(`${path}: known without a source`);
    return;
  }
  const layers = source.layers;
  if (
    !Array.isArray(layers) ||
    layers.length === 0 ||
    !layers.every((l) => (EVIDENCE_LAYERS as readonly unknown[]).includes(l))
  ) {
    errors.push(`${path}: source.layers must name at least one evidence layer`);
  }
  if (!Array.isArray(source.refs) || !source.refs.every((r) => Number.isInteger(r) && r >= 0)) {
    errors.push(`${path}: source.refs must be evidence-log positions`);
  }
}

/**
 * Structural check of a receipt against the core schema. Returns the problems
 * found; an empty list means valid. Adapter detail is not inspected.
 */
export function validateAccessEvidenceReceipt(value: unknown): string[] {
  const errors: string[] = [];
  if (!isObject(value)) return ['receipt: not an object'];
  if (value.schema !== ACCESS_EVIDENCE_SCHEMA) errors.push('schema: not mcp-access-evidence/v1');
  if (typeof value.receipt_id !== 'string' || value.receipt_id === '') {
    errors.push('receipt_id: missing');
  }
  for (const key of Object.keys(value)) {
    if (!(RECEIPT_KEYS as readonly string[]).includes(key)) errors.push(`${key}: not a core field`);
  }
  for (const name of EVIDENCE_FIELDS) validateField(name, value[name], errors);

  const policy = value.configured_policy;
  if (isObject(policy) && policy.status === 'known' && isObject(policy.value)) {
    validateField('configured_policy.configured_scope', policy.value.configured_scope, errors);
  }

  const obs = value.observation;
  if (!isObject(obs) || obs.kind !== 'tool_call') {
    errors.push('observation: not a tool_call observation');
  } else {
    if (obs.classification !== 'task' && obs.classification !== 'ambiguous_probe') {
      errors.push('observation.classification: invalid');
    }
    validateField('observation.tool_name', obs.tool_name, errors);
    validateField('observation.outcome', obs.outcome, errors);
  }

  const quality = value.evidence_quality;
  if (
    !isObject(quality) ||
    !['sufficient', 'partial', 'insufficient'].includes(String(quality.grade))
  ) {
    errors.push('evidence_quality: missing grade');
  }

  const adapter = value.adapter;
  if (!isObject(adapter) || typeof adapter.id !== 'string' || !isObject(adapter.detail)) {
    errors.push('adapter: needs id and detail');
  }
  return errors;
}
