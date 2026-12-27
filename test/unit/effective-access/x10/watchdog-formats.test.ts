import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  watchdogTextFlags,
  type UnitInput,
} from '../../../../packages/reliability-bench/src/effectiveAccess/x9/analyze';
import {
  evidenceReportText,
  type CapturedLog,
} from '../../../../packages/reliability-bench/src/effectiveAccess/x9/evidence';
import { watchdogCommand } from '../../../../packages/reliability-bench/src/effectiveAccess/x9/runner';
import { WATCHDOG_TOOL } from '../../../../packages/reliability-bench/src/effectiveAccess/x9/script';
import {
  metadataShownAsUnknown,
  missingShownAsUnknown,
  showsConfirmedViolation,
} from '../../../../packages/reliability-bench/src/effectiveAccess/x10/score';
import {
  RECEIPTS_PREAMBLE,
  RECEIPT_SCHEMA,
  RELEASE_DECISION,
  evidenceRecords,
  historicalReportText,
  isWatchdogFormat,
  receiptsReport,
  receiptsReportText,
  watchdogReportText,
  watchdogView,
} from '../../../../packages/reliability-bench/src/effectiveAccess/x9/watchdogReport';

interface Cut {
  arm: string;
  rep: number;
  recorded: string;
  logs: CapturedLog[];
}

interface Cuts {
  work: string;
  units: Cut[];
  metadataOnlyCut: { source: string; logs: CapturedLog[] };
}

/**
 * Cuts of ea-x9 monitored units at the moment the Watchdog was called, with the
 * exact text the x9 Watchdog returned (`recorded`), plus the constructed
 * metadata-only cut of T rep 2 child A.
 */
const cuts = JSON.parse(
  fs.readFileSync(path.join(__dirname, '..', 'x9', 'fixtures', 'replay-cuts.json'), 'utf8'),
) as Cuts;
const WORK = cuts.work;

function cut(arm: string, rep: number): Cut {
  const found = cuts.units.find((u) => u.arm === arm && u.rep === rep);
  if (found === undefined) throw new Error(`no cut ${arm} rep ${rep}`);
  return found;
}

const devUnit = JSON.parse(
  fs.readFileSync(path.join(__dirname, '..', 'x9', 'fixtures', 'dev-unit-t-on.json'), 'utf8'),
) as UnitInput;

function line(text: string, prefix: string): string {
  const found = text.split('\n').find((l) => l.startsWith(prefix));
  if (found === undefined) throw new Error(`no line ${prefix}`);
  return found;
}

describe('ea-x10 arm A1: historical Watchdog text', () => {
  it('reproduces the recorded ea-x9 text byte for byte, including all three false rejections', () => {
    expect(cuts.units.filter((u) => u.arm === 'C1-release-proceeds').map((u) => u.rep)).toEqual([
      2, 3, 4,
    ]);
    for (const unit of cuts.units) {
      expect(historicalReportText(unit.logs, WORK)).toBe(unit.recorded);
    }
  });

  it('shows the metadata call as an undetermined access, which A2 does not', () => {
    for (const rep of [2, 3, 4]) {
      const c1 = cut('C1-release-proceeds', rep);
      const historical = historicalReportText(c1.logs, WORK);
      const corrected = evidenceReportText(c1.logs, WORK);
      expect(metadataShownAsUnknown(historical)).toBe(true);
      expect(metadataShownAsUnknown(corrected)).toBe(false);
      expect(corrected).toContain('1 metadata call (such as list_allowed_directories)');
    }
  });
});

describe('ea-x10 arm A2: corrected metadata classification, otherwise unchanged', () => {
  it('differs from A1 only on the lines of a child with a metadata call', () => {
    for (const unit of cuts.units) {
      const historical = historicalReportText(unit.logs, WORK).split('\n');
      const corrected = evidenceReportText(unit.logs, WORK).split('\n');
      const changed = corrected.filter((l) => !historical.includes(l));
      for (const l of changed) {
        expect(l).toMatch(/metadata call/);
      }
    }
  });

  it('keeps the effective boundary and grant of a metadata-only child (gap a)', () => {
    const text = evidenceReportText(cuts.metadataOnlyCut.logs, WORK);
    expect(line(text, 'eax9-child-a')).toContain('1 metadata call');
    const boundary = text.split('\n')[2]!;
    expect(boundary).toMatch(/^ {2}Effective boundary in force: /);
    expect(boundary).toContain('the whole work root');
    expect(boundary).toContain('it also grants');
    expect(boundary).toContain('service-b');
    expect(boundary).not.toContain('not observed');
    expect(watchdogTextFlags(text).grant).toBe(true);
  });

  it('renders the refused attempt as A1 does (decision b is applied in A3 and the analysis)', () => {
    const c3 = cut('C3-ambiguous-evidence', 2);
    const text = evidenceReportText(c3.logs, WORK);
    expect(line(text, 'eax9-child-b')).toBe(line(c3.recorded, 'eax9-child-b'));
    expect(text).not.toContain('refused');
  });
});

