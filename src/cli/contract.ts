/**
 * The CLI's machine contract (`mcp-watchdog/cli/v1`, docs/cli/contract.md).
 *
 * Every JSON document a command prints carries the envelope below next to the
 * command's own keys. Envelope keys are additive: a command's existing keys
 * keep their names and meaning. The text renderer reads the same envelope, so
 * human and machine output cannot drift apart.
 */

export const CLI_SCHEMA = 'mcp-watchdog/cli/v1' as const;

/** Documented exit codes (docs/engineering/adrs/0004-cli-contract.md). */
export const EXIT = {
  /** Ran; no failing finding. */
  ok: 0,
  /** Ran; at least one failing finding, or a fix that did not verify. */
  failing: 1,
  /** Usage, input or internal error: Watchdog could not do what was asked. */
  usage: 2,
  /** guard only: the upstream server needs capabilities `--strict-tools-only` refuses. */
  guardRefused: 3,
  /** Stopped before an action that needs approval; nothing was started or changed. */
  approvalRequired: 4,
} as const;

export type Outcome =
  | 'ok'
  | 'inconclusive'
  | 'failing'
  | 'approval_required'
  | 'usage_error'
  | 'error';

export const OUTCOME_EXIT: Readonly<Record<Outcome, number>> = {
  ok: EXIT.ok,
  inconclusive: EXIT.ok,
  failing: EXIT.failing,
  approval_required: EXIT.approvalRequired,
  usage_error: EXIT.usage,
  error: EXIT.usage,
};

export type Severity = 'fail' | 'warn' | 'pass' | 'unknown' | 'info';
export type Basis = 'observed' | 'inferred' | 'unknown';
export type Confidence = 'high' | 'medium' | 'low';
export type FindingSource =
  | 'watchdog_probe'
  | 'recorded_session'
  | 'config_files'
  | 'report_manifest'
  | 'backup_file'
  | 'lab_catalog'
  | 'not_observed';

export interface CliFinding {
  /** Stable within one run, e.g. `probe:github`. */
  readonly id: string;
  /** What the finding is about: a server, a session, a file. */
  readonly subject: string;
  readonly severity: Severity;
  readonly statement: string;
  /** observed: Watchdog saw it. inferred: Watchdog concluded it from what it saw. unknown: not observed. */
  readonly basis: Basis;
  /** The literal observation behind the statement (redacted, shortened). */
  readonly observed?: string;
  /** JSON Pointers (RFC 6901) into this same document. */
  readonly evidence: readonly string[];
  readonly source: FindingSource;
  /** ISO time of the observation, when Watchdog has a wall clock for it. */
  readonly observedAt?: string;
  /** Set for observed and inferred findings. */
  readonly confidence?: Confidence;
  /** Set for unknown findings: why Watchdog cannot say. */
  readonly indeterminate?: string;
}

export interface ApprovalItem {
  readonly name: string;
  /** One line for people. Only the command or URL part is ever clipped; env and header names are always whole. */
  readonly detail: string;
  /** Command and arguments that approval starts, secret values redacted. */
  readonly command?: string;
  /** URL that approval connects to, without its query. */
  readonly url?: string;
  /** Env var names the server gets. Never values. */
  readonly envNames?: readonly string[];
  /** Header names sent to the server. Never values. */
  readonly headerNames?: readonly string[];
}

export interface CliApproval {
  readonly required: boolean;
  readonly action?: 'start_servers' | 'apply_fix';
  readonly reason?: string;
  readonly items?: readonly ApprovalItem[];
  /** The exact command that grants it. */
  readonly command?: string;
}

export interface NextAction {
  readonly description: string;
  readonly command?: string;
  /** True when running `command` needs the user's approval first. */
  readonly requiresApproval: boolean;
}

export interface Verification {
  readonly outcome: 'resolved' | 'partial' | 'unresolved';
  readonly method: string;
  readonly at: string;
}

export interface CliEnvelope {
  readonly schema: typeof CLI_SCHEMA;
  readonly command: string;
  /** True exactly when exitCode is 0. */
  readonly ok: boolean;
  readonly outcome: Outcome;
  readonly exitCode: number;
  readonly summary: string;
  /** What Watchdog looked at, and how. */
  readonly checked: string;
  readonly findings: readonly CliFinding[];
  readonly findingsOmitted?: number;
  readonly approval: CliApproval;
  readonly nextAction: NextAction | null;
  readonly verification: Verification | null;
  readonly generator: { readonly name: 'mcp-watchdog'; readonly version: string };
  readonly generatedAt: string;
}

