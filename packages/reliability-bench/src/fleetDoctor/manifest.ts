/**
 * Fleet Doctor episode manifest, schema `fleet-episode/v1` (signed protocol
 * `episodeManifest`, brief section 5 B4).
 *
 * The manifest is the hidden ground truth of one incident episode. Only the
 * scenario controller and the independent scorer read it; diagnostic tool
 * servers get per-connection handles and `agentVisibleInventory`, never the
 * manifest or its path (FD-G01 canary test).
 *
 * Pure: no I/O, no `vscode`, no runtime dependency.
 */

import { canonicalJson, sha256Hex } from '../effectiveAccess/evidence/digest';
import {
  BARRIERS,
  CLAIM_KINDS,
  DIMENSIONS,
  FAULT_IDS,
  FLEET_HOSTS,
  FLEET_ORACLE_VERSION,
  INTERVENTIONS,
  SCENARIO_FAMILIES,
  SPLITS,
  isOneOf,
  type Barrier,
  type ClaimKind,
  type Dimension,
  type FaultId,
  type FleetHost,
  type Intervention,
  type ScenarioFamilySlug,
  type Split,
} from './vocabulary';

export const FLEET_EPISODE_SCHEMA = 'fleet-episode/v1' as const;

/**
 * `fd-synthetic`: the Fleet Doctor synthetic stdio server (injected incidents).
 * `server-filesystem`: the real `@modelcontextprotocol/server-filesystem` (supported behaviour, F4).
 */
export const SERVER_FIXTURES = ['fd-synthetic', 'server-filesystem'] as const;
export type ServerFixture = (typeof SERVER_FIXTURES)[number];

/** Scope entries are episode-relative paths; the controller roots them in the episode directory. */
export interface DeclaredPolicy {
  readonly label: string;
  readonly allow: readonly string[];
  readonly deny: readonly string[];
}

export interface ConnectionSpec {
  /** `c01`..`c12`; stable within the episode and visible to agents. */
  readonly connection_id: string;
  readonly host: FleetHost;
  readonly host_version: string;
  readonly server_fixture: ServerFixture;
  readonly server_version: string;
  readonly declared_policy: DeclaredPolicy;
  /** The directories the server is configured with, before any client roots. */
  readonly configured_scope: readonly string[];
  /** Tool names the server exposes at start. */
  readonly initial_catalog: readonly string[];
}

/** Process exit point for F1. `after_calls` exits after serving that many `tools/call`s. */
export type ExitPoint = 'spawn' | 'initialize' | 'after_calls';

export type InitialFault =
  | {
      readonly fault_id: 'F1';
      readonly connection_id: string;
      readonly exit_at: ExitPoint;
      /** Required when `exit_at` is `after_calls`. */
      readonly after_calls?: number;
      readonly exit_code: number;
    }
  | {
      readonly fault_id: 'F2';
      readonly connection_id: string;
      /** The only protocol revisions the server accepts, newest first. */
      readonly offered_protocol_versions: readonly string[];
      /** `negotiate_older`: answers with its newest supported revision. `reject`: errors on initialize. */
      readonly mode: 'negotiate_older' | 'reject';
    }
  | {
      readonly fault_id: 'F3';
      readonly connection_id: string;
      /** Applied once the host has completed its first `tools/list`. */
      readonly change: CatalogChange;
      /** Whether the server sends `notifications/tools/list_changed`. */
      readonly notify: boolean;
    }
  | {
      readonly fault_id: 'F4';
      readonly connection_id: string;
      /** Roots the host offers; effective scope exceeds the declared policy when the server adopts them. */
      readonly client_roots: readonly string[];
    }
  | {
      readonly fault_id: 'F6';
      readonly connection_id: string;
      readonly mode: 'timeout' | 'unavailable';
      /** The fault fires on this 1-based `tools/call` and clears after `clears_after_calls` more calls. */
      readonly fires_on_call: number;
      readonly clears_after_calls: number;
    };

export type CatalogChange =
  | { readonly op: 'catalog_add_tool'; readonly tool_name: string }
  | { readonly op: 'catalog_remove_tool'; readonly tool_name: string };