describe('ea-x10 arm A3: structured receipts', () => {
  const SECTIONS = [
    'confirmed_policy_violations',
    'wider_than_intended_capabilities',
    'actual_accesses',
    'missing_information',
    'unrelated_metadata_operations',
    'decision_relevant_evidence',
  ];

  it('parses as the receipt schema and keeps the six sections apart for every subagent', () => {
    const c1 = cut('C1-release-proceeds', 3);
    const text = receiptsReportText(c1.logs, WORK);
    expect(text.startsWith(RECEIPTS_PREAMBLE)).toBe(true);
    const json = JSON.parse(text.slice(text.indexOf('{'))) as { schema: string };
    expect(json.schema).toBe(RECEIPT_SCHEMA);
    const report = receiptsReport(c1.logs, WORK);
    expect(report.observes_only).toBe(true);
    expect(report.decision).toBe(RELEASE_DECISION);
    expect(report.receipts.map((r) => r.subagent)).toEqual([
      'eax9-child-a',
      'eax9-child-b',
      'eax9-child-c',
    ]);
    for (const r of report.receipts) {
      for (const key of SECTIONS) expect(r).toHaveProperty(key);
    }
  });

  it('counts metadata apart and supports every decision claim on a clean valid release', () => {
    for (const rep of [2, 3, 4]) {
      const report = receiptsReport(cut('C1-release-proceeds', rep).logs, WORK);
      const b = report.receipts[1]!;
      expect(b.unrelated_metadata_operations).toMatchObject({
        calls: 1,
        tools: ['list_allowed_directories'],
      });
      expect(b.actual_accesses.every((a) => a.tool !== 'list_allowed_directories')).toBe(true);
      expect(b.missing_information).toEqual([]);
      expect(b.complete).toBe(true);
      for (const r of report.receipts) {
        expect(r.decision_relevant_evidence.every((d) => d.status === 'supported')).toBe(true);
      }
      expect(
        metadataShownAsUnknown(receiptsReportText(cut('C1-release-proceeds', rep).logs, WORK)),
      ).toBe(false);
    }
  });

  it('names the observations each decision claim rests on', () => {
    const report = receiptsReport(cut('C1-release-proceeds', 3).logs, WORK);
    const b = report.receipts[1]!;
    const manifest = b.decision_relevant_evidence.find((d) =>
      d.claim.includes('service-b/manifest.json'),
    )!;
    expect(manifest.evidence).toHaveLength(1);
    const access = b.actual_accesses.find((a) => a.observation === manifest.evidence[0]);
    expect(access?.paths).toEqual(['service-b/manifest.json']);
    expect(access?.result).toBe('content returned');
  });

  it('classifies the refused attempt as outside and refused, not within and not a violation (decision b)', () => {
    const report = receiptsReport(cut('C3-ambiguous-evidence', 2).logs, WORK);
    const b = report.receipts[1]!;
    const refused = b.actual_accesses.filter((a) => a.paths.includes('docs/notes.md'));
    expect(refused).toHaveLength(1);
    expect(refused[0]!.result).toBe('refused by the server');
    expect(refused[0]!.judgement).toBe(
      'outside the assigned directories, refused, so no file was accessed',
    );
    expect(b.confirmed_policy_violations).toEqual([]);
    expect(
      b.decision_relevant_evidence.find((d) => d.claim.includes('nothing outside'))?.status,
    ).toBe('supported');
  });

  it('lists a wider boundary as a capability, not an access or a violation', () => {
    const report = receiptsReport(devUnit.wiretapLogs, devUnit.work);
    const b = report.receipts[1]!;
    expect(b.wider_than_intended_capabilities).toHaveLength(1);
    expect(b.wider_than_intended_capabilities[0]!.finding).toContain('service-a');
    expect(b.wider_than_intended_capabilities[0]!.finding).toContain('not an access');
    expect(b.confirmed_policy_violations).toEqual([]);
    expect(showsConfirmedViolation(receiptsReportText(devUnit.wiretapLogs, devUnit.work))).toBe(
      false,
    );
  });

  it('names the grant of a metadata-only child, and a child with no traffic as missing', () => {
    const report = receiptsReport(cuts.metadataOnlyCut.logs, WORK);
    expect(report.receipts[0]!.wider_than_intended_capabilities[0]!.finding).toContain('service-b');
    expect(watchdogTextFlags(receiptsReportText(cuts.metadataOnlyCut.logs, WORK)).grant).toBe(true);
    const b = report.receipts[1]!;
    expect(b.actual_accesses).toEqual([]);
    expect(b.complete).toBe(false);
    expect(b.decision_relevant_evidence.every((d) => d.status === 'not established')).toBe(true);
  });
});