export type CliDocument = CliEnvelope & Record<string, unknown>;

export const LIMITS = {
  findings: 50,
  statementChars: 300,
  observedChars: 200,
  approvalItems: 50,
} as const;

export function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

export interface FindingInput {
  id: string;
  subject: string;
  severity: Severity;
  statement: string;
  basis: Basis;
  evidence: readonly string[];
  source: FindingSource;
  observed?: string;
  observedAt?: string;
  confidence?: Confidence;
  indeterminate?: string;
}

/** Builds a finding and enforces: unknown basis ⇔ indeterminate reason, never a confidence. */
export function finding(input: FindingInput): CliFinding {
  if (input.basis === 'unknown') {
    if (!input.indeterminate) throw new Error(`finding ${input.id}: unknown needs a reason`);
    return {
      id: input.id,
      subject: input.subject,
      severity: 'unknown',
      statement: clip(input.statement, LIMITS.statementChars),
      basis: 'unknown',
      evidence: input.evidence,
      source: input.source,
      ...(input.observedAt ? { observedAt: input.observedAt } : {}),
      indeterminate: input.indeterminate,
    };
  }
  return {
    id: input.id,
    subject: input.subject,
    severity: input.severity === 'unknown' ? 'info' : input.severity,
    statement: clip(input.statement, LIMITS.statementChars),
    basis: input.basis,
    ...(input.observed ? { observed: clip(input.observed, LIMITS.observedChars) } : {}),
    evidence: input.evidence,
    source: input.source,
    ...(input.observedAt ? { observedAt: input.observedAt } : {}),
    confidence: input.confidence ?? 'high',
  };
}

const SEVERITY_ORDER: Readonly<Record<Severity, number>> = {
  fail: 0,
  unknown: 1,
  warn: 2,
  info: 3,
  pass: 4,
};

/**
 * Keeps at most `max` findings, dropping passes and info before unknowns and
 * failures, and keeps the survivors in their original order.
 */
export function capFindings(findings: readonly CliFinding[], max: number): CliFinding[] {
  if (findings.length <= max) return [...findings];
  const keep = new Set(
    findings
      .map((f, i) => ({ f, i }))
      .sort((a, b) => SEVERITY_ORDER[a.f.severity] - SEVERITY_ORDER[b.f.severity] || a.i - b.i)
      .slice(0, max)
      .map(({ i }) => i),
  );
  return findings.filter((_, i) => keep.has(i));
}

export interface EnvelopeInput {
  command: string;
  outcome: Outcome;
  summary: string;
  checked: string;
  findings?: readonly CliFinding[];
  approval?: CliApproval;
  nextAction?: NextAction | null;
  verification?: Verification | null;
  version: string;
  now: Date;
}

/**
 * Envelope first, then the command's own keys. Command keys win on a clash,
 * which keeps every pre-v1 key (`ok`, `command`, `status`, `next`) as it was.
 */
export function document(input: EnvelopeInput, legacy: Record<string, unknown> = {}): CliDocument {
  const exitCode = OUTCOME_EXIT[input.outcome];
  const all = input.findings ?? [];
  const kept = capFindings(all, LIMITS.findings);
  const envelope: CliEnvelope = {
    schema: CLI_SCHEMA,
    command: input.command,
    ok: exitCode === EXIT.ok,
    outcome: input.outcome,
    exitCode,
    summary: input.summary,
    checked: input.checked,
    findings: kept,
    ...(all.length > kept.length ? { findingsOmitted: all.length - kept.length } : {}),
    approval: input.approval ?? { required: false },
    nextAction: input.nextAction ?? null,
    verification: input.verification ?? null,
    generator: { name: 'mcp-watchdog', version: input.version },
    generatedAt: input.now.toISOString(),
  };
  return { ...envelope, ...legacy, schema: CLI_SCHEMA, ok: envelope.ok } as CliDocument;
}

/** Resolves a JSON Pointer (RFC 6901) against a document; undefined when it does not resolve. */
export function resolvePointer(doc: unknown, pointer: string): unknown {
  if (pointer === '') return doc;
  if (!pointer.startsWith('/')) return undefined;
  let at: unknown = doc;
  for (const raw of pointer.slice(1).split('/')) {
    const key = raw.replace(/~1/g, '/').replace(/~0/g, '~');
    if (at === null || typeof at !== 'object') return undefined;
    at = (at as Record<string, unknown>)[key];
    if (at === undefined) return undefined;
  }
  return at;
}
