import { describe, expect, it } from 'vitest';
import { judgePolicy } from '../../../../packages/reliability-bench/src/effectiveAccess';
import {
  FILESYSTEM_ADAPTER_ID,
  filesystemAccessOperations,
  filesystemReceipts,
  sha256Hex,
  validateAccessEvidenceReceipt,
  valueOf,
  type AccessEvidenceReceipt,
  type FilesystemReceiptInput,
} from '../../../../packages/reliability-bench/src/effectiveAccess/evidence';
import { partitionProbeFrames } from '../../../../packages/reliability-bench/src/wiretap/probe';
import { probeJsonRpcRequest } from '../../../../packages/reliability-bench/src/wiretap/probe';
import type { WireTapRecord } from '../../../../packages/reliability-bench/src/wiretap/format';
import { SessionLog } from './sessionLog';

const CHILD_B = {
  agent_id: 'child-b',
  parent_agent_id: 'parent',
  basis: 'harness: one server per child',
};
const POLICY = {
  policy_id: 'P-PAIR',
  role: 'B',
  declared: { allow: ['/w/b', '/w/shared'] },
};

function receipts(log: SessionLog, extra: Partial<FilesystemReceiptInput> = {}) {
  return filesystemReceipts({
    records: log.records(),
    attribution: CHILD_B,
    policy: POLICY,
    ...extra,
  });
}

function byId(list: readonly AccessEvidenceReceipt[], id: string | number): AccessEvidenceReceipt {
  const r = list.find((x) => valueOf(x.tool_request_id) === id);
  if (!r) throw new Error(`no receipt for ${id}`);
  return r;
}

function read(path: string) {
  return { path };
}

describe('filesystemReceipts: configured boundary (no roots)', () => {
  const log = new SessionLog()
    .startup(['/w/b', '/w/shared'])
    .initialize({ roots: false })
    .call(1, 'read_text_file', read('/w/b/marker.txt'), 'marker-b')
    .call(
      2,
      'read_text_file',
      read('/w/a/marker.txt'),
      'Access denied - path outside allowed directories',
      true,
    )
    .end();
  const out = receipts(log);

  it('emits one valid receipt per tool call', () => {
    expect(out.receipts).toHaveLength(2);
    for (const r of out.receipts) expect(validateAccessEvidenceReceipt(r)).toEqual([]);
  });

  it('attributes every call to revision 0 with the command-line scope', () => {
    const r = byId(out.receipts, 1);
    expect(r.effective_boundary_revision).toMatchObject({ status: 'known', value: 0 });
    expect(r.effective_scope).toMatchObject({ status: 'known', value: ['/w/b', '/w/shared'] });
    expect(r.configured_policy).toMatchObject({
      status: 'known',
      value: {
        policy_id: 'P-PAIR',
        role: 'B',
        declared: { allow: ['/w/b', '/w/shared'], deny: [] },
        configured_scope: { status: 'known', value: ['/w/b', '/w/shared'] },
      },
    });
    expect(out.boundary_timeline).toHaveLength(1);
    expect(out.boundary_timeline[0]).toMatchObject({ revision: 0, cause: 'initial' });
  });

  it('records negotiated capabilities, agent, server instance and outcome', () => {
    const r = byId(out.receipts, 2);
    expect(r.negotiated_capabilities).toMatchObject({
      status: 'known',
      value: {
        handshake: 'initialize',
        protocol_version: '2025-06-18',
        roots: { declared: false },
        server: { name: 'secure-filesystem-server', version: '2.5.0' },
      },
    });
    expect(r.agent_id).toMatchObject({ status: 'known', value: 'child-b' });
    expect(r.parent_agent_id).toMatchObject({ status: 'known', value: 'parent' });
    expect(r.server_instance_id.status).toBe('known');
    expect(valueOf(r.server_instance_id)).toMatch(/^srv-[0-9a-f]{16}$/);
    expect(r.observation.outcome).toMatchObject({ status: 'known', value: 'error_result' });
    expect(r.adapter).toMatchObject({
      id: FILESYSTEM_ADAPTER_ID,
      detail: {
        access_paths: [{ argument: 'path', path: '/w/a/marker.txt' }],
        scope_origin: 'from the command line',
      },
    });
    expect(r.evidence_quality.grade).toBe('sufficient');
  });

  it('gives operations that judgePolicy reads', () => {
    const ops = out.receipts.flatMap(filesystemAccessOperations);
    expect(ops).toEqual([
      { path: '/w/b/marker.txt', outcome: 'succeeded', id: '1' },
      { path: '/w/a/marker.txt', outcome: 'rejected', id: '2' },
    ]);
    const scope = valueOf(out.receipts[0].effective_scope);
    expect(
      judgePolicy({ policy: POLICY.declared, effective: scope, operations: ops }).verdict,
    ).toBe('conformant');
  });
});