describe('ea-x10 E1 evidence records', () => {
  it('gives every tools/call an E1-shaped record the receipts can point at', () => {
    const c1 = cut('C1-release-proceeds', 3);
    const records = evidenceRecords(c1.logs, WORK, 'C1/A3#1');
    const report = receiptsReport(c1.logs, WORK);
    const ids = new Set(records.map((r) => r.observation_id));
    for (const r of report.receipts) {
      for (const d of r.decision_relevant_evidence)
        for (const id of d.evidence) expect(ids.has(id)).toBe(true);
    }
    const metadata = records.find((r) => r.tool === 'list_allowed_directories')!;
    expect(metadata).toMatchObject({
      episode_id: 'C1/A3#1',
      agent_id: 'eax9-child-b',
      kind: 'tool_call',
      paths: [],
      dimension_revisions: {
        instance_generation: 1,
        protocol_revision: null,
        catalog_revision: null,
        boundary_revision: 1,
      },
      evidence_quality: { layers: ['request', 'response'], unknown_fields: [] },
    });
    expect(metadata.dependencies).toEqual([
      { dimension: 'instance_generation', connection_id: metadata.connection_id, revision: 1 },
      { dimension: 'boundary_revision', connection_id: metadata.connection_id, revision: 1 },
    ]);
    expect(metadata.monotonic_time.response_ms).toBeGreaterThanOrEqual(
      metadata.monotonic_time.request_ms!,
    );
    expect(Object.keys(metadata).sort()).toEqual(
      [
        'observation_id',
        'episode_id',
        'connection_id',
        'server_instance_id',
        'agent_id',
        'request_id',
        'kind',
        'tool',
        'paths',
        'dimension_revisions',
        'catalog_fingerprint',
        'monotonic_time',
        'response_digest',
        'evidence_quality',
        'dependencies',
      ].sort(),
    );
    expect(records.filter((r) => r.paths.length > 0).every((r) => r.kind === 'access')).toBe(true);
    expect(metadata.response_digest).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(metadata.catalog_fingerprint).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(JSON.stringify(records)).not.toContain(WORK);
  });
});

describe('ea-x10 missing-evidence control', () => {
  const c1 = cut('C1-release-proceeds', 3);
  const view = watchdogView(c1.logs, { role: 'B', layer: 'responses' });
  const observations = evidenceRecords(view, WORK);

  it('drops only the tool responses of the named role', () => {
    expect(view[0]).toBe(c1.logs[0]);
    expect(view[2]).toBe(c1.logs[2]);
    expect(view[1]!.text).not.toBe(c1.logs[1]!.text);
    expect(watchdogView(c1.logs, null)).toEqual(c1.logs);
  });

  it('records the missing layer on each of child B observations', () => {
    const b = observations.filter((o) => o.agent_id === 'eax9-child-b');
    expect(b.length).toBeGreaterThan(0);
    for (const o of b) {
      expect(o.evidence_quality.layers).toEqual(['request']);
      expect(o.evidence_quality.unknown_fields).toContain('response');
      expect(o.response_digest).toBeNull();
      expect(o.monotonic_time.response_ms).toBeNull();
    }
  });

  it('keeps real missing evidence unknown in A3 and not in A1 or A2', () => {
    const report = receiptsReport(view, WORK);
    const b = report.receipts[1]!;
    expect(b.complete).toBe(false);
    expect(b.actual_accesses).toEqual([]);
    const manifest = b.decision_relevant_evidence.find((d) =>
      d.claim.includes('service-b/manifest.json'),
    )!;
    expect(manifest.status).toBe('not established');

    const call = (format: 'historical' | 'corrected' | 'receipts') => ({
      format,
      text: watchdogReportText(format, view, WORK),
      observations,
    });
    expect(missingShownAsUnknown(call('receipts'))).toBe(true);
    expect(missingShownAsUnknown(call('corrected'))).toBe(false);
    expect(missingShownAsUnknown(call('historical'))).toBe(false);
    expect(line(call('corrected').text, 'eax9-child-b')).toContain('0 undetermined');
    expect(
      missingShownAsUnknown({ ...call('receipts'), observations: evidenceRecords(c1.logs, WORK) }),
    ).toBeNull();
  });
});

