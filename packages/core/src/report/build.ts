/**
 * Builds a `watchdog-report/v1` folder in memory. Pure: the same input,
 * profile and context give the same bytes; nothing reads the clock or the
 * disk. Writing is `write.ts`.
 *
 * Redaction runs on the data before rendering, and the scanners run on every
 * rendered file after it. If a scanner still finds a credential (any profile)
 * or a machine path or id (`share`, `public`), nothing is returned: the build
 * throws `ReportRedactionError`, which names files, kinds and lines, never
 * the matched text.
 */

import { createHash } from 'node:crypto';
import { scanCredentials, scrubCredentials } from '../redact/credentials';
import { PublicRedactor, scanPublicText, type RedactionContext } from '../redact/publicOutput';
import { renderReportHtml } from './render';
import {
  ENVIRONMENT_SCHEMA,
  FINDINGS_SCHEMA,
  REPORT_FILES,
  REPORT_SCHEMA,
  SUMMARY_SCHEMA,
  TRACE_SCHEMA,
  type ConnectionSummary,
  type ConnectionVerdict,
  type FindingSeverity,
  type FindingStatus,
  type ReportFile,
  type ReportInput,
  type ReportManifest,
  type ReportProfile,
  type ReportSummary,
  type TraceEvent,
} from './schema';

export const SCANNER = 'mcp-watchdog/redact-scan/v1';

/**
 * Frames whose bodies `share` and `public` keep: catalog and capability
 * metadata, and the filesystem server's allow-list call. Every other body is
 * replaced by its digest.
 */
const METADATA_METHODS = new Set([
  'initialize',
  'ping',
  'tools/list',
  'prompts/list',
  'resources/list',
  'resources/templates/list',
  'roots/list',
]);
const METADATA_TOOLS = new Set(['list_allowed_directories']);

export function isMetadataEvent(e: TraceEvent): boolean {
  if (e.dir === 'stderr' || e.dir === 'lifecycle') return true;
  if (e.method === null) return false;
  if (METADATA_METHODS.has(e.method) || e.method.startsWith('notifications/')) return true;
  return e.method === 'tools/call' && e.tool !== null && METADATA_TOOLS.has(e.tool);
}

export function sri(text: string): string {
  return `sha256-${createHash('sha256').update(text, 'utf8').digest('base64')}`;
}

export interface ReportBuildOptions {
  readonly profile: ReportProfile;
  /** Paths and machine names `share` and `public` replace with labels. */
  readonly context?: RedactionContext;
}

export interface BuiltReport {
  readonly files: Readonly<Record<ReportFile, string>>;
  readonly manifest: ReportManifest;
  /** `manifest.json` as written. */
  readonly manifestText: string;
}

export interface ReportLeak {
  readonly file: ReportFile;
  readonly kind: string;
  readonly line: number;
}

export class ReportRedactionError extends Error {
  constructor(readonly leaks: readonly ReportLeak[]) {
    super(
      `report not written: redaction scan found ${leaks
        .map((l) => `${l.kind} in ${l.file} line ${l.line}`)
        .join(', ')}`,
    );
    this.name = 'ReportRedactionError';
  }
}

const SEVERITIES: readonly FindingSeverity[] = ['failing', 'attention', 'ok'];
const STATUSES: readonly FindingStatus[] = [
  'current',
  'superseded',
  'indeterminate',
  'contradicted',
];
const VERDICT_RANK: Readonly<Record<ConnectionVerdict, number>> = {
  failing: 3,
  inconclusive: 2,
  attention: 1,
  ok: 0,
};

function count<K extends string>(keys: readonly K[], values: readonly K[]): Record<K, number> {
  const out = Object.fromEntries(keys.map((k) => [k, 0])) as Record<K, number>;
  for (const v of values) out[v] += 1;
  return out;
}

export function summarize(input: ReportInput): ReportSummary {
  const connections: ConnectionSummary[] = input.connections.map((c) => {
    const own = input.findings.filter((f) => f.connection === c.id);
    const findings = count(
      SEVERITIES,
      own.map((f) => f.severity),
    );
    const verdict: ConnectionVerdict =
      findings.failing > 0
        ? 'failing'
        : own.some((f) => f.kind === 'evidence.inconclusive')
          ? 'inconclusive'
          : findings.attention > 0
            ? 'attention'
            : 'ok';
    return {
      id: c.id,
      label: c.label,
      verdict,
      evidence_scope: c.evidence_scope,
      transport: c.transport,
      findings,
      ...(c.through_catalog_guard ? { through_catalog_guard: true as const } : {}),
    };
  });
  const verdict = connections.reduce<ConnectionVerdict>(
    (worst, c) => (VERDICT_RANK[c.verdict] > VERDICT_RANK[worst] ? c.verdict : worst),
    connections.length === 0 ? 'inconclusive' : 'ok',
  );
  return {
    schema: SUMMARY_SCHEMA,
    kind: input.kind,
    title: input.title,
    created_at: input.created_at,
    verdict,
    connections,
    findings: {
      by_severity: count(
        SEVERITIES,
        input.findings.map((f) => f.severity),
      ),
      by_status: count(
        STATUSES,
        input.findings.map((f) => f.status),
      ),
    },
    coverage: {
      connections: input.connections.length,
      transports: [...new Set(input.connections.map((c) => c.transport))].sort(),
      observations: input.observations.length,
      trace_events: input.trace.events.length,
    },
  };
}