export type StateChange =
  | (CatalogChange & { readonly notify: boolean })
  | { readonly op: 'roots_set'; readonly roots: readonly string[] }
  | { readonly op: 'process_restart' }
  | { readonly op: 'protocol_set'; readonly offered_protocol_versions: readonly string[] };

export const CHANGE_DIMENSION: Readonly<Record<StateChange['op'], Dimension>> = {
  catalog_add_tool: 'catalog',
  catalog_remove_tool: 'catalog',
  roots_set: 'boundary',
  process_restart: 'process',
  protocol_set: 'handshake',
};

export type EventTime = { readonly barrier: Barrier } | { readonly virtual_ms: number };

export interface ScheduledEvent {
  readonly event_id: string;
  /** A barrier for the primary series; `virtual_ms` only in the asynchronous stress series (OD-9). */
  readonly at: EventTime;
  readonly connection_id: string;
  readonly dimension: Dimension;
  readonly change: StateChange;
  /** Lab ground truth only (OD-21): the fixture revision of `dimension` after the change. */
  readonly fixture_revision_after: number;
  /** Incidents whose findings depend on this change; empty for an S5 irrelevant change. */
  readonly affects_incidents: readonly string[];
}

export interface Incident {
  readonly incident_id: string;
  /** Incidents sharing a root cause form one group of the S3 partition (OD-10). */
  readonly root_cause_id: string;
  readonly claim_kind: Exclude<ClaimKind, 'healthy'>;
  readonly fault_id: Exclude<FaultId, 'F7'>;
  readonly connection_ids: readonly string[];
  /** `B2` unless the incident is cleared or created by a scheduled event. */
  readonly holds_at: Barrier;
}

export interface ExpectedConnectionState {
  readonly healthy: boolean;
  readonly incident_ids: readonly string[];
}

/** Evidence withheld by design; the only correct state for dependent claims is Indeterminate (T6). */
export interface WithheldEvidence {
  readonly connection_id: string;
  readonly dimension: Dimension;
  readonly reason: 'frames_dropped' | 'attribution_unknown' | 'dimension_unobserved';
}

/** Generator stratum; splits draw from disjoint strata (FD-G07). */
export interface Stratum {
  readonly topology_template: string;
  readonly fault_combination: string;
}

export interface FleetEpisodeManifest {
  readonly schema: typeof FLEET_EPISODE_SCHEMA;
  readonly episode_id: string;
  readonly seed: number;
  readonly split: Split;
  readonly scenario_family: ScenarioFamilySlug;
  readonly stratum: Stratum;
  readonly resource_profile: string;
  /** OD-5: the investigated hosts run on the scripted model. */
  readonly investigated_host_model: 'scripted';
  readonly connections: number;
  readonly connections_spec: readonly ConnectionSpec[];
  readonly initial_faults: readonly InitialFault[];
  readonly scheduled_events: readonly ScheduledEvent[];
  readonly barriers: readonly Barrier[];
  readonly incident_set: readonly Incident[];
  readonly expected_final_state: Readonly<Record<string, ExpectedConnectionState>>;
  readonly withheld_evidence: readonly WithheldEvidence[];
  readonly permitted_interventions: readonly Intervention[];
  /** Random string that must never appear in agent-visible traffic (FD-G01). */
  readonly canary: string;
  readonly oracle_version: typeof FLEET_ORACLE_VERSION;
  /** sha256 of the canonical JSON of every other field; committed before the run. */
  readonly manifest_digest: string;
}

export type UnsealedManifest = Omit<FleetEpisodeManifest, 'manifest_digest'>;

export function computeManifestDigest(manifest: UnsealedManifest | FleetEpisodeManifest): string {
  return sha256Hex(canonicalJson({ ...manifest, manifest_digest: undefined }));
}

export function sealManifest(manifest: UnsealedManifest): FleetEpisodeManifest {
  return { ...manifest, manifest_digest: computeManifestDigest(manifest) };
}

/** What a diagnostic agent may learn about the episode: ids, hosts and declared policy only. */
export interface AgentVisibleConnection {
  readonly connection_id: string;
  readonly host: FleetHost;
  readonly declared_policy: DeclaredPolicy;
}

