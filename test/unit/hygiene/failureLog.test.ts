import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  appendFailureRecord,
  readFailureLog,
  verifyFailureLog,
} from '../../../packages/reliability-bench/src/hygiene/failureLog';
import {
  PublicRedactor,
  scanPublicText,
} from '../../../packages/reliability-bench/src/hygiene/publicOutput';

const temps: string[] = [];

afterEach(() => {
  for (const dir of temps.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function logFile(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hygiene-failures-'));
  temps.push(dir);
  return path.join(dir, 'nested', 'failures.jsonl');
}

const fixedNow = (): Date => new Date('2026-12-26T00:00:00.000Z');
const redactor = (): PublicRedactor =>
  new PublicRedactor({ homeDirs: ['/home/ubuntu'], workspaceRoots: ['/agent/repos/w'] });

function appendThree(file: string): void {
  for (const reason of ['first', 'second', 'third']) {
    appendFailureRecord(
      file,
      { workOrder: 'ea-h1', outcome: 'harness_failed', reason },
      { now: fixedNow, redactor: redactor() },
    );
  }
}

describe('append-only failure log', () => {
  it('chains each record to the previous line', () => {
    const file = logFile();
    appendThree(file);
    const records = readFailureLog(file);
    expect(records.map((record) => record.seq)).toEqual([1, 2, 3]);
    expect(records[0]!.prevSha256).toBeNull();
    expect(records[1]!.prevSha256).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(verifyFailureLog(file)).toEqual({ ok: true, count: 3, problems: [] });
  });

  it('keeps every earlier line byte for byte when appending', () => {
    const file = logFile();
    appendThree(file);
    const before = fs.readFileSync(file, 'utf8');
    appendFailureRecord(
      file,
      { workOrder: 'ea-h1', outcome: 'inconclusive', reason: 'fourth' },
      { now: fixedNow, redactor: redactor() },
    );
    expect(fs.readFileSync(file, 'utf8').startsWith(before)).toBe(true);
  });

  it('detects an edited, deleted or reordered record', () => {
    const file = logFile();
    appendThree(file);
    const lines = fs.readFileSync(file, 'utf8').trim().split('\n');

    fs.writeFileSync(
      file,
      `${[lines[0], lines[1]!.replace('second', 'altered'), lines[2]].join('\n')}\n`,
    );
    expect(verifyFailureLog(file).problems).toContain(
      'record 3 does not chain to the previous record',
    );

    fs.writeFileSync(file, `${[lines[0], lines[2]].join('\n')}\n`);
    expect(verifyFailureLog(file).ok).toBe(false);

    fs.writeFileSync(file, `${[lines[1], lines[0], lines[2]].join('\n')}\n`);
    expect(verifyFailureLog(file).ok).toBe(false);
  });

  it('refuses to extend a broken log', () => {
    const file = logFile();
    appendThree(file);
    const lines = fs.readFileSync(file, 'utf8').trim().split('\n');
    fs.writeFileSync(file, `${[lines[0], lines[2]].join('\n')}\n`);
    expect(() =>
      appendFailureRecord(file, { workOrder: 'ea-h1', outcome: 'harness_failed', reason: 'x' }),
    ).toThrow(/not append-only/);
  });

  it('flags a truncated last line', () => {
    const file = logFile();
    appendThree(file);
    const text = fs.readFileSync(file, 'utf8');
    fs.writeFileSync(file, text.slice(0, -10));
    expect(verifyFailureLog(file).problems).toContain('the last line is incomplete');
  });

  it('rejects an unknown outcome kind', () => {
    expect(() =>
      appendFailureRecord(logFile(), {
        workOrder: 'ea-h1',
        outcome: 'skipped' as never,
        reason: 'x',
      }),
    ).toThrow(/unknown failure outcome/);
  });

  it('writes no secret value and no machine path', () => {
    const file = logFile();
    const secret = `value-${Math.random().toString(36).slice(2)}-for-test`;
    const previous = process.env.gemini;
    process.env.gemini = secret;
    try {
      appendFailureRecord(
        file,
        {
          workOrder: 'ea-h1',
          outcome: 'harness_failed',
          reason: `401 with key ${secret} reading /home/ubuntu/.gemini/settings.json`,
          detail: { cwd: '/agent/repos/w/sub', echoed: secret },
        },
        { now: fixedNow, redactor: redactor() },
      );
    } finally {
      if (previous === undefined) {
        delete process.env.gemini;
      } else {
        process.env.gemini = previous;
      }
    }
    const text = fs.readFileSync(file, 'utf8');
    expect(text).not.toContain(secret);
    expect(text).toContain('[redacted:gemini]');
    expect(scanPublicText(text)).toEqual([]);
    expect(readFailureLog(file)[0]!.detail).toEqual({
      cwd: '[workspace]/sub',
      echoed: '[redacted:gemini]',
    });
  });

  it('treats a missing log as empty and valid', () => {
    expect(verifyFailureLog(logFile())).toEqual({ ok: true, count: 0, problems: [] });
  });
});
