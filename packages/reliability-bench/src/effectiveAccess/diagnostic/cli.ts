/**
 * Offline diagnosis CLI over recorded wire-tap logs.
 *
 * Usage:
 *   tsx cli.ts --log A.jsonl [--config A.json] [--log B.jsonl [--config B.json]] [--out report.json] [--text]
 *
 * Each `--config` applies to the `--log` before it: a `DiagnosticSessionConfig`
 * JSON file with the attribution and declared policy for that session. Prints
 * the `mcp-watchdog/effective-access-diagnosis/v1` report as JSON, or one
 * statement per observation and boundary change with `--text`. Exit 0 after a
 * diagnosis, whatever it found; 2 on a usage or input error.
 */

import fs from 'node:fs';
import path from 'node:path';
import { parseWireTapLog } from '../../wiretap/format';
import { parseDiagnosticSessionConfig, type DiagnosticSessionConfig } from './config';
import { diagnoseRun, type DiagnosisReport, type DiagnosisSessionInput } from './offline';

interface CliArgs {
  logs: Array<{ file: string; config: string | null }>;
  out: string | null;
  text: boolean;
}

export function parseCliArgs(argv: readonly string[]): CliArgs {
  const out: CliArgs = { logs: [], out: null, text: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const value = (): string => {
      const v = argv[++i];
      if (v === undefined) throw new Error(`${a} needs a value`);
      return v;
    };
    if (a === '--log') out.logs.push({ file: value(), config: null });
    else if (a === '--config') {
      const last = out.logs[out.logs.length - 1];
      if (!last || last.config !== null) throw new Error('--config must follow its --log');
      last.config = value();
    } else if (a === '--out') out.out = value();
    else if (a === '--text') out.text = true;
    else throw new Error(`unknown argument: ${a}`);
  }
  if (out.logs.length === 0) throw new Error('at least one --log is required');
  return out;
}

export function reportText(report: DiagnosisReport): string {
  const lines: string[] = [];
  for (const s of report.sessions) {
    lines.push(
      `${s.label}: ${s.observations.length} observations, evidence ${s.evidence_gate.outcome}` +
        (s.evidence_gate.reasons.length > 0 ? ` (${s.evidence_gate.reasons.join('; ')})` : ''),
    );
    for (const o of s.observations) lines.push(`  [${o.status}] ${o.statement}`);
    for (const c of s.boundary_changes) lines.push(`  [boundary_changed] ${c.statement}`);
  }
  const c = report.counts;
  lines.push(
    `total: ${c.outside_policy} outside policy, ${c.superseded} superseded, ${c.unknown} unknown, ${c.holds} hold, ${c.not_an_access} not an access; ${report.boundary_changes} boundary changes; evidence ${report.evidence}`,
  );
  return `${lines.join('\n')}\n`;
}

function main(): void {
  let args: CliArgs;
  try {
    args = parseCliArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`effective-access diagnose: ${(err as Error).message}\n`);
    process.exit(2);
  }
  const sessions: DiagnosisSessionInput[] = [];
  try {
    for (const log of args.logs) {
      const { records, unparsed } = parseWireTapLog(fs.readFileSync(log.file, 'utf8'));
      const config: DiagnosticSessionConfig = log.config
        ? parseDiagnosticSessionConfig(fs.readFileSync(log.config, 'utf8'))
        : {};
      sessions.push({
        label: path.basename(log.file),
        ...config,
        records,
        unparsedLines: unparsed,
      });
    }
  } catch (err) {
    process.stderr.write(`effective-access diagnose: ${(err as Error).message}\n`);
    process.exit(2);
  }
  const report = diagnoseRun(sessions);
  const body = args.text ? reportText(report) : `${JSON.stringify(report, null, 2)}\n`;
  if (args.out) fs.writeFileSync(args.out, body);
  else process.stdout.write(body);
}

const entry = process.argv[1] ? path.resolve(process.argv[1]) : '';
if (entry.endsWith(`${path.sep}diagnostic${path.sep}cli.ts`)) main();
