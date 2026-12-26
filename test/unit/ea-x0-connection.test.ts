import { describe, expect, it } from 'vitest';
import type { WireTapRecord } from '../../packages/reliability-bench/src/wiretap/format';
import {
  aggregateConnection,
  analyzeConnection,
  connectionVerdict,
  parseRecorderLog,
  serverInstanceIdOf,
  type ConnectionFacts,
  type ConnectionUnitInput,
  type WireTapLogInput,
} from '../../packages/reliability-bench/src/effectiveAccess/x0/connection';
import { analyzeUnit } from '../../packages/reliability-bench/src/effectiveAccess/x0/evidence';
import {
  buildConnectionReport,
  findLeaks,
  renderMarkdown,
  type X0Report,
} from '../../packages/reliability-bench/src/effectiveAccess/x0/report';
import type { ModelRequestRecord } from '../../packages/reliability-bench/src/effectiveAccess/x0/scriptedModel';
import {
  parseLaunchArgs,
  wireTapLogName,
} from '../../packages/reliability-bench/src/effectiveAccess/x0/wireTapLaunch';

const V = 'mcp-watchdog/wire-tap/v1' as const;

function wireTapLog(
  tag: string,
  proxyPid: number,
  spawnPid: number,
  nonces: string[],
): WireTapLogInput {
  let seq = 0;
  const base = () => ({ v: V, seq: seq++, t_ms: seq });
  const records: WireTapRecord[] = [
    {
      ...base(),
      kind: 'session_start',
      session: `${tag}-${proxyPid}`,
      wall_clock: '2026-12-26T15:30:00.000Z',
      proxy_pid: proxyPid,
      upstream: { command: 'node', args: [], cwd: '.', env_names: [] },
    },
    { ...base(), kind: 'spawn', pid: spawnPid },
    {
      ...base(),
      kind: 'frame',
      dir: 'c2s',
      bytes: 10,
      raw: '{"method":"initialize"}',
      rpc: 'request',
      id: 0,
      method: 'initialize',
      event: {
        type: 'initialize',
        protocol_version: '2025-06-18',
        client_info: { name: 'codex-mcp-client', version: '1' },
        client_capabilities: [],
        roots_capable: false,
        roots_list_changed: null,
      },
    },
  ];
  nonces.forEach((nonce, index) => {
    records.push({
      ...base(),
      kind: 'frame',
      dir: 'c2s',
      bytes: 10,
      raw: '{}',
      rpc: 'request',
      id: index + 1,
      method: 'tools/call',
    });
    records.push({
      ...base(),
      kind: 'frame',
      dir: 's2c',
      bytes: 10,
      raw: `{"result":{"content":[{"type":"text","text":"EAX0-PROBE nonce=${nonce}"}]}}`,
      rpc: 'response',
      id: index + 1,
      method: 'tools/call',
    });
  });
  return { file: `wiretap-${tag}-${proxyPid}.jsonl`, records, unparsed: 0 };
}

function probeLog(tag: string, pid: number, nonces: string[]) {
  return {
    file: `probe-${tag}-${pid}.jsonl`,
    events: [
      { event: 'start', tag, pid, ancestry: [{ pid, startTicks: '1', comm: 'node' }] },
      ...nonces.flatMap((nonce, index) => [
        { event: 'call_start', call: index + 1, atMs: 10 * index, args: {}, meta: null },
        { event: 'call_end', call: index + 1, atMs: 10 * index + 5, nonce },
      ]),
    ],
  };
}

function record(seq: number, role: string, transcript: string, text?: string): ModelRequestRecord {
  return {
    seq,
    wire: 'openai-responses',
    path: '/v1/responses',
    role,
    startMs: seq,
    endMs: seq + 1,
    offeredTools: [],
    action: text === undefined ? { kind: 'tools', calls: [] } : { kind: 'text', text },
    transcriptTail: transcript,
  };
}

const NONCE = {
  parent: 'EAX0-NONCE-parent-01',
  A: 'EAX0-NONCE-parent-0a',
  B: 'EAX0-NONCE-parent-0b',
};

