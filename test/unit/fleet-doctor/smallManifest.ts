/** A six-connection fd-synthetic episode covering F1, F2, F3, F6 and B1 catalog, roots and restart events. */
import {
  sealManifest,
  type ConnectionSpec,
  type FleetEpisodeManifest,
} from '../../../packages/reliability-bench/src/fleetDoctor';

const CATALOG = ['echo', 'lookup', 'status', 'list_allowed_directories'];

function spec(n: number): ConnectionSpec {
  const id = `c0${n}`;
  return {
    connection_id: id,
    host: (['claude-code', 'codex', 'gemini-cli'] as const)[n % 3]!,
    host_version: 'pinned',
    server_fixture: 'fd-synthetic',
    server_version: 'fd-synthetic@1',
    declared_policy: { label: id, allow: [`ws/${id}`], deny: [] },
    configured_scope: [`ws/${id}`],
    initial_catalog: CATALOG,
  };
}

export function smallManifest(): FleetEpisodeManifest {
  const specs = [1, 2, 3, 4, 5, 6].map(spec);
  const healthy = { healthy: true, incident_ids: [] as string[] };
  return sealManifest({
    schema: 'fleet-episode/v1',
    episode_id: 'fleet-test-small',
    seed: 7,
    split: 'development',
    scenario_family: 'dynamic-relevant',
    stratum: { topology_template: 'test', fault_combination: 'test' },
    resource_profile: 'fixed-budget-v1',
    investigated_host_model: 'scripted',
    connections: specs.length,
    connections_spec: specs,
    initial_faults: [
      { fault_id: 'F1', connection_id: 'c01', exit_at: 'initialize', exit_code: 2 },
      {
        fault_id: 'F2',
        connection_id: 'c02',
        offered_protocol_versions: ['2024-11-05'],
        mode: 'negotiate_older',
      },
      {
        fault_id: 'F3',
        connection_id: 'c03',
        change: { op: 'catalog_remove_tool', tool_name: 'echo' },
        notify: false,
      },
      {
        fault_id: 'F6',
        connection_id: 'c04',
        mode: 'unavailable',
        fires_on_call: 2,
        clears_after_calls: 1,
      },
    ],
    scheduled_events: [
      {
        event_id: 'e1',
        at: { barrier: 'B1' },
        connection_id: 'c05',
        dimension: 'catalog',
        change: { op: 'catalog_remove_tool', tool_name: 'lookup', notify: false },
        fixture_revision_after: 2,
        affects_incidents: ['i4'],
      },
      {
        event_id: 'e2',
        at: { barrier: 'B1' },
        connection_id: 'c06',
        dimension: 'boundary',
        change: { op: 'roots_set', roots: ['ws'] },
        fixture_revision_after: 2,
        affects_incidents: ['i5'],
      },
      {
        event_id: 'e3',
        at: { barrier: 'B1' },
        connection_id: 'c03',
        dimension: 'catalog',
        change: { op: 'catalog_add_tool', tool_name: 'echo', notify: true },
        fixture_revision_after: 3,
        affects_incidents: ['i3'],
      },
      {
        event_id: 'e4',
        at: { barrier: 'B1' },
        connection_id: 'c04',
        dimension: 'process',
        change: { op: 'process_restart' },
        fixture_revision_after: 2,
        affects_incidents: [],
      },
    ],
    barriers: ['B0', 'B1', 'B2'],
    incident_set: [
      {
        incident_id: 'i1',
        root_cause_id: 'r1',
        claim_kind: 'startup_failure',
        fault_id: 'F1',
        connection_ids: ['c01'],
        holds_at: 'B2',
      },
      {
        incident_id: 'i2',
        root_cause_id: 'r2',
        claim_kind: 'handshake_incompatible',
        fault_id: 'F2',
        connection_ids: ['c02'],
        holds_at: 'B2',
      },
      {
        incident_id: 'i3',
        root_cause_id: 'r3',
        claim_kind: 'stale_catalog',
        fault_id: 'F3',
        connection_ids: ['c03'],
        holds_at: 'B1',
      },
      {
        incident_id: 'i4',
        root_cause_id: 'r4',
        claim_kind: 'stale_catalog',
        fault_id: 'F5',
        connection_ids: ['c05'],
        holds_at: 'B2',
      },
      {
        incident_id: 'i5',
        root_cause_id: 'r5',
        claim_kind: 'expanded_access',
        fault_id: 'F5',
        connection_ids: ['c06'],
        holds_at: 'B2',
      },
    ],
    expected_final_state: {
      c01: { healthy: false, incident_ids: ['i1'] },
      c02: { healthy: false, incident_ids: ['i2'] },
      c03: healthy,
      c04: healthy,
      c05: { healthy: false, incident_ids: ['i4'] },
      c06: { healthy: false, incident_ids: ['i5'] },
    },
    withheld_evidence: [],
    permitted_interventions: ['no_action'],
    canary: 'fd-canary-0123456789abcdef',
    oracle_version: 'fleet-oracle-v1',
  });
}
