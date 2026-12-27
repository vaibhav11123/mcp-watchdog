import * as fs from 'fs';
import * as path from 'path';
import {
  parseDiagnosticSessionConfig,
  type DiagnosisReport,
  type DiagnosisSessionInput,
} from '../../packages/core/src/access/diagnostic';
import { liveRedactionContext } from '../../packages/core/src/redact/publicOutput';
import {
  REPORT_PROFILES,
  buildReport,
  reportFromDiagnosis,
  sri,
  writeReport,
  type RecordedSession,
  type ReportProfile,
} from '../../packages/core/src/report';
import { parseWireTapLog } from '../../packages/core/src/wiretap/format';
import { cliVersion } from './version';

export interface InvestigateArgs {
  logs: Array<{ file: string; config: string | null }>;
  report: string | null;
  profile: ReportProfile;
  text: boolean;
  pretty: boolean;
  cwd: string;
  help: boolean;
}

export function parseInvestigateArgs(
  argv: readonly string[],
  cwd = process.cwd(),
): InvestigateArgs {
  const out: InvestigateArgs = {
    logs: [],
    report: null,
    profile: 'local',
    text: false,
    pretty: false,
    cwd,
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    const value = (): string => {
      const v = argv[++i];
      if (v === undefined || v.startsWith('--')) throw new Error(`${a} needs a value`);
      return v;
    };
    if (a === 'investigate') continue;
    else if (a === '-h' || a === '--help') out.help = true;
    else if (a === '--log') out.logs.push({ file: value(), config: null });
    else if (a === '--config') {
      const last = out.logs[out.logs.length - 1];
      if (!last || last.config !== null) throw new Error('--config must follow its --log');
      last.config = value();
    } else if (a === '--report') out.report = value();
    else if (a === '--profile') {
      const p = value();
      if (!(REPORT_PROFILES as readonly string[]).includes(p)) {
        throw new Error(`--profile must be one of ${REPORT_PROFILES.join(', ')}`);
      }
      out.profile = p as ReportProfile;
    } else if (a === '--text') out.text = true;
    else if (a === '--full' || a === '--pretty') out.pretty = true;
    else if (a === '--cwd') out.cwd = path.resolve(value());
    else throw new Error(`unknown argument: ${a}`);
  }
  if (!out.help && out.logs.length === 0) throw new Error('investigate needs at least one --log');
  return out;
}

export const INVESTIGATE_USAGE = `Usage: $0 investigate --log <recording.jsonl> [--config <session.json>] [--log ...]
                          [--report <dir>] [--profile local|share|public]

Offline diagnosis of wire-tap recordings (made with \`$0 record\`). Each --config
applies to the --log before it: the agent attribution and declared policy for that session.
--report writes a watchdog-report/ folder (index.html, findings, trace, manifest).
Nothing is started: investigate only reads the recordings.

Exit codes: 0 no finding fails (including an inconclusive run), 1 a finding fails,
2 usage or input error, or a report the redaction scan refused.
`;

export function readSessions(
  args: InvestigateArgs,
): Array<DiagnosisSessionInput & RecordedSession> {
  return args.logs.map((log) => {
    const file = path.resolve(args.cwd, log.file);
    const text = fs.readFileSync(file, 'utf8');
    const { records, unparsed } = parseWireTapLog(text);
    const config = log.config
      ? parseDiagnosticSessionConfig(fs.readFileSync(path.resolve(args.cwd, log.config), 'utf8'))
      : {};
    const label = path.basename(log.file);
    return {
      ...config,
      label,
      records,
      unparsedLines: unparsed,
      source: { label, sha256: sri(text), bytes: Buffer.byteLength(text, 'utf8') },
    };
  });
}

function rerunCommand(args: InvestigateArgs): string {
  const parts = ['mcp-watchdog', 'investigate'];
  for (const log of args.logs) {
    parts.push('--log', path.basename(log.file));
    if (log.config) parts.push('--config', path.basename(log.config));
  }
  return parts.join(' ');
}

export function sessionSummary(d: DiagnosisReport) {
  return d.sessions.map((s) => ({
    label: s.label,
    evidence: s.evidence_gate.outcome,
    evidence_reasons: s.evidence_gate.reasons,
    counts: s.counts,
    boundary_changes: s.boundary_changes.length,
    findings: [
      ...s.observations
        .filter((o) => o.status !== 'holds' && o.status !== 'not_an_access')
        .map((o) => ({
          status: o.status,
          statement: o.statement,
          ...(o.status === 'unknown' ? { reasons: o.unknown_reasons } : {}),
        })),
      ...s.boundary_changes.map((c) => ({ status: 'boundary_changed', statement: c.statement })),
    ],
    limitations: s.limitations,
  }));
}

/** Builds and writes the report folder. Throws ReportRedactionError when the scan refuses it. */
export function writeInvestigationReport(
  args: InvestigateArgs & { report: string },
  diagnosis: DiagnosisReport,
  sessions: Array<DiagnosisSessionInput & RecordedSession>,
  now: Date,
): { dir: string; profile: ReportProfile; index: string } {
  const input = reportFromDiagnosis(diagnosis, sessions, {
    created_at: now.toISOString(),
    generator: { name: 'mcp-watchdog', version: cliVersion(), commit: null },
    platform: { platform: process.platform, arch: process.arch, node: process.version },
    commands: [rerunCommand(args)],
  });
  const built = buildReport(input, {
    profile: args.profile,
    context: liveRedactionContext([args.cwd]),
  });
  const dir = path.resolve(args.cwd, args.report);
  writeReport(dir, built);
  return { dir, profile: args.profile, index: path.join(dir, 'index.html') };
}

export const REPORT_USAGE = `Usage: $0 report --check <dir>

Checks a watchdog-report/ folder against its manifest.json: every file present, with the
recorded size and sha256. Write a report with \`$0 investigate ... --report <dir>\`.

Exit codes: 0 every file matches, 1 a file is missing or changed, 2 usage error.
`;
