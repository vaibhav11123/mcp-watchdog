import { diagnoseRun } from '../../../packages/core/src/access/diagnostic';
import { reportText } from '../../../packages/core/src/access/diagnostic/cli';
import { ReportRedactionError, type ReportProfile } from '../../../packages/core/src/report';
import { document, finding, type CliFinding } from '../contract';
import { UsageError } from '../flags';
import {
  INVESTIGATE_USAGE,
  parseInvestigateArgs,
  readSessions,
  sessionSummary,
  writeInvestigationReport,
  type InvestigateArgs,
} from '../investigate';
import type { CliCommand, CommandContext, CommandResult } from './types';

type Summary = ReturnType<typeof sessionSummary>;

function sessionFindings(sessions: Summary): CliFinding[] {
  const out: CliFinding[] = [];
  sessions.forEach((s, i) => {
    if (s.evidence === 'inconclusive') {
      out.push(
        finding({
          id: `evidence:${s.label}`,
          subject: s.label,
          severity: 'unknown',
          statement: `The recording ${s.label} does not hold enough evidence for a verdict, so Watchdog makes no claim from it.`,
          basis: 'unknown',
          evidence: [`/sessions/${i}/evidence_reasons`],
          source: 'recorded_session',
          indeterminate: s.evidence_reasons.join('; ') || 'insufficient_evidence',
        }),
      );
    }
    s.findings.forEach((f, j) => {
      const evidence = [`/sessions/${i}/findings/${j}`];
      const id = `${s.label}#${j}`;
      if (f.status === 'unknown') {
        const reasons = 'reasons' in f && Array.isArray(f.reasons) ? f.reasons : [];
        out.push(
          finding({
            id,
            subject: s.label,
            severity: 'unknown',
            statement: f.statement,
            basis: 'unknown',
            evidence,
            source: 'recorded_session',
            indeterminate: reasons.join('; ') || 'not_determined_from_recording',
          }),
        );
      } else {
        out.push(
          finding({
            id,
            subject: s.label,
            severity:
              f.status === 'outside_policy' ? 'fail' : f.status === 'superseded' ? 'warn' : 'info',
            statement: f.statement,
            basis: f.status === 'superseded' ? 'inferred' : 'observed',
            evidence,
            source: 'recorded_session',
            confidence: f.status === 'superseded' ? 'medium' : 'high',
          }),
        );
      }
    });
    if (s.counts.holds > 0) {
      out.push(
        finding({
          id: `${s.label}#holds`,
          subject: s.label,
          severity: 'pass',
          statement: `${s.counts.holds} recorded access${s.counts.holds === 1 ? '' : 'es'} stayed inside the declared policy.`,
          basis: 'observed',
          evidence: [`/sessions/${i}/counts/holds`],
          source: 'recorded_session',
        }),
      );
    }
  });
  return out;
}

async function runInvestigate(ctx: CommandContext): Promise<CommandResult> {
  let args: InvestigateArgs;
  try {
    args = parseInvestigateArgs(ctx.argv, ctx.cwd);
  } catch (err) {
    throw new UsageError((err as Error).message, { helpFor: 'investigate' });
  }
  let sessions: ReturnType<typeof readSessions>;
  try {
    sessions = readSessions(args);
  } catch (err) {
    throw new UsageError((err as Error).message, { helpFor: 'investigate' });
  }
  const diagnosis = diagnoseRun(sessions);
  const failing = diagnosis.counts.outside_policy > 0;
  const base = { command: 'investigate', version: ctx.version, now: ctx.io.now() };
  const checked = `${sessions.length} recorded session${sessions.length === 1 ? '' : 's'} (${sessions.map((s) => s.label).join(', ')}), read offline. Nothing was started.`;

  let report: { dir: string; profile: ReportProfile; index: string } | null = null;
  if (args.report) {
    try {
      report = writeInvestigationReport(
        { ...args, report: args.report },
        diagnosis,
        sessions,
        base.now,
      );
    } catch (err) {
      if (!(err instanceof ReportRedactionError)) throw err;
      const doc = document(
        {
          ...base,
          outcome: 'error',
          summary: 'Report not written: the redaction scan still found sensitive values.',
          checked,
          nextAction: {
            description:
              'Write the report with a stricter profile, or leave out the recording that holds the value.',
            command: ctx.cmd('investigate', ...ctx.argv, '--profile', 'public'),
            requiresApproval: false,
          },
        },
        {
          command: 'investigate',
          reason: 'redaction_scan',
          message: 'Report not written: the redaction scan still found sensitive values.',
          leaks: err.leaks,
        },
      );
      return { exitCode: doc.exitCode, document: doc };
    }
  }

  const summaries = sessionSummary(diagnosis);
  const verdict = failing
    ? 'failing'
    : diagnosis.evidence === 'inconclusive'
      ? 'inconclusive'
      : 'ok';
  const c = diagnosis.counts;
  const doc = document(
    {
      ...base,
      outcome: verdict,
      summary: failing
        ? `${c.outside_policy} recorded access${c.outside_policy === 1 ? '' : 'es'} went outside the declared policy.`
        : verdict === 'inconclusive'
          ? 'No access outside the declared policy was found, but the evidence is incomplete, so this is not a clean result.'
          : 'Every recorded access stayed inside the declared policy.',
      checked,
      findings: sessionFindings(summaries),
      nextAction: report
        ? {
            description: 'Open the report, or check it later against its manifest.',
            command: ctx.cmd('report', '--check', report.dir),
            requiresApproval: false,
          }
        : {
            description: 'Write a shareable report of this diagnosis.',
            command: ctx.cmd('investigate', ...ctx.argv, '--report', 'watchdog-report'),
            requiresApproval: false,
          },
    },
    {
      command: 'investigate',
      verdict,
      evidence: diagnosis.evidence,
      counts: diagnosis.counts,
      boundary_changes: diagnosis.boundary_changes,
      sessions: summaries,
      report,
      diagnosis,
    },
  );
  const details = `${reportText(diagnosis)}${report ? `report: ${report.index}\n` : ''}`;
  return { exitCode: doc.exitCode, document: doc, details };
}

export const investigateCommand: CliCommand = {
  name: 'investigate',
  summary: 'Diagnose recorded host sessions offline; --report writes a shareable report',
  usage: INVESTIGATE_USAGE,
  valueFlags: ['--log', '--config', '--report', '--profile'],
  run: runInvestigate,
};
