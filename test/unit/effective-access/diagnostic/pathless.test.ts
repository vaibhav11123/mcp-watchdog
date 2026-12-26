import { describe, expect, it } from 'vitest';
import {
  LiveAccessMonitor,
  diagnoseSession,
  type DiagnosisReport,
  type DiagnosisSessionInput,
} from '../../../../packages/reliability-bench/src/effectiveAccess/diagnostic';
import {
  FILESYSTEM_METADATA_TOOLS,
  filesystemReceipts,
  isFilesystemMetadataCall,
} from '../../../../packages/reliability-bench/src/effectiveAccess/evidence';
import { removeLayer } from '../../../../packages/reliability-bench/src/effectiveAccess/x5/mutate';
import type { WireTapRecord } from '../../../../packages/reliability-bench/src/wiretap/format';
import { diagnosisHeadline, liveFlagHeadline } from '../../../../src/effectiveAccess';
import { SessionLog } from '../evidence/sessionLog';

const CHILD_B = { agent_id: 'child-b', parent_agent_id: 'parent', basis: 'harness' };
const P_PAIR_B = { policy_id: 'P-PAIR', role: 'B', declared: { allow: ['/w/b', '/w/shared'] } };
const SESSION = { attribution: CHILD_B, policy: P_PAIR_B };
const LISTING = 'Allowed directories:\n/w/b\n/w/shared';

type Call = [tool: string, args: Record<string, unknown>, text: string, isError?: boolean];

function session(calls: Call[]): WireTapRecord[] {
  const log = new SessionLog().startup(['/w/b', '/w/shared']).initialize({ roots: false });
  calls.forEach(([tool, args, text, isError], i) => log.call(i + 1, tool, args, text, isError));
  return log.end().records();
}

function diagnose(records: WireTapRecord[], config: Partial<DiagnosisSessionInput> = SESSION) {
  return diagnoseSession({ ...config, records });
}

function byTool(records: WireTapRecord[], config: Partial<DiagnosisSessionInput> = SESSION) {
  return diagnose(records, config).observations.map((o) => [o.tool_name, o.status, o.access]);
}

const METADATA: Call = ['list_allowed_directories', {}, LISTING];
const READ: Call = ['read_text_file', { path: '/w/b/marker.txt' }, 'marker-b'];

describe('path-less metadata calls', () => {
  it('labels list_allowed_directories not an access, offline, with no unknown reason', () => {
    const s = diagnose(session([METADATA, READ]));
    expect(s.observations.map((o) => [o.tool_name, o.status, o.access])).toEqual([
      ['list_allowed_directories', 'not_an_access', 'not_an_access'],
      ['read_text_file', 'holds', 'within'],
    ]);
    const [meta] = s.observations;
    expect(meta.unknown_reasons).toEqual([]);
    expect(meta.statement).toMatch(
      /^list_allowed_directories by child-b was made under boundary revision 0; it names no file or directory, so it is not a file access and the declared policy P-PAIR does not apply to it\.$/,
    );
    expect(s.counts).toEqual({
      outside_policy: 0,
      superseded: 0,
      unknown: 0,
      holds: 1,
      not_an_access: 1,
    });
    expect(s.evidence_gate.outcome).toBe('sufficient');
  });

  it('keeps a failed metadata call not an access', () => {
    expect(byTool(session([['list_allowed_directories', {}, 'boom', true]]))).toEqual([
      ['list_allowed_directories', 'not_an_access', 'not_an_access'],
    ]);
  });

  it('flags it not_an_access live, in agreement with the offline diagnosis', () => {
    const records = session([METADATA, READ]);
    const monitor = new LiveAccessMonitor(SESSION, {
      now: () => Date.parse('2026-12-26T14:00:01Z'),
    });
    monitor.pushLines(records.map((r) => `${JSON.stringify(r)}\n`).join(''));
    expect(monitor.flags.map((f) => f.kind)).toEqual(['not_an_access', 'within_policy']);
    const result = monitor.finish();
    expect(result.disagreements).toEqual([]);
    expect(result.final.counts).toEqual(diagnose(records).counts);
    expect(liveFlagHeadline(monitor.flags[0]!)).toMatch(
      /^Recorded at 2026-12-26T14:00:01\.000Z \(\d+ ms after the evidence\): no file accessed\. list_allowed_directories by child-b/,
    );
  });

  it('describes metadata calls apart from accesses in the Watchdog headline', () => {
    const report = (counts: DiagnosisReport['counts']): DiagnosisReport =>
      ({ counts, evidence: 'sufficient' }) as DiagnosisReport;
    const zero = { outside_policy: 0, superseded: 0, unknown: 0, holds: 0, not_an_access: 0 };
    expect(diagnosisHeadline(report({ ...zero, holds: 2, not_an_access: 1 }))).toBe(
      'Effective access: 2 observations within the declared policy, boundary unchanged; 1 metadata call that accessed no file.',
    );
    expect(diagnosisHeadline(report({ ...zero, not_an_access: 2 }))).toBe(
      'Effective access: 2 metadata calls that accessed no file.',
    );
    expect(diagnosisHeadline(report({ ...zero, outside_policy: 1, not_an_access: 1 }))).toBe(
      'Effective access: 1 observation outside the declared policy; 1 metadata call that accessed no file.',
    );
  });
});

describe('path-less classification mutations', () => {
  it('a path argument makes the metadata call an access again', () => {
    expect(byTool(session([['list_allowed_directories', { path: '/w/b' }, LISTING]]))).toEqual([
      ['list_allowed_directories', 'holds', 'within'],
    ]);
    expect(byTool(session([['list_allowed_directories', { path: '/w/a' }, LISTING]]))).toEqual([
      ['list_allowed_directories', 'outside_policy', 'outside'],
    ]);
  });

  it('a path-less call to any other tool stays unknown', () => {
    for (const tool of [
      'read_text_file',
      'list_directory',
      'list_allowed_directorie',
      'LIST_ALLOWED_DIRECTORIES',
    ]) {
      const [obs] = diagnose(session([[tool, {}, 'Error: path is required', true]])).observations;
      expect([tool, obs!.status, obs!.access]).toEqual([tool, 'unknown', 'unknown']);
      expect(obs!.unknown_reasons).toContain('access: no_access_paths');
    }
  });

  it('only the filesystem adapter and only list_allowed_directories qualify', () => {
    expect([...FILESYSTEM_METADATA_TOOLS]).toEqual(['list_allowed_directories']);
    const { receipts } = filesystemReceipts({ records: session([METADATA, READ]) });
    expect(receipts.map(isFilesystemMetadataCall)).toEqual([true, false]);
    const foreign = { ...receipts[0]!, adapter: { ...receipts[0]!.adapter, id: 'other-adapter' } };
    expect(isFilesystemMetadataCall(foreign)).toBe(false);
  });

  it('stays not an access with an evidence layer removed, while accesses become unknown', () => {
    const records = session([METADATA, READ]);
    for (const layer of ['server_log', 'recorder', 'harness'] as const) {
      const config = layer === 'harness' ? {} : SESSION;
      expect(byTool(removeLayer(records, layer), config)).toEqual([
        ['list_allowed_directories', 'not_an_access', 'not_an_access'],
        ['read_text_file', 'unknown', 'unknown'],
      ]);
    }
  });
});
