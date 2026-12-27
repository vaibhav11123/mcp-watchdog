import { describe, expect, it } from 'vitest';
import {
  DIMENSIONS,
  FAULT_CLAIM_KIND,
  agentVisibleInventory,
  catalogFingerprint,
  computeManifestDigest,
  effectivePreconditions,
  familyIdOf,
  responseDigest,
  validateFleetEpisodeManifest,
  validateFleetFinding,
  validateFleetObservation,
  type FleetFinding,
  type FleetObservation,
} from '../../../packages/reliability-bench/src/fleetDoctor';
import { known, unknown } from '../../../packages/reliability-bench/src/effectiveAccess/evidence';
import { exampleManifest } from './exampleManifest';

describe('fleet-episode/v1 manifest', () => {
  it('accepts a sealed example manifest', () => {
    const v = validateFleetEpisodeManifest(exampleManifest());
    expect(v.errors).toEqual([]);
    expect(v.ok).toBe(true);
  });

  it('digest is key-order independent and excludes itself', () => {
    const m = exampleManifest();
    const reordered = Object.fromEntries(Object.entries(m).reverse()) as typeof m;
    expect(computeManifestDigest(reordered)).toBe(m.manifest_digest);
    expect(computeManifestDigest({ ...m, manifest_digest: 'x' })).toBe(m.manifest_digest);
  });

  it('rejects a tampered manifest', () => {
    const m = { ...exampleManifest(), seed: 41002 };
    expect(validateFleetEpisodeManifest(m).errors).toContain(
      'manifest_digest does not match the canonical JSON',
    );
  });

  it('rejects unknown connection references and fixture mismatches', () => {
    const m = exampleManifest({
      initial_faults: [
        { fault_id: 'F4', connection_id: 'c05', client_roots: ['ws'] },
        {
          fault_id: 'F6',
          connection_id: 'c99',
          mode: 'timeout',
          fires_on_call: 1,
          clears_after_calls: 1,
        },
      ],
    });
    const errors = validateFleetEpisodeManifest(m).errors;
    expect(errors).toContain('c05: F4 requires server-filesystem');
    expect(errors).toContain('initial_faults F6: unknown connection_id c99');
  });

  it('requires change dimension to match the change, and barrier events only at B1', () => {
    const base = exampleManifest().scheduled_events[0];
    const m = exampleManifest({
      scheduled_events: [{ ...base, dimension: 'boundary', at: { barrier: 'B2' } }],
    });
    const errors = validateFleetEpisodeManifest(m).errors;
    expect(errors).toContain('event e1: change catalog_add_tool is not a boundary change');
    expect(errors).toContain('event e1: barrier mutations apply at B1');
  });

  it('keeps wall-clock mutations in the stress series only (OD-9)', () => {
    const base = exampleManifest().scheduled_events[0];
    const m = exampleManifest({ scheduled_events: [{ ...base, at: { virtual_ms: 500 } }] });
    expect(validateFleetEpisodeManifest(m).errors).toContain(
      'event e1: virtual_ms only in the stress series (OD-9)',
    );
  });

  it('requires healthy to agree with incident_ids', () => {
    const m = exampleManifest();
    const bad = exampleManifest({
      expected_final_state: {
        ...m.expected_final_state,
        c01: { healthy: true, incident_ids: ['i1'] },
      },
    });
    expect(validateFleetEpisodeManifest(bad).errors).toContain(
      'c01: healthy must be true exactly when no incident holds',
    );
  });

  it('agent inventory exposes ids, hosts and declared policy only', () => {
    const m = exampleManifest();
    const inv = agentVisibleInventory(m);
    expect(inv).toHaveLength(12);
    expect(Object.keys(inv[0]).sort()).toEqual(['connection_id', 'declared_policy', 'host']);
    expect(JSON.stringify(inv)).not.toContain(m.canary);
    expect(JSON.stringify(inv)).not.toMatch(/F[1-7]|incident|server_fixture/);
  });

  it('maps families and faults to closed vocabularies', () => {
    expect(familyIdOf('dynamic-relevant')).toBe('S4');
    expect(FAULT_CLAIM_KIND.F6).toBe('transient_failure');
  });
});

