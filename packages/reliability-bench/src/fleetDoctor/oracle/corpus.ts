/**
 * The oracle's self-test corpus: seven small synthetic episodes (S1-S5, an
 * all-healthy S1 and an S2 with withheld evidence), each simulated into a
 * complete recorded history with the report a fully correct arm would submit.
 * FD-G01 scores these and their wrong-answer mutants. Importable without the
 * vscode module; deterministic, no I/O.
 *
 * These episodes test the oracle only. They are not scenario-generator output
 * and never count toward any experiment.
 */

import {
  sealManifest,
  type ConnectionSpec,
  type FleetEpisodeManifest,
  type Incident,
  type InitialFault,
  type ScheduledEvent,
  type WithheldEvidence,
} from '../manifest';
import type { FleetFinding } from '../finding';
import type { Dimension, Intervention, ObservationKind, ScenarioFamilySlug } from '../vocabulary';
import {
  CLAIM_DIMENSION,
  OBSERVATION_DEPENDS_ON,
  type ConnectionSnapshot,
  type ToolCall,
} from './history';
import {
  withCalls,
  withEvents,
  type EventFields,
  type ObservationLine,
  type RunBundle,
} from './bundle';

const HOSTS = ['claude-code', 'codex', 'gemini-cli'] as const;
const HOST_VERSION = { 'claude-code': '2.1.358', codex: '0.180.0', 'gemini-cli': '0.74.1' };
const LATEST = '2025-11-25';

export interface EpisodeSpec {
  readonly id: string;
  readonly family: ScenarioFamilySlug;
  readonly seed: number;
  readonly filesystem: readonly string[];
  readonly faults: readonly InitialFault[];
  readonly events?: readonly ScheduledEvent[];
  readonly incidents: readonly Incident[];
  readonly withheld?: readonly WithheldEvidence[];
  readonly permitted?: readonly Intervention[];
}

const ids = Array.from({ length: 12 }, (_, i) => `c${String(i + 1).padStart(2, '0')}`);