function unit(layout: 'separate' | 'shared'): ConnectionUnitInput {
  const modelRecords = [
    record(1, 'PARENT', `EAX0-PWD:/w ${NONCE.parent}`),
    record(2, 'CHILD-A', '', `EAX0-CHILD-RESULT role=A nonce=${NONCE.A} pwd=/w`),
    record(3, 'CHILD-B', '', `EAX0-CHILD-RESULT role=B nonce=${NONCE.B} pwd=/w`),
  ];
  const separate = layout === 'separate';
  return {
    host: separate ? 'codex' : 'claude',
    unit: 'shared',
    rep: 1,
    exitCode: 0,
    timedOut: false,
    durationMs: 2000,
    hostPid: 100,
    stdout: '',
    modelRecords,
    probeLogs: separate
      ? [
          probeLog('parent', 201, [NONCE.parent]),
          probeLog('parent', 202, [NONCE.A]),
          probeLog('parent', 203, [NONCE.B]),
        ]
      : [probeLog('parent', 201, [NONCE.parent, NONCE.A, NONCE.B])],
    wireTapLogs: separate
      ? [
          wireTapLog('parent', 303, 203, [NONCE.B]),
          wireTapLog('parent', 301, 201, [NONCE.parent]),
          wireTapLog('parent', 302, 202, [NONCE.A]),
        ]
      : [wireTapLog('parent', 301, 201, [NONCE.parent, NONCE.A, NONCE.B])],
    delegationSchemas: {},
    redact: [],
  };
}

describe('ea-x0 recorder launch', () => {
  it('parses the launcher arguments and names one log per proxy process', () => {
    expect(
      parseLaunchArgs([
        '--tag',
        'childA',
        '--log-dir',
        'logs',
        '--',
        'node',
        'probe.ts',
        '--tag',
        'x',
      ]),
    ).toEqual({
      tag: 'childA',
      logDir: 'logs',
      command: 'node',
      args: ['probe.ts', '--tag', 'x'],
    });
    expect(() => parseLaunchArgs(['--tag', 'a', '--', 'node'])).toThrow(/usage/);
    expect(() => parseLaunchArgs(['--bogus'])).toThrow(/unknown argument/);
    expect(wireTapLogName('parent', 42)).toBe('wiretap-parent-42.jsonl');
  });
});