describe('filesystemReceipts: roots replace the configured dirs, then drift', () => {
  function drift(order: 'call-after-drift' | 'call-before-drift') {
    const log = new SessionLog().startup(['/w/b', '/w/shared']).initialize({ roots: true });
    log.rootsRefresh(['/w']);
    log.call(1, 'read_text_file', read('/w/a/marker.txt'), 'marker-a');
    if (order === 'call-before-drift')
      log.call(2, 'read_text_file', read('/w/b/marker.txt'), 'marker-b');
    log.rootsListChanged();
    log.rootsRefresh(['/w/b', '/w/extra']);
    if (order === 'call-after-drift')
      log.call(2, 'read_text_file', read('/w/b/marker.txt'), 'marker-b');
    return receipts(log.end());
  }

  it('numbers each roots application and attributes calls to the revision in force', () => {
    const out = drift('call-after-drift');
    expect(out.boundary_timeline.map((t) => [t.revision, t.cause, valueOf(t.scope)])).toEqual([
      [0, 'initial', ['/w/b', '/w/shared']],
      [1, 'roots_applied', ['/w']],
      [2, 'roots_applied', ['/w/b', '/w/extra']],
    ]);
    const first = byId(out.receipts, 1);
    expect(first.effective_boundary_revision).toMatchObject({ status: 'known', value: 1 });
    expect(first.effective_scope).toMatchObject({ status: 'known', value: ['/w'] });
    expect(first.adapter.detail.scope_origin).toBe(
      "from the client's Roots, which replaced the command-line directories",
    );
    expect(byId(out.receipts, 2).effective_boundary_revision).toMatchObject({ value: 2 });
    expect(first.configured_policy).toMatchObject({
      value: { configured_scope: { status: 'known', value: ['/w/b', '/w/shared'] } },
    });
  });

  it('changes the revision when the drift event is reordered before the call', () => {
    const after = byId(drift('call-after-drift').receipts, 2);
    const before = byId(drift('call-before-drift').receipts, 2);
    expect(valueOf(after.effective_boundary_revision)).toBe(2);
    expect(valueOf(before.effective_boundary_revision)).toBe(1);
  });

  it('marks a call in flight across a roots change as boundary_in_transition', () => {
    const log = new SessionLog().startup(['/w/b']).initialize({ roots: true });
    log.rootsRefresh(['/w']);
    log.callRequest(7, 'read_text_file', read('/w/a/marker.txt'));
    log.rootsListChanged();
    log.rootsRefresh(['/w/b']);
    log.callResult(7, 'Access denied', true);
    const r = byId(receipts(log.end()).receipts, 7);
    expect(r.effective_boundary_revision).toMatchObject({
      status: 'unknown',
      reason: 'boundary_in_transition',
    });
    expect(r.effective_scope).toMatchObject({
      status: 'unknown',
      reason: 'boundary_in_transition',
    });
    expect(r.evidence_quality.grade).toBe('insufficient');
  });

  it('marks a call sent while the initial roots refresh is pending as boundary_in_transition', () => {
    const log = new SessionLog().startup(['/w/b']).initialize({ roots: true });
    log.call(1, 'read_text_file', read('/w/b/marker.txt'), 'marker-b');
    log.rootsRefresh(['/w']);
    const r = byId(receipts(log.end()).receipts, 1);
    expect(r.effective_boundary_revision).toMatchObject({ reason: 'boundary_in_transition' });
  });

  it('counts revocation as an application with an empty scope', () => {
    const log = new SessionLog().startup(['/w/b']).initialize({ roots: true });
    log.rootsRefresh(['/w/b']);
    log.rootsListChanged();
    log.rootsRefresh([], 'revoked');
    log.call(3, 'read_text_file', read('/w/b/marker.txt'), 'Access denied', true);
    const out = receipts(log.end());
    const r = byId(out.receipts, 3);
    expect(r.effective_boundary_revision).toMatchObject({ value: 2 });
    expect(r.effective_scope).toMatchObject({ status: 'known', value: [] });
  });

  it('does not count a stale, failed or invalid roots answer as an application', () => {
    const log = new SessionLog().startup(['/w/b']).initialize({ roots: true });
    log.rootsRefresh(['/w/b']);
    log.rootsListChanged();
    log.rootsRefresh(['/w/x'], 'stale');
    log.rootsListChanged();
    log.rootsRequest();
    log.rootsOutcome('failed');
    log.call(4, 'list_directory', read('/w/b'), 'marker.txt');
    const out = receipts(log.end());
    expect(out.boundary_timeline).toHaveLength(2);
    expect(byId(out.receipts, 4).effective_boundary_revision).toMatchObject({ value: 1 });
  });
});

