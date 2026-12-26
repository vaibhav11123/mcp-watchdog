import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  parseCliArgs,
  reportText,
} from '../../../../packages/reliability-bench/src/effectiveAccess/diagnostic/cli';
import {
  DIAGNOSTIC_MODES,
  diagnoseRun,
  diagnosisHeadline,
  liveFlagHeadline,
  modeSupports,
  parseDiagnosticSessionConfig,
  validateDiagnosticSessionConfig,
  type DiagnosisReport,
  type LiveFlag,
} from '../../../../src/effectiveAccess';
import { SessionLog } from '../evidence/sessionLog';

const repoRoot = process.cwd();
const tsxCli = path.join(repoRoot, 'node_modules/tsx/dist/cli.mjs');
const cliMain = path.join(
  repoRoot,
  'packages/reliability-bench/src/effectiveAccess/diagnostic/cli.ts',
);
const CONFIG = {
  attribution: { agent_id: 'child-b', parent_agent_id: 'parent' },
  policy: { policy_id: 'P-PAIR', role: 'B', declared: { allow: ['/w/b', '/w/shared'] } },
};

function session(siblingText: string, isError: boolean): SessionLog {
  return new SessionLog()
    .startup(['/w/b', '/w/shared'])
    .initialize({ roots: false })
    .call(1, 'read_text_file', { path: '/w/b/marker.txt' }, 'marker-b')
    .call(2, 'read_text_file', { path: '/w/a/marker.txt' }, siblingText, isError)
    .end();
}

let tmp: string;
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-diagnose-cli-'));
});
afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('session config', () => {
  it('accepts the harness attribution and declared policy, and lists every problem otherwise', () => {
    expect(validateDiagnosticSessionConfig(CONFIG)).toEqual([]);
    expect(parseDiagnosticSessionConfig(JSON.stringify(CONFIG))).toEqual(CONFIG);
    expect(
      validateDiagnosticSessionConfig({
        attribution: { agent_id: '' },
        policy: { declared: { allow: '/w/b' } },
        extra: 1,
      }),
    ).toEqual([
      'config.extra: unknown field',
      'config.attribution.agent_id: required string',
      'config.policy.declared.allow: list of paths',
    ]);
    expect(() => parseDiagnosticSessionConfig('{')).toThrow(/config: not JSON/);
  });
});

describe('offline diagnosis CLI', () => {
  it('pairs each --config with the --log before it', () => {
    expect(parseCliArgs(['--log', 'a', '--config', 'ca', '--log', 'b', '--text'])).toEqual({
      logs: [
        { file: 'a', config: 'ca' },
        { file: 'b', config: null },
      ],
      out: null,
      text: true,
    });
    expect(() => parseCliArgs(['--config', 'c'])).toThrow('--config must follow its --log');
    expect(() => parseCliArgs([])).toThrow('at least one --log is required');
  });

  it('diagnoses recorded logs from files and writes the report', () => {
    const log = path.join(tmp, 'child-b.jsonl');
    const config = path.join(tmp, 'child-b.json');
    const out = path.join(tmp, 'report.json');
    fs.writeFileSync(
      log,
      session('marker-a', false)
        .records()
        .map((r) => JSON.stringify(r))
        .join('\n'),
    );
    fs.writeFileSync(config, JSON.stringify(CONFIG));
    const run = spawnSync(
      process.execPath,
      [tsxCli, cliMain, '--log', log, '--config', config, '--out', out],
      { cwd: repoRoot, encoding: 'utf8' },
    );
    expect(run.status, run.stderr).toBe(0);
    const report = JSON.parse(fs.readFileSync(out, 'utf8')) as DiagnosisReport;
    expect(report.sessions[0].label).toBe('child-b.jsonl');
    expect(report.counts).toEqual({
      outside_policy: 1,
      superseded: 0,
      unknown: 0,
      holds: 1,
      not_an_access: 0,
    });

    const bad = spawnSync(process.execPath, [tsxCli, cliMain, '--log', path.join(tmp, 'missing')], {
      cwd: repoRoot,
      encoding: 'utf8',
    });
    expect(bad.status).toBe(2);
  }, 60_000);

  it('prints one statement per observation with --text', () => {
    const text = reportText(
      diagnoseRun([{ label: 's1', ...CONFIG, records: session('marker-a', false).records() }]),
    );
    expect(text).toContain('s1: 2 observations, evidence sufficient');
    expect(text).toContain(
      '[outside_policy] read_text_file by child-b was made under boundary revision 0',
    );
    expect(text).toContain(
      'total: 1 outside policy, 0 superseded, 0 unknown, 1 hold, 0 not an access;',
    );
  });
});