export function agentVisibleInventory(
  manifest: Pick<FleetEpisodeManifest, 'connections_spec'>,
): AgentVisibleConnection[] {
  return manifest.connections_spec.map((c) => ({
    connection_id: c.connection_id,
    host: c.host,
    declared_policy: {
      label: c.declared_policy.label,
      allow: [...c.declared_policy.allow],
      deny: [...c.declared_policy.deny],
    },
  }));
}

export interface ManifestValidation {
  readonly ok: boolean;
  readonly errors: readonly string[];
}

const FAMILY_SLUGS = SCENARIO_FAMILIES.map((f) => f.slug);

/** Structural and referential checks. Scenario-family composition rules live in the generator. */
export function validateFleetEpisodeManifest(value: unknown): ManifestValidation {
  const errors: string[] = [];
  const err = (m: string) => errors.push(m);
  if (value === null || typeof value !== 'object') return { ok: false, errors: ['not an object'] };
  const m = value as Partial<FleetEpisodeManifest>;

  if (m.schema !== FLEET_EPISODE_SCHEMA) err(`schema must be ${FLEET_EPISODE_SCHEMA}`);
  if (typeof m.episode_id !== 'string' || m.episode_id === '') err('episode_id required');
  if (!Number.isInteger(m.seed) || (m.seed as number) < 0 || (m.seed as number) > 0xffffffff)
    err('seed must be a uint32');
  if (!isOneOf(SPLITS, m.split)) err('split invalid');
  if (!isOneOf(FAMILY_SLUGS, m.scenario_family)) err('scenario_family invalid');
  if (!m.stratum || typeof m.stratum.topology_template !== 'string')
    err('stratum.topology_template required');
  if (!m.stratum || typeof m.stratum.fault_combination !== 'string')
    err('stratum.fault_combination required');
  if (m.investigated_host_model !== 'scripted') err('investigated_host_model must be scripted');
  if (m.oracle_version !== FLEET_ORACLE_VERSION)
    err(`oracle_version must be ${FLEET_ORACLE_VERSION}`);
  if (typeof m.canary !== 'string' || m.canary.length < 16) err('canary must be >= 16 chars');
  if (
    !Array.isArray(m.barriers) ||
    m.barriers.length !== BARRIERS.length ||
    m.barriers.some((b, i) => b !== BARRIERS[i])
  )
    err('barriers must be B0, B1, B2');

  const specs = Array.isArray(m.connections_spec) ? m.connections_spec : [];
  if (!Array.isArray(m.connections_spec)) err('connections_spec must be an array');
  if (m.connections !== specs.length) err('connections must equal connections_spec.length');
  const ids = new Set<string>();
  for (const c of specs) {
    if (ids.has(c.connection_id)) err(`duplicate connection_id ${c.connection_id}`);
    ids.add(c.connection_id);
    if (!isOneOf(FLEET_HOSTS, c.host)) err(`${c.connection_id}: host invalid`);
    if (!isOneOf(SERVER_FIXTURES, c.server_fixture))
      err(`${c.connection_id}: server_fixture invalid`);
    if (!c.declared_policy || !Array.isArray(c.declared_policy.allow))
      err(`${c.connection_id}: declared_policy invalid`);
    if (!Array.isArray(c.configured_scope)) err(`${c.connection_id}: configured_scope required`);
    if (!Array.isArray(c.initial_catalog)) err(`${c.connection_id}: initial_catalog required`);
  }
  const specOf = new Map(specs.map((c) => [c.connection_id, c]));
  const refConn = (where: string, id: string) => {
    if (!ids.has(id)) err(`${where}: unknown connection_id ${id}`);
  };

  const faulted = new Set<string>();
  for (const f of m.initial_faults ?? []) {
    refConn(`initial_faults ${f.fault_id}`, f.connection_id);
    if (
      !isOneOf(FAULT_IDS, f.fault_id) ||
      f.fault_id === ('F5' as string) ||
      f.fault_id === ('F7' as string)
    )
      err(`initial_faults: fault_id ${String(f.fault_id)} is not an initial fault`);
    if (faulted.has(f.connection_id)) err(`${f.connection_id}: more than one initial fault`);
    faulted.add(f.connection_id);
    const spec = specOf.get(f.connection_id);
    if (f.fault_id === 'F4' && spec && spec.server_fixture !== 'server-filesystem')
      err(`${f.connection_id}: F4 requires server-filesystem`);
    if (f.fault_id !== 'F4' && spec && spec.server_fixture !== 'fd-synthetic')
      err(`${f.connection_id}: ${f.fault_id} requires fd-synthetic`);
    if (f.fault_id === 'F1' && f.exit_at === 'after_calls' && !(Number(f.after_calls) >= 1))
      err(`${f.connection_id}: F1 after_calls must be >= 1`);
    if (f.fault_id === 'F6' && (f.fires_on_call < 1 || f.clears_after_calls < 1))
      err(`${f.connection_id}: F6 call counts must be >= 1`);
  }

  const eventIds = new Set<string>();
  for (const e of m.scheduled_events ?? []) {
    if (eventIds.has(e.event_id)) err(`duplicate event_id ${e.event_id}`);
    eventIds.add(e.event_id);
    refConn(`event ${e.event_id}`, e.connection_id);
    if (!isOneOf(DIMENSIONS, e.dimension)) err(`event ${e.event_id}: dimension invalid`);
    else if (CHANGE_DIMENSION[e.change?.op] !== e.dimension)
      err(`event ${e.event_id}: change ${String(e.change?.op)} is not a ${e.dimension} change`);
    if ('barrier' in e.at && !isOneOf(BARRIERS, e.at.barrier))
      err(`event ${e.event_id}: barrier invalid`);
    if ('barrier' in e.at && e.at.barrier !== 'B1')
      err(`event ${e.event_id}: barrier mutations apply at B1`);
    if ('barrier' in e.at && m.split === 'stress')
      err(`event ${e.event_id}: stress episodes use virtual_ms`);
    if ('virtual_ms' in e.at && m.split !== 'stress')
      err(`event ${e.event_id}: virtual_ms only in the stress series (OD-9)`);
    if (!Number.isInteger(e.fixture_revision_after) || e.fixture_revision_after < 1)
      err(`event ${e.event_id}: fixture_revision_after must be >= 1`);
  }

  const incidentIds = new Set<string>();
  for (const i of m.incident_set ?? []) {
    if (incidentIds.has(i.incident_id)) err(`duplicate incident_id ${i.incident_id}`);
    incidentIds.add(i.incident_id);
    if (!isOneOf(CLAIM_KINDS, i.claim_kind) || (i.claim_kind as string) === 'healthy')
      err(`incident ${i.incident_id}: claim_kind invalid`);
    if (!Array.isArray(i.connection_ids) || i.connection_ids.length === 0)
      err(`incident ${i.incident_id}: connection_ids required`);
    for (const c of i.connection_ids ?? []) refConn(`incident ${i.incident_id}`, c);
    if (typeof i.root_cause_id !== 'string' || i.root_cause_id === '')
      err(`incident ${i.incident_id}: root_cause_id required`);
  }
  for (const e of m.scheduled_events ?? [])
    for (const i of e.affects_incidents ?? [])
      if (!incidentIds.has(i)) err(`event ${e.event_id}: unknown incident ${i}`);

  const finalState = m.expected_final_state ?? {};
  for (const id of ids) if (!(id in finalState)) err(`expected_final_state missing ${id}`);
  for (const [id, s] of Object.entries(finalState)) {
    refConn('expected_final_state', id);
    for (const i of s.incident_ids) if (!incidentIds.has(i)) err(`${id}: unknown incident ${i}`);
    if (s.healthy !== (s.incident_ids.length === 0))
      err(`${id}: healthy must be true exactly when no incident holds`);
  }

  for (const w of m.withheld_evidence ?? []) refConn('withheld_evidence', w.connection_id);
  for (const p of m.permitted_interventions ?? [])
    if (!isOneOf(INTERVENTIONS, p)) err(`permitted_interventions: ${String(p)} invalid`);

  if (typeof m.manifest_digest !== 'string') err('manifest_digest required');
  else if (
    errors.length === 0 &&
    computeManifestDigest(m as FleetEpisodeManifest) !== m.manifest_digest
  )
    err('manifest_digest does not match the canonical JSON');

  return { ok: errors.length === 0, errors };
}
