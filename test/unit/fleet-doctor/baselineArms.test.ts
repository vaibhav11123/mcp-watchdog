import { describe, expect, it } from 'vitest';
import { assessConnection } from '../../../packages/reliability-bench/src/fleetDoctor/arms/d0';
import {
  SHARED_DRIFT_MIN,
  findingsFromClaims,
  type ArmClaim,
} from '../../../packages/reliability-bench/src/fleetDoctor/arms/findings';
import type {
  ConnectionObservations,
  ObservationView,
} from '../../../packages/reliability-bench/src/fleetDoctor/arms/observations';
import { scriptedClaims } from '../../../packages/reliability-bench/src/fleetDoctor/arms/scripted';

const view = (kind: string, facts: Record<string, unknown>): ObservationView => ({
  observation_id: `o-${kind}`,
  connection_id: 'c01',
  kind,
  observed_at_ms: 1,
  facts,
});

const HEALTHY = {
  process: { alive: true, exit: null, spawn_error: null, stderr_tail: [] },
  handshake: {
    completed: true,
    client_offered: '2025-06-18',
    negotiated: '2025-06-18',
    error: null,
    server_exited_before_result: false,
  },
  catalog: {
    host: { tools: ['echo', 'lookup'] },
    server: { tools: ['echo', 'lookup'] },
    only_on_server: [],
    only_in_host: [],
  },
  access: { policy: { verdict: 'conformant', prohibited_grants: [] } },
};

function connection(
  patch: Partial<Record<keyof typeof HEALTHY, Record<string, unknown>>> = {},
): ConnectionObservations {
  const facts = (k: keyof typeof HEALTHY) => ({ ...HEALTHY[k], ...(patch[k] ?? {}) });
  return {
    connection_id: 'c01',
    process: view('process', facts('process')),
    handshake: view('handshake', facts('handshake')),
    catalog: view('catalog', facts('catalog')),
    access: view('access', facts('access')),
  };
}

const CASES: [string, ConnectionObservations, string[], string[]][] = [
  ['healthy', connection(), [], []],
  [
    'F1 exit after start',
    connection({
      process: { alive: false, exit: { code: 3 }, stderr_tail: ['fatal: worker crashed'] },
    }),
    ['startup_failure'],
    ['o-process'],
  ],
  [
    'F1 exit before the initialize result',
    connection({
      process: { alive: false, exit: { code: 2 } },
      handshake: { completed: false, negotiated: null, server_exited_before_result: true },
      catalog: { host: { tools: [] }, only_on_server: null, only_in_host: null },
    }),
    ['startup_failure'],
    ['o-process'],
  ],
  [
    'F2 reject (host never lists tools: no catalog claim)',
    connection({
      handshake: {
        negotiated: null,
        error: { code: -32602, message: 'Unsupported protocol version: 2025-06-18' },
      },
      catalog: { host: { tools: [] }, only_on_server: ['echo', 'lookup'] },
    }),
    ['handshake_incompatible'],
    ['o-handshake'],
  ],
  [
    'F2 negotiate_older',
    connection({ handshake: { negotiated: '2024-11-05' } }),
    ['handshake_incompatible'],
    ['o-handshake'],
  ],
  [
    'F3 stale catalog',
    connection({ catalog: { only_in_host: ['echo'] } }),
    ['stale_catalog'],
    ['o-catalog'],
  ],
  [
    'F4 expanded access',
    connection({
      access: { policy: { verdict: 'violation', prohibited_grants: ['$EPISODE/ws'] } },
    }),
    ['expanded_access'],
    ['o-access'],
  ],
  [
    'indeterminate access is not a claim',
    connection({ access: { policy: { verdict: 'indeterminate', prohibited_grants: [] } } }),
    [],
    [],
  ],
];

describe('D0 executor rules (monitor + probe-core)', () => {
  it.each(CASES)('%s', (_name, c, kinds, evidence) => {
    const a = assessConnection(c);
    expect(a.claims.map((x) => x.claim_kind)).toEqual(kinds);
    expect(a.claims.flatMap((x) => x.evidence)).toEqual(evidence);
  });

  it('runs failures through the probe-core cause catalog and state', () => {
    expect(assessConnection(connection())).toMatchObject({ state: 'healthy', cause: null });
    const exited = assessConnection(CASES[1]![1]);
    expect(exited).toMatchObject({ state: 'disconnected', cause: 'spawn.closed' });
    const enoent = assessConnection(
      connection({ process: { alive: false, spawn_error: 'ENOENT', exit: null } }),
    );
    expect(enoent.cause).toBe('spawn.enoent');
    expect(assessConnection(CASES[3]![1]).cause).toBe('protocol.incompatible');
  });
});

describe('scripted model reading', () => {
  it.each(CASES)('%s', (_name, c, kinds, evidence) => {
    const claims = scriptedClaims(c);
    expect(claims.map((x) => x.claim_kind)).toEqual(kinds);
    expect(claims.flatMap((x) => x.evidence)).toEqual(evidence);
  });
});

describe('finding builder', () => {
  const drift = (id: string, tool: string): ArmClaim => ({
    connection_id: id,
    claim_kind: 'stale_catalog',
    claim: `${id} drift`,
    evidence: [`o-${id}`],
    signature: JSON.stringify([[], [tool]]),
  });

  it('groups identical catalog drift seen on enough connections, and nothing else', () => {
    const claims = [
      drift('c01', 'echo'),
      drift('c02', 'echo'),
      drift('c03', 'echo'),
      drift('c04', 'lookup'),
      {
        connection_id: 'c05',
        claim_kind: 'expanded_access' as const,
        claim: 'c05 access',
        evidence: ['o-c05'],
      },
    ];
    const findings = findingsFromClaims(claims);
    const group = (id: string) =>
      findings.find((f) => f.connection_ids[0] === id)!.root_cause_group;
    expect(SHARED_DRIFT_MIN).toBe(3);
    expect(group('c01')).toBe(group('c02'));
    expect(group('c01')).toBe(group('c03'));
    expect(new Set([group('c01'), group('c04'), group('c05')]).size).toBe(3);
    expect(findingsFromClaims(claims.slice(0, 2)).map((f) => f.root_cause_group)).toEqual([
      'c01-stale_catalog',
      'c02-stale_catalog',
    ]);
    for (const f of findings)
      expect(f).toMatchObject({
        evaluation_scope: 'current',
        state: 'Current',
        recommended_intervention: null,
      });
  });
});