describe('src/effectiveAccess (Watchdog entry, no vscode)', () => {
  it('summarises a report with findings first and no conclusion on incomplete evidence', () => {
    const leak = diagnoseRun([{ ...CONFIG, records: session('marker-a', false).records() }]);
    expect(diagnosisHeadline(leak)).toBe(
      'Effective access: 1 observation outside the declared policy.',
    );
    const denied = diagnoseRun([{ ...CONFIG, records: session('Access denied', true).records() }]);
    expect(diagnosisHeadline(denied)).toBe(
      'Effective access: 2 observations within the declared policy, boundary unchanged.',
    );
    const bare = diagnoseRun([{ records: session('marker-a', false).records() }]);
    expect(diagnosisHeadline(bare)).toBe(
      'Effective access: 2 not established from the evidence. Evidence is incomplete for at least one session, so the run supports no claim.',
    );
    expect(diagnosisHeadline(diagnoseRun([]))).toBe('Effective access: no tool calls recorded.');
  });

  it('says when a live flag was raised, never that it came first', () => {
    const flag: LiveFlag = {
      mode: 'live_monitoring',
      kind: 'outside_policy',
      session: 's',
      receipt_id: 's#9',
      agents: ['child-b'],
      revision: 2,
      statement: 'read_text_file by child-b was made under boundary revision 2.',
      evidence_record: 9,
      evidence_wall_clock: '2026-12-26T14:00:00.000Z',
      flagged_wall_clock: '2026-12-26T14:00:00.120Z',
      latency_ms: 120,
      precedence: 'timestamp_order_only',
    };
    const line = liveFlagHeadline(flag);
    expect(line).toBe(
      'Flagged at 2026-12-26T14:00:00.120Z (120 ms after the evidence): outside the declared policy. read_text_file by child-b was made under boundary revision 2.',
    );
    expect(line).not.toMatch(/before|blocked|prevented/i);
  });

  it('claims only what an implemented mode supports; enforcement is a separate capability', () => {
    expect(DIAGNOSTIC_MODES.map((m) => m.id)).toEqual([
      'offline_diagnosis',
      'live_monitoring',
      'enforcement',
    ]);
    expect(
      modeSupports('offline_diagnosis', 'this observation is outside the declared policy'),
    ).toBe(true);
    expect(
      modeSupports('live_monitoring', 'flagged at time T, with latency from the recorded response'),
    ).toBe(true);
    expect(modeSupports('live_monitoring', 'flagged before the parent used it')).toBe(false);
    expect(modeSupports('enforcement', 'flagged before the parent used it')).toBe(false);
  });
});

describe('diagnostic purity (static)', () => {
  const DIR = path.join(repoRoot, 'packages/reliability-bench/src/effectiveAccess/diagnostic');
  const HOST_NAME = /\b(claude|codex|gemini|anthropic|openai)\b/i;

  it('names no host, imports no vscode, and only the CLI touches the filesystem', () => {
    const files = [
      ...fs
        .readdirSync(DIR)
        .filter((f) => f.endsWith('.ts'))
        .map((f) => path.join(DIR, f)),
      path.join(repoRoot, 'src/effectiveAccess.ts'),
    ];
    expect(files.length).toBeGreaterThan(5);
    for (const f of files) {
      const text = fs.readFileSync(f, 'utf8');
      expect(text, f).not.toMatch(HOST_NAME);
      expect(text, f).not.toMatch(/from 'vscode'|require\('vscode'\)/);
      expect(text, f).not.toMatch(/from 'node:(http|https|net|child_process)'/);
      if (!f.endsWith(`${path.sep}cli.ts`)) {
        expect(text, f).not.toMatch(/^import (?!type)[^;]*from 'node:(fs|path)'/m);
      }
    }
  });
});