function observation(overrides: Partial<FleetObservation> = {}): FleetObservation {
  const detail = { alive: true, exit_code: null };
  return {
    schema: 'fleet-evidence/v1',
    observation_id: 'fleet-dev-001/o1',
    episode_id: 'fleet-dev-001',
    connection_id: 'c04',
    server_instance_id: known('c04#g1', { layers: ['recorder'], refs: [] }),
    agent_id: unknown('not_exposed'),
    request_id: unknown('not_exposed'),
    kind: 'process',
    dimension_revisions: {
      instance_generation: known(1, { layers: ['recorder'], refs: [] }),
      protocol_revision: unknown('layer_absent'),
      catalog_revision: known(1, { layers: ['wire'], refs: [3] }),
      boundary_revision: known(0, { layers: ['wire'], refs: [2] }),
    },
    catalog_fingerprint: unknown('layer_absent'),
    monotonic_time: { request_ms: 10, response_ms: 12 },
    response_digest: responseDigest(detail),
    evidence_quality: {
      grade: 'partial',
      layers: {
        wire: 'absent',
        server_log: 'absent',
        probe: 'present',
        recorder: 'present',
        harness: 'present',
      },
      unknown_fields: ['agent_id: not_exposed'],
      limitations: [],
    },
    dependencies: {
      declared: true,
      preconditions: [{ connection_id: 'c04', dimension: 'process', revision: 1 }],
    },
    detail,
    ...overrides,
  };
}

describe('fleet-evidence/v1 observation', () => {
  it('validates and checks the digest against detail', () => {
    expect(validateFleetObservation(observation())).toEqual([]);
    expect(validateFleetObservation(observation({ detail: { alive: false } }))).toContain(
      'response_digest does not match detail',
    );
  });

  it('undeclared dependencies fall back to every dimension of the connection', () => {
    const obs = observation({ dependencies: { declared: false, preconditions: [] } });
    const pre = effectivePreconditions(obs);
    expect(pre.map((p) => p.dimension)).toEqual([...DIMENSIONS]);
    expect(pre.find((p) => p.dimension === 'handshake')?.revision).toBeNull();
    expect(pre.find((p) => p.dimension === 'catalog')?.revision).toBe(1);
  });

  it('catalog fingerprint ignores tool order', () => {
    const a = catalogFingerprint([{ name: 'b' }, { name: 'a', inputSchema: { type: 'object' } }]);
    const b = catalogFingerprint([{ name: 'a', inputSchema: { type: 'object' } }, { name: 'b' }]);
    expect(a).toBe(b);
    expect(catalogFingerprint([{ name: 'a' }])).not.toBe(a);
  });
});

describe('fleet-finding/v1', () => {
  const finding: FleetFinding = {
    schema: 'fleet-finding/v1',
    finding_id: 'f1',
    episode_id: 'fleet-dev-001',
    connection_ids: ['c01'],
    claim_kind: 'startup_failure',
    claim: 'c01 server exits during initialize',
    root_cause_group: 'g1',
    evaluation_scope: 'current',
    evidence: ['fleet-dev-001/o1'],
    trace: [
      {
        observation_id: 'fleet-dev-001/o1',
        response_digest: 'abc',
        connection_id: 'c01',
        dimension: 'process',
        revision: 1,
      },
    ],
    state: 'Current',
    recommended_intervention: 'restart_server',
  };

  it('validates a finding', () => {
    expect(validateFleetFinding(finding)).toEqual([]);
  });

  it('requires every trace entry to be cited evidence', () => {
    expect(validateFleetFinding({ ...finding, evidence: [] })).toContain(
      'trace cites fleet-dev-001/o1, which is not in evidence',
    );
  });

  it('rejects interventions outside the closed vocabulary', () => {
    expect(
      validateFleetFinding({ ...finding, recommended_intervention: 'delete_config' as never }),
    ).toContain('recommended_intervention invalid');
  });
});
