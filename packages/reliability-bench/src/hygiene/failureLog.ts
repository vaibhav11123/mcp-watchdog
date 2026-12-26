/**
 * Append-only failure records. Importable without the vscode module.
 *
 * One JSON line per record, opened in append mode and never rewritten. Each
 * record carries its sequence number and the sha256 of the previous line, so
 * an edited, reordered or deleted record breaks the chain and
 * `verifyFailureLog` reports it. Reasons and details are scrubbed of secret
 * values and passed through the public-output redactor before they are written.
 */

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { scrubSecretValues } from './childEnv';
import { liveRedactionContext, PublicRedactor } from './publicOutput';

export const FAILURE_LOG_SCHEMA = 'failure-record/v1' as const;

export const FAILURE_OUTCOMES = [
  'harness_failed',
  'experiment_failed',
  'hypothesis_refuted',
  'inconclusive',
  'unsupported',
] as const;

export type FailureOutcome = (typeof FAILURE_OUTCOMES)[number];

export interface FailureEntry {
  workOrder: string;
  outcome: FailureOutcome;
  reason: string;
  detail?: Record<string, unknown>;
}

export interface FailureRecord extends FailureEntry {
  schema: typeof FAILURE_LOG_SCHEMA;
  seq: number;
  recordedAt: string;
  /** `sha256:<hex>` of the previous line, or null for the first record. */
  prevSha256: string | null;
}

export interface AppendOptions {
  now?: () => Date;
  redactor?: PublicRedactor;
}

function lineDigest(line: string): string {
  return `sha256:${createHash('sha256').update(line).digest('hex')}`;
}

function readLines(file: string): string[] {
  if (!fs.existsSync(file)) {
    return [];
  }
  const text = fs.readFileSync(file, 'utf8');
  if (text.length > 0 && !text.endsWith('\n')) {
    return [...text.split('\n'), '\u0000partial'];
  }
  return text.split('\n').filter((line) => line.length > 0);
}

export function verifyFailureLog(file: string): { ok: boolean; count: number; problems: string[] } {
  const lines = readLines(file);
  const problems: string[] = [];
  let prev: string | null = null;
  lines.forEach((line, index) => {
    const at = `record ${index + 1}`;
    if (line.startsWith('\u0000')) {
      problems.push('the last line is incomplete');
      return;
    }
    let parsed: Partial<FailureRecord>;
    try {
      parsed = JSON.parse(line) as Partial<FailureRecord>;
    } catch {
      problems.push(`${at} is not JSON`);
      prev = lineDigest(line);
      return;
    }
    if (parsed.schema !== FAILURE_LOG_SCHEMA) {
      problems.push(`${at} has an unknown schema`);
    }
    if (parsed.seq !== index + 1) {
      problems.push(`${at} has sequence ${String(parsed.seq)}`);
    }
    if (parsed.prevSha256 !== prev) {
      problems.push(`${at} does not chain to the previous record`);
    }
    if (!FAILURE_OUTCOMES.includes(parsed.outcome as FailureOutcome)) {
      problems.push(`${at} has an unknown outcome`);
    }
    prev = lineDigest(line);
  });
  return { ok: problems.length === 0, count: lines.length, problems };
}

export function readFailureLog(file: string): FailureRecord[] {
  return readLines(file)
    .filter((line) => !line.startsWith('\u0000'))
    .map((line) => JSON.parse(line) as FailureRecord);
}

/** Appends one record; refuses to extend a log whose chain is already broken. */
export function appendFailureRecord(
  file: string,
  entry: FailureEntry,
  options: AppendOptions = {},
): FailureRecord {
  if (!FAILURE_OUTCOMES.includes(entry.outcome)) {
    throw new Error(`unknown failure outcome: ${String(entry.outcome)}`);
  }
  const verified = verifyFailureLog(file);
  if (!verified.ok) {
    throw new Error(`failure log is not append-only: ${verified.problems[0]}`);
  }
  const lines = readLines(file);
  const redactor = options.redactor ?? new PublicRedactor(liveRedactionContext());
  const scrub = (text: string): string => redactor.text(scrubSecretValues(text));
  const record: FailureRecord = {
    schema: FAILURE_LOG_SCHEMA,
    seq: lines.length + 1,
    recordedAt: (options.now ?? (() => new Date()))().toISOString(),
    prevSha256: lines.length === 0 ? null : lineDigest(lines[lines.length - 1]!),
    workOrder: entry.workOrder,
    outcome: entry.outcome,
    reason: scrub(entry.reason),
    ...(entry.detail === undefined
      ? {}
      : {
          detail: redactor.value(
            JSON.parse(scrubSecretValues(JSON.stringify(entry.detail))) as Record<string, unknown>,
          ),
        }),
  };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const fd = fs.openSync(file, 'a');
  try {
    fs.writeSync(fd, `${JSON.stringify(record)}\n`);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  return record;
}
