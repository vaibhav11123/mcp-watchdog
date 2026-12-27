/**
 * `watchdog-report/v1`: one portable evidence folder per run.
 *
 *   index.html        self-contained viewer (no network; CSP in a meta tag)
 *   summary.json      verdict per connection, finding counts, coverage
 *   findings.json     findings and the observations they cite
 *   trace.json        lanes and events with JSON-RPC correlation
 *   environment.json  platform, generator, connections (env var names only)
 *   reproduction.md   commands to rerun, and what a rerun can and cannot show
 *   manifest.json     schema, profile, scan result, and per file bytes + sha256
 */

export const REPORT_SCHEMA = 'watchdog-report/v1' as const;
export const SUMMARY_SCHEMA = 'watchdog-report-summary/v1' as const;
export const FINDINGS_SCHEMA = 'watchdog-findings/v1' as const;
export const TRACE_SCHEMA = 'watchdog-trace/v1' as const;
export const ENVIRONMENT_SCHEMA = 'watchdog-environment/v1' as const;

export const REPORT_FILES = [
  'index.html',
  'summary.json',
  'findings.json',
  'trace.json',
  'environment.json',
  'reproduction.md',
] as const;
export type ReportFile = (typeof REPORT_FILES)[number];

export type ReportKind = 'investigate' | 'doctor' | 'inspect' | 'lab';

/**
 * - `local`: for yourself on this machine; full frames, absolute paths kept.
 * - `share`: for a colleague or a private issue; home, workspace and temp
 *   paths become labels, and frame bodies other than metadata calls become
 *   digests.
 * - `public`: `share`, plus hostnames, PIDs, UUIDs and machine ids as
 *   ordinals, and wall-clock times rounded to the minute.
 * Credentials are scrubbed and scanned for in every profile.
 */
export type ReportProfile = 'local' | 'share' | 'public';
export const REPORT_PROFILES: readonly ReportProfile[] = ['local', 'share', 'public'];

/** `failing` makes the run fail (CLI exit 1); `attention` needs a look; `ok` holds. */
export type FindingSeverity = 'failing' | 'attention' | 'ok';
export type FindingStatus = 'current' | 'superseded' | 'indeterminate' | 'contradicted';
/** `probe`: Watchdog's own connection. `session`: a recorded host session. */
export type EvidenceScope = 'probe' | 'session';
export type ConnectionVerdict = 'failing' | 'attention' | 'ok' | 'inconclusive';

export interface ReportObservation {
  readonly id: string;
  readonly connection: string;
  /** Wire-tap record sequence number, when the observation came from a recording. */
  readonly record: number | null;
  readonly t_ms: number | null;
  readonly statement: string;
  readonly fields: Readonly<Record<string, string | number | boolean | null>>;
}

export interface ReportFinding {
  readonly id: string;
  readonly kind: string;
  readonly connection: string;
  readonly statement: string;
  readonly severity: FindingSeverity;
  readonly status: FindingStatus;
  readonly scope: EvidenceScope;
  /** Observation ids this finding rests on. */
  readonly evidence: readonly string[];
  readonly depends_on: readonly string[];
  readonly limitations: readonly string[];
}

export interface ReportConnection {
  readonly id: string;
  readonly label: string;
  readonly transport: 'stdio' | 'http' | 'sse' | 'unknown';
  readonly evidence_scope: EvidenceScope;
  readonly records: number;
  readonly limitations: readonly string[];
  /**
   * The recorded session ran host → recorder → Catalog Guard → server, so its frames show the
   * traffic with Catalog Guard in place rather than the server's raw traffic. Absent otherwise.
   */
  readonly through_catalog_guard?: true;
}

export type TraceDirection = 'c2s' | 's2c' | 'stderr' | 'lifecycle';

export interface TraceEvent {
  readonly n: number;
  readonly connection: string;
  readonly record: number;
  readonly t_ms: number;
  readonly dir: TraceDirection;
  /** `request`, `response`, `notification`, `error`, `stderr`, or a lifecycle record kind. */
  readonly type: string;
  readonly method: string | null;
  /** The tool name of a `tools/call` request or its result. */
  readonly tool: string | null;
  readonly request_id: string | number | null;
  readonly latency_ms: number | null;
  readonly label: string;
  /** The frame or stderr text; absent when the profile keeps only its digest. */
  readonly body?: string;
  readonly body_digest?: { readonly sha256: string; readonly bytes: number };
}

export interface TraceLane {
  readonly id: string;
  readonly label: string;
}

export interface ReportTrace {
  readonly lanes: readonly TraceLane[];
  readonly events: readonly TraceEvent[];
}

export interface EnvironmentConnection {
  readonly id: string;
  readonly command: string | null;
  readonly args: readonly string[];
  readonly cwd: string | null;
  /** Names only. Values are never recorded. */
  readonly env_names: readonly string[];
  readonly negotiated_protocol_version: string | null;
  readonly started_at: string | null;
}

export interface ReportEnvironment {
  readonly platform: string;
  readonly arch: string;
  readonly node: string;
  readonly connections: readonly EnvironmentConnection[];
}

export interface ReportSource {
  readonly label: string;
  readonly sha256: string;
  readonly bytes: number;
}

export interface ReportGenerator {
  readonly name: string;
  readonly version: string;
  readonly commit: string | null;
}

/** Everything a report is built from. `build` adds nothing that is not here. */
export interface ReportInput {
  readonly kind: ReportKind;
  readonly title: string;
  /** ISO time the run was made; passed in so the same input gives the same bytes. */
  readonly created_at: string;
  readonly generator: ReportGenerator;
  readonly connections: readonly ReportConnection[];
  readonly findings: readonly ReportFinding[];
  readonly observations: readonly ReportObservation[];
  readonly trace: ReportTrace;
  readonly environment: ReportEnvironment;
  readonly reproduction: {
    readonly commands: readonly string[];
    readonly notes: readonly string[];
  };
  readonly sources: readonly ReportSource[];
}

export interface ConnectionSummary {
  readonly id: string;
  readonly label: string;
  readonly verdict: ConnectionVerdict;
  readonly evidence_scope: EvidenceScope;
  readonly transport: ReportConnection['transport'];
  readonly findings: Readonly<Record<FindingSeverity, number>>;
  readonly through_catalog_guard?: true;
}

export interface ReportSummary {
  readonly schema: typeof SUMMARY_SCHEMA;
  readonly kind: ReportKind;
  readonly title: string;
  readonly created_at: string;
  readonly verdict: ConnectionVerdict;
  readonly connections: readonly ConnectionSummary[];
  readonly findings: {
    readonly by_severity: Readonly<Record<FindingSeverity, number>>;
    readonly by_status: Readonly<Record<FindingStatus, number>>;
  };
  readonly coverage: {
    readonly connections: number;
    readonly transports: readonly string[];
    readonly observations: number;
    readonly trace_events: number;
  };
}

export interface ManifestFile {
  readonly path: ReportFile;
  readonly bytes: number;
  /** SRI form: `sha256-<base64>`. */
  readonly sha256: string;
}

export interface ReportManifest {
  readonly schema: typeof REPORT_SCHEMA;
  readonly generator: ReportGenerator;
  readonly created_at: string;
  readonly profile: ReportProfile;
  readonly scan: { readonly scanner: string; readonly result: 'clean' };
  readonly files: readonly ManifestFile[];
  readonly sources: readonly ReportSource[];
}