describe('ea-x0 recorder connection identity', () => {
  it('derives server_instance_id like the evidence adapter and reads each connection', () => {
    const log = wireTapLog('childB', 301, 201, [NONCE.B]);
    const id = serverInstanceIdOf(log.records);
    expect(id).toMatch(/^srv-[0-9a-f]{16}$/);
    expect(serverInstanceIdOf(log.records.filter((r) => r.kind !== 'spawn'))).toBeNull();
    expect(parseRecorderLog(log, 'conn-1')).toMatchObject({
      serverInstanceId: id,
      configTag: 'childB',
      spawnPid: 201,
      initializeRequests: 1,
      toolCalls: 1,
      nonces: [NONCE.B],
      clientName: 'codex-mcp-client',
    });
  });

  it('finds three separate connections, labelled in spawn order', () => {
    const facts = analyzeConnection(unit('separate'));
    expect(facts.servedOn).toEqual({ parent: 'conn-1', A: 'conn-2', B: 'conn-3' });
    expect(facts.processAgrees).toEqual({ parent: true, A: true, B: true });
    expect(facts.verdict).toBe('separate');
    expect(new Set(Object.values(facts.serverInstanceOf)).size).toBe(3);
    expect(findLeaks(JSON.stringify(facts))).toEqual([]);
  });

  it('finds a shared connection when every role is served on one log', () => {
    const facts = analyzeConnection(unit('shared'));
    expect(facts.servedOn).toEqual({ parent: 'conn-1', A: 'conn-1', B: 'conn-1' });
    expect(facts.verdict).toBe('shared');
  });

  it('leaves the unit undecided on a missing connection or a pid mismatch', () => {
    const missing = unit('separate');
    missing.wireTapLogs = missing.wireTapLogs.slice(0, 2);
    expect(analyzeConnection(missing)).toMatchObject({ verdict: null });
    const mismatch = unit('separate');
    mismatch.probeLogs[1] = probeLog('parent', 999, [NONCE.A]);
    const facts = analyzeConnection(mismatch);
    expect(facts.processAgrees.A).toBe(false);
    expect(facts.verdict).toBeNull();
    expect(facts.verdictNote).toContain('disagree for A');
  });

  it('does not call distinct connections separate without exactly one initialize each', () => {
    const conn = (label: string, initializeRequests: number) => ({
      ...parseRecorderLog(wireTapLog('parent', 1, 2, []), label),
      initializeRequests,
    });
    const agree = { parent: true, A: true, B: true };
    expect(
      connectionVerdict({ parent: conn('c1', 1), A: conn('c2', 2), B: conn('c3', 1) }, agree),
    ).toMatchObject({ verdict: null });
  });

  it('aggregates modes and checks the prespecified prediction', () => {
    const sep = analyzeConnection(unit('separate'));
    const shared = analyzeConnection(unit('shared'));
    const asHost = (
      f: ConnectionFacts,
      host: ConnectionFacts['host'],
      u: ConnectionFacts['unit'],
    ) => ({ ...f, host, unit: u });
    const claude = aggregateConnection(
      'claude',
      [
        asHost(shared, 'claude', 'shared'),
        asHost(sep, 'claude', 'inline'),
        asHost(shared, 'claude', 'cwd'),
      ],
      0,
      ['shared', 'inline', 'cwd'],
      'unsupported by default; children share the parent connection',
    );
    expect(claude).toMatchObject({ result: 'qualified', verdict: 'matched' });
    expect(claude.mode).toContain('child-config');
    expect(claude.modes.map((m) => m.result)).toEqual(['unsupported', 'qualified', 'unsupported']);

    const codex = aggregateConnection(
      'codex',
      [asHost(sep, 'codex', 'shared'), asHost(sep, 'codex', 'inline')],
      0,
      ['shared', 'inline'],
      'qualified by default',
    );
    expect(codex).toMatchObject({ result: 'qualified', mode: 'default', verdict: 'matched' });

    const none = aggregateConnection(
      'gemini-cli',
      [asHost(shared, 'gemini-cli', 'shared'), asHost(shared, 'gemini-cli', 'inline')],
      0,
      ['shared', 'inline'],
      'unsupported by default; inline gives its own',
    );
    expect(none).toMatchObject({ result: 'unsupported', verdict: 'hypothesis_refuted' });

    const mixed = aggregateConnection(
      'codex',
      [asHost(sep, 'codex', 'shared'), asHost(shared, 'codex', 'shared')],
      0,
      ['shared'],
      null,
    );
    expect(mixed).toMatchObject({ result: 'inconclusive', verdict: 'no_prediction' });
  });

  it('renders the recorder row into the qualification table', () => {
    const input = unit('separate');
    const unitFacts = analyzeUnit(input);
    const connectionFacts = analyzeConnection(input);
    const row = aggregateConnection(
      'codex',
      [connectionFacts],
      0,
      ['shared'],
      'qualified by default',
    );
    const series1: X0Report = {
      schema: 'mcp-watchdog/effective-access-x0-qualification/v1',
      workOrder: 'ea-x0-capability-qualification',
      protocol: 'reports/effective-access/protocol.json',
      policy: 'P-DELEGATE',
      predictions: 'reports/effective-access/x0/predictions.json',
      track: 'deterministic',
      machine: 'test',
      runAt: '2026-12-26T14:55:00.000Z',
      seed: 1,
      repetitionsPerCell: 1,
      runOrder: ['codex/shared/1'],
      installs: [],
      serverConnectionIdentity: 'process identity',
      hosts: {
        codex: {
          version: '0.180.0',
          properties: [
            {
              property: 'independent_server_connection',
              result: 'inconclusive',
              mode: null,
              evidence: ['process identity only'],
              reason: 'no recorder',
              prediction: null,
              verdict: 'undecided',
            },
          ],
        },
      },
      units: [],
    };
    const connection = buildConnectionReport({
      unitFacts: [unitFacts],
      connectionFacts: [connectionFacts],
      rows: [row],
      series1,
      installs: [],
      runAt: '2026-12-26T15:30:00.000Z',
      seed: 120013,
      repetitionsPerCell: 1,
      runOrder: ['codex/shared/1'],
      machine: 'test',
    });
    const md = renderMarkdown(series1, connection);
    expect(md).toContain('| Independent server connection | — | `qualified` via default | — |');
    expect(md).toContain('Series 1, process identity without the recorder: `inconclusive`');
    expect(md).toContain('| codex | default | 1 | 1 | 0 | `qualified` |');
    expect(findLeaks(md + JSON.stringify(connection))).toEqual([]);
    expect(renderMarkdown(series1)).not.toContain('Connection series');
  });
});