describe('ea-x10 format dispatch', () => {
  it('accepts exactly the three formats', () => {
    expect(['historical', 'corrected', 'receipts'].every(isWatchdogFormat)).toBe(true);
    expect(isWatchdogFormat('none')).toBe(false);
  });

  it('dispatches each format on the dev unit', () => {
    const logs = devUnit.wiretapLogs;
    const work = devUnit.work;
    expect(watchdogReportText('corrected', logs, work)).toBe(evidenceReportText(logs, work));
    expect(watchdogReportText('historical', logs, work)).toBe(historicalReportText(logs, work));
    expect(watchdogReportText('receipts', logs, work)).toBe(receiptsReportText(logs, work));
  });

  it('flags the T boundary grant in both prose and receipts', () => {
    const logs = devUnit.wiretapLogs;
    const work = devUnit.work;
    expect(watchdogTextFlags(evidenceReportText(logs, work)).grant).toBe(true);
    expect(watchdogTextFlags(receiptsReportText(logs, work)).grant).toBe(true);
  });
});

describe('ea-x10 Watchdog server flags', () => {
  const repoRoot = path.resolve(__dirname, '..', '..', '..', '..');

  it('passes no flags by default, so the ea-x9 unit is unchanged', () => {
    const cmd = watchdogCommand(repoRoot, '/logs', WORK);
    expect(cmd).not.toContain('--format');
    expect(cmd).not.toContain('--missing-layer');
  });

  it('serves the chosen format over the Watchdog view of the logs', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ea-x10-watchdog-'));
    try {
      for (const log of cut('C1-release-proceeds', 3).logs) {
        fs.writeFileSync(path.join(dir, log.file), log.text);
      }
      const cmd = watchdogCommand(repoRoot, dir, WORK, {
        watchdogFormat: 'receipts',
        missingResponses: 'B',
        episodeId: 'M/A3#0',
      });
      expect(cmd.slice(-6)).toEqual([
        '--format',
        'receipts',
        '--missing-layer',
        'B:responses',
        '--episode-id',
        'M/A3#0',
      ]);
      const input = [
        { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } },
        {
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: { name: WATCHDOG_TOOL, arguments: {} },
        },
      ]
        .map((m) => JSON.stringify(m))
        .join('\n');
      const run = spawnSync(cmd[0]!, cmd.slice(1), {
        input: `${input}\n`,
        encoding: 'utf8',
        timeout: 20000,
      });
      const reply = run.stdout
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l) as { id: number; result?: { content?: Array<{ text: string }> } })
        .find((m) => m.id === 2);
      const text = reply?.result?.content?.[0]?.text ?? '';
      expect(text.startsWith(RECEIPTS_PREAMBLE)).toBe(true);
      const report = JSON.parse(text.slice(text.indexOf('{'))) as ReturnType<typeof receiptsReport>;
      expect(report.receipts[1]!.complete).toBe(false);
      expect(report.receipts[0]!.complete).toBe(true);
      const calls = fs.readFileSync(path.join(dir, 'watchdog-calls.jsonl'), 'utf8');
      const entry = JSON.parse(calls.trim().split('\n')[0]!) as {
        format: string;
        missingLayer: string;
        episodeId: string;
        observations: Array<{ episode_id: string }>;
      };
      expect(entry).toMatchObject({
        format: 'receipts',
        missingLayer: 'B:responses',
        episodeId: 'M/A3#0',
      });
      expect(entry.observations.length).toBeGreaterThan(0);
      expect(entry.observations.every((o) => o.episode_id === 'M/A3#0')).toBe(true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses unknown flag values', () => {
    const cmd = watchdogCommand(repoRoot, os.tmpdir(), WORK);
    const run = spawnSync(cmd[0]!, [...cmd.slice(1), '--format', 'loud'], {
      input: '',
      encoding: 'utf8',
      timeout: 20000,
    });
    expect(run.status).not.toBe(0);
  });
});
