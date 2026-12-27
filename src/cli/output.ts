import type { CliDocument, CliFinding, Severity } from './contract';
import { emitJson } from './emitJson';
import type { CommandContext, CommandResult } from './commands/types';

const LABEL: Readonly<Record<Severity, string>> = {
  fail: 'FAIL',
  warn: 'WARN',
  pass: 'OK',
  unknown: 'UNKNOWN',
  info: 'INFO',
};

const COL = 11;

function section(title: string, lines: readonly string[]): string[] {
  if (lines.length === 0) return [];
  const [first, ...rest] = lines;
  return [`${title.padEnd(COL)}${first}`, ...rest.map((l) => `${' '.repeat(COL)}${l}`)];
}

function findingLines(findings: readonly CliFinding[]): string[] {
  const width = Math.min(24, Math.max(0, ...findings.map((f) => f.subject.length)));
  const pad = ' '.repeat(2 + 9 + width + 2);
  const out: string[] = [];
  for (const f of findings) {
    const tag = f.basis === 'inferred' ? ' (inferred)' : '';
    out.push(`  ${LABEL[f.severity].padEnd(9)}${f.subject.padEnd(width)}  ${f.statement}${tag}`);
    if (f.observed) out.push(`${pad}observed: ${f.observed}`);
    if (f.indeterminate) out.push(`${pad}why unknown: ${f.indeterminate.replace(/_/g, ' ')}`);
  }
  return out;
}

/**
 * Human output, rendered from the same v1 document an agent would read:
 * what happened, what was checked, each finding with its basis, then
 * approval, verification and the next action.
 */
export function renderText(doc: CliDocument, details?: string): string {
  const lines: string[] = [doc.summary, ''];
  if (doc.checked) lines.push(...section('Checked', [doc.checked]), '');
  if (doc.findings.length > 0) {
    lines.push('Findings', ...findingLines(doc.findings));
    if (doc.findingsOmitted) {
      lines.push(`  …and ${doc.findingsOmitted} more (pass --json --full for all of them)`);
    }
    lines.push('');
  }
  if (details) lines.push(...details.replace(/\n+$/, '').split('\n'), '');
  if (doc.approval.required) {
    const items = (doc.approval.items ?? []).map((i) => `  ${i.name}  ${i.detail}`);
    lines.push(
      ...section('Approval', [
        doc.approval.reason ?? 'Needed before Watchdog continues.',
        ...items,
        ...(doc.approval.command ? [`$ ${doc.approval.command}`] : []),
      ]),
      '',
    );
  }
  if (doc.verification) {
    lines.push(
      ...section('Verified', [`${doc.verification.outcome}: ${doc.verification.method}`]),
      '',
    );
  }
  if (doc.nextAction) {
    const n = doc.nextAction;
    lines.push(
      ...section('Next', [
        n.description,
        ...(n.command && n.command !== doc.approval.command ? [`$ ${n.command}`] : []),
      ]),
      '',
    );
  }
  while (lines[lines.length - 1] === '') lines.pop();
  return `${lines.join('\n')}\n`;
}

/** Prints a command's result in the context's mode. Text-mode errors go to stderr. */
export function printResult(ctx: CommandContext, result: CommandResult): void {
  const doc = result.document;
  if (!doc) return;
  if (ctx.mode === 'json') {
    emitJson(doc, { pretty: ctx.pretty, cwd: ctx.cwd, write: ctx.io.stdout });
    return;
  }
  const text = renderText(doc, result.details);
  if (doc.outcome === 'usage_error' || doc.outcome === 'error') ctx.io.stderr(text);
  else ctx.io.stdout(text);
}