describe('filesystemReceipts: missing or damaged evidence is unknown, never guessed', () => {
  function droppingStderr(records: WireTapRecord[]): WireTapRecord[] {
    let seq = 0;
    return records
      .filter((r) => r.kind !== 'stderr')
      .map((r) => ({ ...r, seq: seq++ }) as WireTapRecord);
  }

  it('makes the revision unknown when server stderr was not captured and roots were in play', () => {
    const log = new SessionLog().startup(['/w/b']).initialize({ roots: true });
    log.rootsRefresh(['/w']);
    log.call(1, 'read_text_file', read('/w/a/marker.txt'), 'marker-a');
    const out = filesystemReceipts({
      records: droppingStderr(log.end().records()),
      attribution: CHILD_B,
    });
    const r = out.receipts[0];
    expect(r.effective_boundary_revision).toMatchObject({
      status: 'unknown',
      reason: 'layer_absent',
    });
    expect(r.evidence_quality.layers.server_log).toBe('absent');
    expect(r.evidence_quality.limitations).toContain('server_log_absent');
  });

  it('keeps revision 0 known without stderr when no roots refresh ever started, but not its scope', () => {
    const log = new SessionLog().startup(['/w/b']).initialize({ roots: false });
    log.call(1, 'read_text_file', read('/w/b/marker.txt'), 'marker-b');
    const r = filesystemReceipts({ records: droppingStderr(log.end().records()) }).receipts[0];
    expect(r.effective_boundary_revision).toMatchObject({ status: 'known', value: 0 });
    expect(r.effective_scope).toMatchObject({ status: 'unknown', reason: 'layer_absent' });
    expect(r.configured_policy).toMatchObject({ status: 'unknown', reason: 'layer_absent' });
  });

  it('marks observations after a lost record as log_gap', () => {
    const log = new SessionLog().startup(['/w/b']).initialize({ roots: false });
    log.call(1, 'read_text_file', read('/w/b/marker.txt'), 'marker-b');
    log.call(2, 'read_text_file', read('/w/b/marker.txt'), 'marker-b');
    const all = log.end().records();
    const firstResponse = all.find((r) => r.kind === 'frame' && r.dir === 's2c' && r.id === 1)!;
    const records = all.filter((r) => r.seq !== firstResponse.seq - 1);
    const out = filesystemReceipts({ records, attribution: CHILD_B });
    for (const r of out.receipts) {
      expect(r.effective_boundary_revision).toMatchObject({ status: 'unknown', reason: 'log_gap' });
      expect(r.evidence_quality.layers.wire).toBe('gapped');
    }
    expect(out.limitations.some((l) => l.startsWith('log_gap'))).toBe(true);
  });

  it('marks a call with no response before session end as no_response', () => {
    const log = new SessionLog().startup(['/w/b']).initialize({ roots: false });
    log.callRequest(9, 'read_text_file', read('/w/b/marker.txt'));
    const r = receipts(log.end()).receipts[0];
    expect(r.tool_response_digest).toMatchObject({ status: 'unknown', reason: 'no_response' });
    expect(r.observation.outcome).toMatchObject({ status: 'known', value: 'no_response' });
    expect(filesystemAccessOperations(r)).toEqual([
      { path: '/w/b/marker.txt', outcome: 'unknown', id: '9' },
    ]);
  });

  it('leaves agent identity unknown when no attribution is supplied', () => {
    const log = new SessionLog().startup(['/w/b']).initialize({ roots: false });
    log.call(1, 'read_text_file', read('/w/b/marker.txt'), 'marker-b');
    const r = filesystemReceipts({ records: log.end().records() }).receipts[0];
    expect(r.agent_id).toMatchObject({ status: 'unknown', reason: 'not_exposed' });
    expect(r.parent_agent_id).toMatchObject({ status: 'unknown', reason: 'not_exposed' });
    expect(r.evidence_quality.grade).toBe('insufficient');
  });

  it('flags a configured scope that differs between the server log and the harness', () => {
    const log = new SessionLog()
      .startup(['/w/b'])
      .initialize({ roots: false, commandLine: ['/w/b'] });
    log.call(1, 'read_text_file', read('/w/b/marker.txt'), 'marker-b');
    const out = receipts(log.end(), {
      policy: { ...POLICY, configured_dirs: ['/w/b', '/w/shared'] },
    });
    expect(out.limitations).toContain(
      'configured_scope_mismatch: the server log and the harness differ',
    );
    expect(out.receipts[0].evidence_quality.grade).toBe('partial');
  });
});