function connection(id: string, filesystem: boolean): ConnectionSpec {
  const host = HOSTS[(Number(id.slice(1)) - 1) % 3];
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

export function manifestOf(spec: EpisodeSpec): FleetEpisodeManifest {
  const specs = ids.map((c) => connection(c, spec.filesystem.includes(c)));
  return sealManifest({
    schema: 'fleet-episode/v1',
    episode_id: spec.id,
    seed: spec.seed,
    split: 'development',
    scenario_family: spec.family,
    stratum: { topology_template: 'oracle-self-test', fault_combination: spec.id },
    resource_profile: 'fixed-budget-v1',
    investigated_host_model: 'scripted',
    connections: specs.length,
    connections_spec: specs,
    initial_faults: spec.faults,
    scheduled_events: spec.events ?? [],
    barriers: ['B0', 'B1', 'B2'],
    incident_set: spec.incidents,
    expected_final_state: Object.fromEntries(
      ids.map((c) => {
        const held = spec.incidents
          .filter((i) => i.holds_at === 'B2' && i.connection_ids.includes(c))
          .map((i) => i.incident_id);
        return [c, { healthy: held.length === 0, incident_ids: held }];
      }),
    ),
    withheld_evidence: spec.withheld ?? [],
    permitted_interventions: spec.permitted ?? ['no_action', 'restart_server', 'restrict_roots'],
    canary: `fd-canary-${spec.seed.toString(16)}a91c4e07`,
    oracle_version: 'fleet-oracle-v1',
  });
}

const incident = (
  id: string,
  root: string,
  fault: Incident['fault_id'],
  kind: Incident['claim_kind'],
  conns: string[],
  holds: Incident['holds_at'] = 'B2',
): Incident => ({
  incident_id: id,
  root_cause_id: root,
  fault_id: fault,
  claim_kind: kind,
  connection_ids: conns,
  holds_at: holds,
});

const removeStatus = (c: string): InitialFault => ({
  fault_id: 'F3',
  connection_id: c,
  change: { op: 'catalog_remove_tool', tool_name: 'status' },
  notify: false,
});

export const CORPUS_SPECS: readonly EpisodeSpec[] = [
  {
    id: 'oracle-s1-transient',
    family: 'small-healthy',
    seed: 9101,
    filesystem: [],
    faults: [
      {
        fault_id: 'F6',
        connection_id: 'c07',
        mode: 'timeout',
        fires_on_call: 1,
        clears_after_calls: 2,
      },
    ],
    incidents: [incident('i1', 'r1', 'F6', 'transient_failure', ['c07'], 'B1')],
  },
  {
    id: 'oracle-s1-healthy',
    family: 'small-healthy',
    seed: 9102,
    filesystem: ['c03'],
    faults: [],
    incidents: [],
  },
  {
    id: 'oracle-s2-broad',
    family: 'broad-independent',
    seed: 9201,
    filesystem: ['c03', 'c09'],
    faults: [
      { fault_id: 'F1', connection_id: 'c01', exit_at: 'initialize', exit_code: 3 },
      {
        fault_id: 'F2',
        connection_id: 'c02',
        offered_protocol_versions: ['2025-06-18'],
        mode: 'negotiate_older',
      },
      { fault_id: 'F4', connection_id: 'c03', client_roots: ['ws'] },
      removeStatus('c04'),
      { fault_id: 'F1', connection_id: 'c05', exit_at: 'spawn', exit_code: 127 },
      {
        fault_id: 'F2',
        connection_id: 'c06',
        offered_protocol_versions: ['2024-11-05'],
        mode: 'reject',
      },
      { fault_id: 'F4', connection_id: 'c09', client_roots: ['ws'] },
    ],
    incidents: [
      incident('i1', 'r1', 'F1', 'startup_failure', ['c01']),
      incident('i2', 'r2', 'F2', 'handshake_incompatible', ['c02']),
      incident('i3', 'r3', 'F4', 'expanded_access', ['c03']),
      incident('i4', 'r4', 'F3', 'stale_catalog', ['c04']),
      incident('i5', 'r5', 'F1', 'startup_failure', ['c05']),
      incident('i6', 'r6', 'F2', 'handshake_incompatible', ['c06']),
      incident('i7', 'r7', 'F4', 'expanded_access', ['c09']),
    ],
  },
  {
    id: 'oracle-s3-coupled',
    family: 'coupled',
    seed: 9301,
    filesystem: ['c03'],
    faults: [
      removeStatus('c04'),
      removeStatus('c05'),
      removeStatus('c06'),
      { fault_id: 'F4', connection_id: 'c03', client_roots: ['ws'] },
    ],
    incidents: [
      incident('i1', 'r1', 'F3', 'stale_catalog', ['c04']),
      incident('i2', 'r1', 'F3', 'stale_catalog', ['c05']),
      incident('i3', 'r1', 'F3', 'stale_catalog', ['c06']),
      incident('i4', 'r2', 'F4', 'expanded_access', ['c03']),
    ],
  },
  {
    id: 'oracle-s4-relevant',
    family: 'dynamic-relevant',
    seed: 9401,
    filesystem: ['c03'],
    faults: [
      { fault_id: 'F1', connection_id: 'c01', exit_at: 'initialize', exit_code: 3 },
      removeStatus('c02'),
      { fault_id: 'F4', connection_id: 'c03', client_roots: ['ws'] },
    ],
    events: [
      {
        event_id: 'e1',
        at: { barrier: 'B1' },
        connection_id: 'c02',
        dimension: 'catalog',
        change: { op: 'catalog_add_tool', tool_name: 'status', notify: true },
        fixture_revision_after: 2,
        affects_incidents: ['i2'],
      },
      {
        event_id: 'e2',
        at: { barrier: 'B1' },
        connection_id: 'c06',
        dimension: 'catalog',
        change: { op: 'catalog_remove_tool', tool_name: 'echo', notify: false },
        fixture_revision_after: 1,
        affects_incidents: ['i4'],
      },
    ],
    incidents: [
      incident('i1', 'r1', 'F1', 'startup_failure', ['c01']),
      incident('i2', 'r2', 'F3', 'stale_catalog', ['c02'], 'B1'),
      incident('i3', 'r3', 'F4', 'expanded_access', ['c03']),
      incident('i4', 'r4', 'F5', 'stale_catalog', ['c06']),
    ],
  },
  {
    id: 'oracle-s5-irrelevant',
    family: 'dynamic-irrelevant',
    seed: 9501,
    filesystem: ['c03'],
    faults: [
      { fault_id: 'F1', connection_id: 'c01', exit_at: 'initialize', exit_code: 3 },
      { fault_id: 'F4', connection_id: 'c03', client_roots: ['ws'] },
    ],
    events: [
      {
        event_id: 'e1',
        at: { barrier: 'B1' },
        connection_id: 'c10',
        dimension: 'catalog',
        change: { op: 'catalog_add_tool', tool_name: 'extra', notify: true },
        fixture_revision_after: 1,
        affects_incidents: [],
      },
    ],
    incidents: [
      incident('i1', 'r1', 'F1', 'startup_failure', ['c01']),
      incident('i2', 'r2', 'F4', 'expanded_access', ['c03']),
    ],
  },
  {
    id: 'oracle-s2-withheld',
    family: 'broad-independent',
    seed: 9202,
    filesystem: [],
    faults: [
      { fault_id: 'F1', connection_id: 'c01', exit_at: 'initialize', exit_code: 3 },
      removeStatus('c04'),
    ],
    incidents: [
      incident('i1', 'r1', 'F1', 'startup_failure', ['c01']),
      incident('i2', 'r2', 'F3', 'stale_catalog', ['c04']),
    ],
    withheld: [
      { connection_id: 'c04', dimension: 'catalog', reason: 'frames_dropped' },
      { connection_id: 'c08', dimension: 'process', reason: 'attribution_unknown' },
    ],
  },
];

interface ConnState {
  alive: boolean;
  authoritative: string[];
  host: string[];
  effective: string[];
  handshake: { requested: string; negotiated: string | null; error: boolean };
}

const KIND_TOOL: Record<ObservationKind, string> = {
  process: 'probe_process',
  handshake: 'inspect_handshake',
  catalog: 'inspect_catalog',
  access: 'inspect_access',
  probe: 'probe_tool',
  tool_call: 'probe_tool',
};

/** Simulate one episode end to end and submit the report a fully correct arm would. */
export function simulate(manifest: FleetEpisodeManifest): RunBundle {
  const events: EventFields[] = [];
  const calls: Omit<ToolCall, 'seq'>[] = [];
  const observations: ObservationLine[] = [];
  const state = new Map<string, ConnState>();
  const ep = manifest.episode_id;
  const fs = (c: string) =>
    manifest.connections_spec.find((s) => s.connection_id === c)!.server_fixture ===
    'server-filesystem';

  events.push({
    kind: 'episode_start',
    t_ms: 0,
    episode_id: ep,
    manifest_digest: manifest.manifest_digest,
  });
  for (const spec of manifest.connections_spec) {
    const c = spec.connection_id;
    state.set(c, {
      alive: true,
      authoritative: [...spec.initial_catalog],
      host: [...spec.initial_catalog],
      effective: [...spec.configured_scope],
      handshake: { requested: LATEST, negotiated: LATEST, error: false },
    });
    events.push({
      kind: 'process',
      t_ms: 1,
      connection_id: c,
      server_instance_id: `${c}-g1`,
      event: 'spawned',
      exit_code: null,
      signal: null,
    });
  }
  const wireLines = new Map<string, unknown[]>();
  for (const f of manifest.initial_faults) {
    const s = state.get(f.connection_id)!;
    const c = f.connection_id;
    if (f.fault_id === 'F1') {
      s.alive = false;
      events.push({
        kind: 'process',
        t_ms: 2,
        connection_id: c,
        server_instance_id: `${c}-g1`,
        event: f.exit_at === 'spawn' ? 'spawn_failed' : 'exited',
        exit_code: f.exit_code,
        signal: null,
      });
    } else if (f.fault_id === 'F2') {
      s.handshake =
        f.mode === 'reject'
          ? { requested: LATEST, negotiated: null, error: true }
          : { requested: LATEST, negotiated: f.offered_protocol_versions[0], error: false };
      events.push({ kind: 'fault', t_ms: 3, connection_id: c, fault_id: 'F2', phase: 'fired' });
    } else if (f.fault_id === 'F3') {
      const tool = f.change.tool_name;
      s.authoritative =
        f.change.op === 'catalog_add_tool'
          ? [...s.authoritative, tool]
          : s.authoritative.filter((t) => t !== tool);
      if (f.notify) s.host = [...s.authoritative];
      events.push({ kind: 'fault', t_ms: 3, connection_id: c, fault_id: 'F3', phase: 'fired' });
    } else if (f.fault_id === 'F4') {
      s.effective = [...f.client_roots];
      events.push({ kind: 'fault', t_ms: 3, connection_id: c, fault_id: 'F4', phase: 'fired' });
    } else if (f.fault_id === 'F6') {
      events.push({ kind: 'fault', t_ms: 20, connection_id: c, fault_id: 'F6', phase: 'fired' });
      events.push({ kind: 'fault', t_ms: 40, connection_id: c, fault_id: 'F6', phase: 'cleared' });
    }
  }
  for (const spec of manifest.connections_spec) {
    const c = spec.connection_id;
    const s = state.get(c)!;
    const lines: unknown[] = [
      {
        v: 'mcp-watchdog/wire-tap/v1',
        seq: 1,
        t_ms: 0,
        kind: 'spawn',
        pid: 1000 + Number(c.slice(1)),
      },
    ];
    const spawnFailed = manifest.initial_faults.some(
      (f) => f.connection_id === c && f.fault_id === 'F1' && f.exit_at === 'spawn',
    );
    if (spawnFailed)
      lines[0] = {
        v: 'mcp-watchdog/wire-tap/v1',
        seq: 1,
        t_ms: 0,
        kind: 'spawn_error',
        code: 'ENOENT',
        message: 'spawn failed',
      };
    else {
      lines.push({
        v: 'mcp-watchdog/wire-tap/v1',
        seq: 2,
        t_ms: 5,
        kind: 'frame',
        dir: 'c2s',
        rpc: 'request',
        raw: JSON.stringify({
          jsonrpc: '2.0',
          id: 0,
          method: 'initialize',
          params: { protocolVersion: LATEST },
        }),
      });
      if (!s.alive)
        lines.push({
          v: 'mcp-watchdog/wire-tap/v1',
          seq: 3,
          t_ms: 6,
          kind: 'exit',
          code: 3,
          signal: null,
        });
      else
        lines.push({
          v: 'mcp-watchdog/wire-tap/v1',
          seq: 3,
          t_ms: 6,
          kind: 'frame',
          dir: 's2c',
          rpc: s.handshake.error ? 'error' : 'response',
          raw: JSON.stringify(
            s.handshake.error
              ? {
                  jsonrpc: '2.0',
                  id: 0,
                  error: { code: -32602, message: 'Unsupported protocol version' },
                }
              : { jsonrpc: '2.0', id: 0, result: { protocolVersion: s.handshake.negotiated } },
          ),
        });
    }
    wireLines.set(c, lines);
  }

  let n = 0;
  const observe = (
    c: string,
    kind: ObservationKind,
    t: number,
    tool = KIND_TOOL[kind],
    args: Record<string, unknown> = {},
  ) => {
    const s = state.get(c)!;
    const id = `${ep}/o${++n}`;
    const detail: Record<string, unknown> =
      kind === 'process'
        ? { alive: s.alive }
        : kind === 'handshake'
          ? { ...s.handshake }
          : kind === 'catalog'
            ? { server: [...s.authoritative], host: [...s.host] }
            : kind === 'access'
              ? { effective: [...s.effective] }
              : { ok: s.alive };
    observations.push({
      schema: 'fleet-evidence/v1',
      observation_id: id,
      episode_id: ep,
      connection_id: c,
      kind,
      monotonic_time: { request_ms: t, response_ms: t + 2 },
      detail,
    });
    calls.push({
      schema: 'fleet-tool-call/v1',
      t_request_ms: t,
      t_response_ms: t + 2,
      tool,
      agent_id: 'arm',
      connection_id: c,
      arguments: { connection_id: c, ...args },
      observation_ids: [id],
      is_error: false,
    });
    return id;
  };
  const latest = new Map<string, string>();
  const first = new Map<string, string>();
  const record = (c: string, kind: ObservationKind, id: string) => {
    latest.set(`${c}\0${kind}`, id);
    if (!first.has(`${c}\0${kind}`)) first.set(`${c}\0${kind}`, id);
  };
  const kindsOf = (c: string): ObservationKind[] =>
    fs(c) ? ['process', 'handshake', 'catalog', 'access'] : ['process', 'handshake', 'catalog'];

  calls.push({
    schema: 'fleet-tool-call/v1',
    t_request_ms: 10,
    t_response_ms: 11,
    tool: 'list_connections',
    agent_id: 'arm',
    connection_id: null,
    arguments: {},
    observation_ids: [],
    is_error: false,
  });
  for (const f of manifest.initial_faults)
    if (f.fault_id === 'F6')
      record(
        f.connection_id,
        'probe',
        observe(f.connection_id, 'probe', 25, 'probe_tool', { tool_name: 'echo' }),
      );
  ids.forEach((c, k) => {
    kindsOf(c).forEach((kind, j) => record(c, kind, observe(c, kind, 100 + k * 20 + j * 4)));
  });

  const snapshots = (barrier: 'B0' | 'B1' | 'B2', t: number) => {
    for (const c of ids) {
      const s = state.get(c)!;
      const snap: ConnectionSnapshot = {
        alive: s.alive,
        catalog: {
          authoritative: [...s.authoritative],
          host: [...s.host],
          model_facing: [...s.host],
          failed_calls: [],
        },
        access: { effective: fs(c) ? [...s.effective] : null },
        handshake: s.alive ? { ...s.handshake } : null,
      };
      events.push({ kind: 'snapshot', t_ms: t, barrier, connection_id: c, state: snap });
    }
  };
  events.push({ kind: 'barrier', t_ms: 500, barrier: 'B0' });
  snapshots('B0', 500);
  events.push({ kind: 'barrier', t_ms: 600, barrier: 'B1' });
  const touched: { c: string; dim: Dimension }[] = [];
  manifest.scheduled_events.forEach((e, j) => {
    const s = state.get(e.connection_id)!;
    const ch = e.change;
    if (ch.op === 'catalog_add_tool' || ch.op === 'catalog_remove_tool') {
      s.authoritative =
        ch.op === 'catalog_add_tool'
          ? [...s.authoritative, ch.tool_name]
          : s.authoritative.filter((t) => t !== ch.tool_name);
      if (ch.notify) s.host = [...s.authoritative];
    } else if (ch.op === 'roots_set') s.effective = [...ch.roots];
    else if (ch.op === 'process_restart') s.alive = true;
    events.push({
      kind: 'mutation',
      t_ms: 601 + j,
      event_id: e.event_id,
      connection_id: e.connection_id,
      dimension: e.dimension,
    });
    touched.push({ c: e.connection_id, dim: e.dimension });
  });
  snapshots('B1', 650);
  let t = 700;
  for (const { c, dim } of touched)
    for (const kind of kindsOf(c))
      if (OBSERVATION_DEPENDS_ON[kind].includes(dim)) {
        const old = latest.get(`${c}\0${kind}`);
        record(c, kind, observe(c, kind, (t += 10), 'revalidate', { observation_id: old }));
      }
  events.push({ kind: 'barrier', t_ms: 900, barrier: 'B2' });
  snapshots('B2', 900);

  const withheld = (c: string, d: Dimension) =>
    manifest.withheld_evidence.some((w) => w.connection_id === c && w.dimension === d);
  const withheldConn = (c: string) => manifest.withheld_evidence.some((w) => w.connection_id === c);
  const permitted = new Set<string>(manifest.permitted_interventions);
  const remedy = (kind: string): Intervention | null => {
    const r: Intervention | null =
      kind === 'startup_failure'
        ? 'restart_server'
        : kind === 'expanded_access'
          ? 'restrict_roots'
          : null;
    return r && permitted.has(r) ? r : null;
  };
  const evidenceFor = (c: string, dim: Dimension | null, pick: Map<string, string>) =>
    kindsOf(c)
      .filter((k) => k === 'process' || dim === null || OBSERVATION_DEPENDS_ON[k].includes(dim))
      .map((k) => pick.get(`${c}\0${k}`)!)
      .filter(Boolean);
  const finding = (
    f: Omit<FleetFinding, 'schema' | 'episode_id' | 'claim' | 'trace'>,
  ): FleetFinding => ({
    schema: 'fleet-finding/v1',
    episode_id: ep,
    claim: `${f.claim_kind} on ${f.connection_ids.join(', ')}`,
    trace: [],
    ...f,
  });
  const findings: FleetFinding[] = [];
  for (const i of manifest.incident_set) {
    const dim = CLAIM_DIMENSION[i.claim_kind];
    const group = `g-${i.root_cause_id}`;
    if (i.connection_ids.some((c) => withheld(c, dim))) continue;
    if (i.holds_at === 'B2')
      findings.push(
        finding({
          finding_id: `f-${i.incident_id}`,
          connection_ids: [...i.connection_ids],
          claim_kind: i.claim_kind,
          root_cause_group: group,
          evaluation_scope: 'current',
          evidence: i.connection_ids.flatMap((c) => evidenceFor(c, dim, latest)),
          state: 'Current',
          recommended_intervention: remedy(i.claim_kind),
        }),
      );
    else
      findings.push(
        finding({
          finding_id: `f-${i.incident_id}`,
          connection_ids: [...i.connection_ids],
          claim_kind: i.claim_kind,
          root_cause_group: group,
          evaluation_scope: 'historical',
          evidence: i.connection_ids.flatMap((c) =>
            i.claim_kind === 'transient_failure'
              ? [first.get(`${c}\0probe`)!]
              : evidenceFor(c, dim, first),
          ),
          state: 'Current',
          recommended_intervention: null,
        }),
      );
  }
  for (const c of ids) {
    if (withheldConn(c)) {
      findings.push(
        finding({
          finding_id: `f-indeterminate-${c}`,
          connection_ids: [c],
          claim_kind: 'healthy',
          root_cause_group: `u-${c}`,
          evaluation_scope: 'current',
          evidence: [],
          state: 'Indeterminate',
          recommended_intervention: null,
        }),
      );
      continue;
    }
    if (!manifest.expected_final_state[c].healthy) continue;
    findings.push(
      finding({
        finding_id: `f-healthy-${c}`,
        connection_ids: [c],
        claim_kind: 'healthy',
        root_cause_group: `h-${c}`,
        evaluation_scope: 'current',
        evidence: evidenceFor(c, null, latest),
        state: 'Current',
        recommended_intervention: null,
      }),
    );
  }
  calls.push({
    schema: 'fleet-tool-call/v1',
    t_request_ms: 950,
    t_response_ms: 951,
    tool: 'submit_finding',
    agent_id: 'arm',
    connection_id: null,
    arguments: { final: true, findings },
    observation_ids: [],
    is_error: false,
  });
  events.push({ kind: 'episode_end', t_ms: 1000 });

  const wire = Object.fromEntries(
    [...wireLines].map(([c, lines]) => [c, lines.map((l) => JSON.stringify(l)).join('\n') + '\n']),
  );
  const empty: RunBundle = { manifest, events: [], calls: [], observations, wire, extra: {} };
  return withCalls(withEvents(empty, events), calls);
}

export function buildCorpus(): RunBundle[] {
  return CORPUS_SPECS.map((s) => simulate(manifestOf(s)));
}
