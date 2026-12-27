import * as fs from 'fs';
import * as path from 'path';
import {
  diagnoseRun,
  parseDiagnosticSessionConfig,
  type DiagnosisReport,
  type DiagnosisSessionInput,
} from '../../packages/core/src/access/diagnostic';
import { reportText } from '../../packages/core/src/access/diagnostic/cli';
import { liveRedactionContext } from '../../packages/core/src/redact/publicOutput';
import {
  REPORT_PROFILES,
  ReportRedactionError,
  buildReport,
  checkReport,
  reportFromDiagnosis,
  sri,
  writeReport,
  type RecordedSession,
  type ReportProfile,
} from '../../packages/core/src/report';
import { parseWireTapLog } from '../../packages/core/src/wiretap/format';
import { emitJson } from './emitJson';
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

export const INVESTIGATE_USAGE = `mcp-watchdog investigate --log <recording.jsonl> [--config <session.json>] [--log ...]
                          [--report <dir>] [--profile local|share|public] [--text] [--full]

Offline diagnosis of wire-tap recordings (made with \`mcp-watchdog record\`). Each --config
applies to the --log before it: the agent attribution and declared policy for that session.
--report writes a watchdog-report/ folder (index.html, findings, trace, manifest). Exit 0 when
no finding fails, 1 when one does, 2 on a usage or input error or a refused report.
`;

function readSessions(args: InvestigateArgs): Array<DiagnosisSessionInput & RecordedSession> {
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

function sessionSummary(d: DiagnosisReport) {
  return d.sessions.map((s) => ({
    label: s.label,
    evidence: s.evidence_gate.outcome,
    counts: s.counts,
    boundary_changes: s.boundary_changes.length,
    findings: [
      ...s.observations
        .filter((o) => o.status !== 'holds' && o.status !== 'not_an_access')
        .map((o) => ({ status: o.status, statement: o.statement })),
      ...s.boundary_changes.map((c) => ({ status: 'boundary_changed', statement: c.statement })),
    ],
    limitations: s.limitations,
  }));
}

function usageError(message: string, pretty: boolean, cwd: string): number {
  emitJson(
    { ok: false, command: 'investigate', message, usage: INVESTIGATE_USAGE },
    { pretty, cwd },
  );
  return 2;
}

export function runInvestigateCli(argv: readonly string[], cwd = process.cwd()): number {
  const pretty = argv.includes('--full') || argv.includes('--pretty');
  let args: InvestigateArgs;
  try {
    args = parseInvestigateArgs(argv, cwd);
  } catch (err) {
    return usageError((err as Error).message, pretty, cwd);
  }
  if (args.help) {
    process.stdout.write(INVESTIGATE_USAGE);
    return 0;
  }

  let sessions: Array<DiagnosisSessionInput & RecordedSession>;
  try {
    sessions = readSessions(args);
  } catch (err) {
    return usageError((err as Error).message, args.pretty, args.cwd);
  }
  const diagnosis = diagnoseRun(sessions);
  const failing = diagnosis.counts.outside_policy > 0;

  let report: { dir: string; profile: ReportProfile; index: string } | null = null;
  if (args.report) {
    const input = reportFromDiagnosis(diagnosis, sessions, {
      created_at: new Date().toISOString(),
      generator: { name: 'mcp-watchdog', version: cliVersion(), commit: null },
      platform: { platform: process.platform, arch: process.arch, node: process.version },
      commands: [rerunCommand(args)],
    });
    try {
      const built = buildReport(input, {
        profile: args.profile,
        context: liveRedactionContext([args.cwd]),
      });
      const dir = path.resolve(args.cwd, args.report);
      writeReport(dir, built);
      report = { dir, profile: args.profile, index: path.join(dir, 'index.html') };
    } catch (err) {
      if (!(err instanceof ReportRedactionError)) throw err;
      emitJson(
        {
          ok: false,
          command: 'investigate',
          reason: 'redaction_scan',
          message: 'Report not written: the redaction scan still found sensitive values.',
          leaks: err.leaks,
        },
        { pretty: args.pretty, cwd: args.cwd },
      );
      return 2;
    }
  }

  if (args.text) {
    process.stdout.write(reportText(diagnosis));
    if (report) process.stdout.write(`report: ${report.index}\n`);
  } else {
    emitJson(
      {
        ok: true,
        command: 'investigate',
        verdict: failing
          ? 'failing'
          : diagnosis.evidence === 'inconclusive'
            ? 'inconclusive'
            : 'ok',
        evidence: diagnosis.evidence,
        counts: diagnosis.counts,
        boundary_changes: diagnosis.boundary_changes,
        sessions: sessionSummary(diagnosis),
        report,
        diagnosis,
      },
      { pretty: args.pretty, cwd: args.cwd },
    );
  }
  return failing ? 1 : 0;
}

export const REPORT_USAGE = `mcp-watchdog report --check <dir>

Checks a watchdog-report/ folder against its manifest.json: every file present, with the
recorded size and sha256. Write a report with \`mcp-watchdog investigate ... --report <dir>\`.
`;

export function runReportCli(argv: readonly string[], cwd = process.cwd()): number {
  const pretty = argv.includes('--full') || argv.includes('--pretty');
  if (argv.includes('-h') || argv.includes('--help')) {
    process.stdout.write(REPORT_USAGE);
    return 0;
  }
  const at = argv.indexOf('--check');
  const dir = at >= 0 ? argv[at + 1] : undefined;
  if (!dir || dir.startsWith('--')) {
    emitJson(
      { ok: false, command: 'report', message: 'report needs --check <dir>', usage: REPORT_USAGE },
      { pretty, cwd },
    );
    return 2;
  }
  const result = checkReport(path.resolve(cwd, dir));
  emitJson({ command: 'report', dir: path.resolve(cwd, dir), ...result }, { pretty, cwd });
  return result.ok ? 0 : 1;
}