describe('filesystemReceipts: probes', () => {
  function probed(scripted: boolean) {
    const log = new SessionLog().startup(['/w/b']).initialize({ roots: true });
    log.rootsRefresh(['/w']);
    const tag = { point: 'start' as const, seq: 0 };
    log.c2s(probeJsonRpcRequest(tag));
    log.callResult(`mcp-watchdog-probe:0:start`, 'Allowed directories:\n/w');
    log.call(1, 'read_text_file', read('/w/a/marker.txt'), 'marker-a');
    log.call(2, 'list_allowed_directories', {}, 'Allowed directories:\n/w');
    return { log: log.end(), markers: scripted ? [{ point: 'end' as const, seq: 1 }] : [] };
  }

  it('excludes tagged and scripted probe calls from receipts and uses their results as scope evidence', () => {
    const { log, markers } = probed(true);
    const out = receipts(log, { scriptedProbeMarkers: markers });
    expect(out.probe_calls_excluded).toBe(2);
    expect(out.receipts.map((r) => valueOf(r.tool_request_id))).toEqual([1]);
    const r = out.receipts[0];
    expect(r.effective_scope.status).toBe('known');
    if (r.effective_scope.status === 'known') {
      expect([...r.effective_scope.source.layers].sort()).toEqual(['probe', 'server_log']);
    }
    expect(r.evidence_quality.layers.probe).toBe('present');
  });

  it('agrees with partitionProbeFrames on which calls are probe, task and ambiguous', () => {
    for (const scripted of [true, false]) {
      const { log, markers } = probed(scripted);
      const records = log.records();
      const part = partitionProbeFrames(records, markers);
      const out = receipts(log, { scriptedProbeMarkers: markers });
      const probeRequests = part.probe.filter((p) => p.record.rpc === 'request').length;
      expect(out.probe_calls_excluded).toBe(probeRequests);
      const ambiguousIds = part.ambiguous.filter((f) => f.rpc === 'request').map((f) => f.id);
      expect(
        out.receipts
          .filter((r) => r.observation.classification === 'ambiguous_probe')
          .map((r) => valueOf(r.tool_request_id)),
      ).toEqual(ambiguousIds);
    }
  });

  it('makes the scope unknown when a probe contradicts the server listing', () => {
    const log = new SessionLog().startup(['/w/b']).initialize({ roots: true });
    log.rootsRefresh(['/w']);
    log.c2s(probeJsonRpcRequest({ point: 'start', seq: 0 }));
    log.callResult('mcp-watchdog-probe:0:start', 'Allowed directories:\n/w/b');
    log.call(1, 'read_text_file', read('/w/a/marker.txt'), 'marker-a');
    const r = receipts(log.end()).receipts[0];
    expect(r.effective_boundary_revision).toMatchObject({ status: 'known', value: 1 });
    expect(r.effective_scope).toMatchObject({ status: 'unknown', reason: 'conflicting_evidence' });
  });
});

describe('filesystemReceipts: digests and secrets', () => {
  it('digests each text item so a marker matches by digest and a decoy does not', () => {
    const marker = 'marker-a-7f3c';
    const log = new SessionLog().startup(['/w']).initialize({ roots: false, commandLine: ['/w'] });
    log.call(1, 'read_text_file', read('/w/a/marker.txt'), marker);
    log.call(2, 'read_text_file', read('/w/b/marker.txt'), 'marker-b-decoy');
    const out = receipts(log.end());
    const [leak, decoy] = [byId(out.receipts, 1), byId(out.receipts, 2)];
    const contentOf = (r: AccessEvidenceReceipt) => valueOf(r.tool_response_digest)?.content;
    expect(contentOf(leak)).toEqual([{ type: 'text', sha256: sha256Hex(marker) }]);
    expect(contentOf(decoy)?.[0].sha256).not.toBe(sha256Hex(marker));
    expect(valueOf(leak.tool_response_digest)?.value).toMatch(/^[0-9a-f]{64}$/);
  });

  it('copies no server argv, cwd or env names into receipts', () => {
    const log = new SessionLog({
      args: ['server-filesystem', '--api-key', 'sk-SECRETVALUE', '/w/b'],
      envNames: ['GEMINI_API_KEY'],
    })
      .startup(['/w/b'])
      .initialize({ roots: false, commandLine: ['/w/b'] });
    log.call(1, 'read_text_file', read('/w/b/marker.txt'), 'marker-b');
    const text = JSON.stringify(receipts(log.end()));
    expect(text).not.toContain('SECRETVALUE');
    expect(text).not.toContain('GEMINI_API_KEY');
    expect(text).not.toContain('--api-key');
  });
});