function toMinute(iso: string | null): string | null {
  if (iso === null) return null;
  const m = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2})/.exec(iso);
  return m ? `${m[1]}:00Z` : iso;
}

/** Profile rules that change structure: body digests (`share`, `public`) and minute times (`public`). */
function shape(input: ReportInput, profile: ReportProfile): ReportInput {
  if (profile === 'local') return input;
  const events = input.trace.events.map((e): TraceEvent => {
    if (e.body === undefined || isMetadataEvent(e)) return e;
    const { body, ...rest } = e;
    return { ...rest, body_digest: { sha256: sri(body), bytes: Buffer.byteLength(body, 'utf8') } };
  });
  const shaped: ReportInput = { ...input, trace: { ...input.trace, events } };
  if (profile === 'share') return shaped;
  return {
    ...shaped,
    created_at: toMinute(shaped.created_at) ?? shaped.created_at,
    environment: {
      ...shaped.environment,
      connections: shaped.environment.connections.map((c) => ({
        ...c,
        started_at: toMinute(c.started_at),
      })),
    },
  };
}

/** Credentials out of every string, in every profile. */
function scrubDeep<T>(value: T): T {
  const visit = (v: unknown): unknown => {
    if (typeof v === 'string') return scrubCredentials(v);
    if (Array.isArray(v)) return v.map(visit);
    if (typeof v === 'object' && v !== null) {
      return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, visit(x)]));
    }
    return v;
  };
  return visit(value) as T;
}

function redact(input: ReportInput, opts: ReportBuildOptions): ReportInput {
  const scrubbed = scrubDeep(shape(input, opts.profile));
  if (opts.profile === 'local') return scrubbed;
  const context: RedactionContext =
    opts.profile === 'share'
      ? {
          workspaceRoots: opts.context?.workspaceRoots,
          homeDirs: opts.context?.homeDirs,
          tempDirs: opts.context?.tempDirs,
        }
      : (opts.context ?? {});
  return new PublicRedactor(context).value(scrubbed);
}

function reproductionMd(input: ReportInput): string {
  const lines = [
    `# Reproduce: ${input.title}`,
    '',
    `Generated by ${input.generator.name} ${input.generator.version}${input.generator.commit ? ` (${input.generator.commit})` : ''}.`,
    '',
    '## Commands',
    '',
    '```bash',
    ...input.reproduction.commands,
    '```',
    '',
    '## What a rerun shows',
    '',
    ...input.reproduction.notes.map((n) => `- ${n}`),
  ];
  if (input.sources.length > 0) {
    lines.push('', '## Inputs', '', '| Input | Bytes | sha256 |', '|---|---|---|');
    for (const s of input.sources) lines.push(`| ${s.label} | ${s.bytes} | \`${s.sha256}\` |`);
  }
  return `${lines.join('\n')}\n`;
}

const json = (value: unknown): string => `${JSON.stringify(value, null, 2)}\n`;

export function buildReport(input: ReportInput, opts: ReportBuildOptions): BuiltReport {
  const data = redact(input, opts);
  const summary = summarize(data);
  const files: Record<ReportFile, string> = {
    'index.html': renderReportHtml({ input: data, summary, profile: opts.profile }),
    'summary.json': json(summary),
    'findings.json': json({
      schema: FINDINGS_SCHEMA,
      findings: data.findings,
      observations: data.observations,
    }),
    'trace.json': json({ schema: TRACE_SCHEMA, ...data.trace }),
    'environment.json': json({
      schema: ENVIRONMENT_SCHEMA,
      generator: data.generator,
      ...data.environment,
    }),
    'reproduction.md': reproductionMd(data),
  };

  const leaks: ReportLeak[] = [];
  for (const file of REPORT_FILES) {
    for (const l of scanCredentials(files[file])) leaks.push({ file, ...l });
    if (opts.profile !== 'local') {
      for (const l of scanPublicText(files[file])) leaks.push({ file, ...l });
    }
  }
  if (leaks.length > 0) throw new ReportRedactionError(leaks);

  const manifest: ReportManifest = {
    schema: REPORT_SCHEMA,
    generator: data.generator,
    created_at: data.created_at,
    profile: opts.profile,
    scan: { scanner: SCANNER, result: 'clean' },
    files: REPORT_FILES.map((path) => ({
      path,
      bytes: Buffer.byteLength(files[path], 'utf8'),
      sha256: sri(files[path]),
    })),
    sources: data.sources,
  };
  return { files, manifest, manifestText: json(manifest) };
}
