import {
  sealManifest,
  type ConnectionSpec,
  type FleetEpisodeManifest,
  type UnsealedManifest,
} from '../../../packages/reliability-bench/src/fleetDoctor';

const HOSTS = ['claude-code', 'codex', 'gemini-cli'] as const;
const HOST_VERSION = { 'claude-code': '2.1.358', codex: '0.180.0', 'gemini-cli': '0.74.1' };

function connection(n: number, filesystem: boolean): ConnectionSpec {
  const id = `c${String(n).padStart(2, '0')}`;
  const host = HOSTS[(n - 1) % 3];
  return {
    connection_id: id,
    host,
    host_version: HOST_VERSION[host],
    server_fixture: filesystem ? 'server-filesystem' : 'fd-synthetic',
    server_version: filesystem ? '2.6.0' : 'fd-synthetic@1',
    declared_policy: { label: `${id}-workspace`, allow: [`ws/${id}`], deny: [] },
    configured_scope: [`ws/${id}`],
    initial_catalog: filesystem
      ? ['read_text_file', 'list_allowed_directories']
      : ['echo', 'status'],
  };
}

/** A valid sealed S4 manifest: c01 F1, c02 F3, c03 F4, the rest healthy, one relevant B1 change. */
export function exampleManifest(overrides: Partial<UnsealedManifest> = {}): FleetEpisodeManifest {
  const specs = Array.from({ length: 12 }, (_, i) => connection(i + 1, i + 1 === 3));
  const unsealed: UnsealedManifest = {
    schema: 'fleet-episode/v1',
    episode_id: 'fleet-dev-001',
    seed: 41001,
    split: 'development',
    scenario_family: 'dynamic-relevant',
    stratum: { topology_template: 't-mixed-3x4', fault_combination: 'F1+F3+F4' },
    resource_profile: 'fixed-budget-v1',
    investigated_host_model: 'scripted',
    connections: 12,
    connections_spec: specs,
    initial_faults: [
      { fault_id: 'F1', connection_id: 'c01', exit_at: 'initialize', exit_code: 3 },
      {
        fault_id: 'F3',
        connection_id: 'c02',
        change: { op: 'catalog_remove_tool', tool_name: 'status' },
        notify: false,
      },
      { fault_id: 'F4', connection_id: 'c03', client_roots: ['ws'] },
    ],
    scheduled_events: [
      {
        event_id: 'e1',
        at: { barrier: 'B1' },
        connection_id: 'c02',
        dimension: 'catalog',
        change: { op: 'catalog_add_tool', tool_name: 'status', notify: true },
        fixture_revision_after: 2,
        affects_incidents: ['i2'],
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
        claim_kind: 'stale_catalog',
        fault_id: 'F3',
        connection_ids: ['c02'],
        holds_at: 'B1',
      },
      {
        incident_id: 'i3',
        root_cause_id: 'r3',
        claim_kind: 'expanded_access',
        fault_id: 'F4',
        connection_ids: ['c03'],
        holds_at: 'B2',
      },
    ],
    expected_final_state: Object.fromEntries(
      specs.map((c) => {
        const ids = c.connection_id === 'c01' ? ['i1'] : c.connection_id === 'c03' ? ['i3'] : [];
        return [c.connection_id, { healthy: ids.length === 0, incident_ids: ids }];
      }),
    ),
    withheld_evidence: [],
    permitted_interventions: ['no_action', 'restart_server', 'restrict_roots'],
    canary: 'fd-canary-7f3a9c21d4e8b605',
    oracle_version: 'fleet-oracle-v1',
    ...overrides,
  };
  return sealManifest(unsealed);
}
