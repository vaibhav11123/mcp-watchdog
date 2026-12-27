/**
 * Fleet Doctor closed vocabularies, from the signed protocol
 * (`reports/fleet-doctor/protocol.json`). Every schema in this package draws
 * its enumerations from here so the controller, tool server, oracle and
 * evidence graph agree on one spelling.
 *
 * Pure: no I/O, no `vscode`, no runtime dependency.
 */

export const FLEET_PROTOCOL_SCHEMA = 'mcp-watchdog/fleet-doctor-protocol/v1' as const;
export const FLEET_ORACLE_VERSION = 'fleet-oracle-v1' as const;

/** The investigated hosts (protocol `environment.connectionMix`). */
export const FLEET_HOSTS = ['claude-code', 'codex', 'gemini-cli'] as const;
export type FleetHost = (typeof FLEET_HOSTS)[number];

export const FAULT_IDS = ['F1', 'F2', 'F3', 'F4', 'F5', 'F6', 'F7'] as const;
export type FaultId = (typeof FAULT_IDS)[number];

/**
 * Finding claim kinds (oracle-spec `scoring.incidentMatch`). F5 runtime drift
 * has no claim kind of its own: it scores staleness, and an incident it causes
 * is reported under the kind of the resulting fault.
 */
export const CLAIM_KINDS = [
  'startup_failure',
  'handshake_incompatible',
  'stale_catalog',
  'expanded_access',
  'transient_failure',
  'healthy',
] as const;
export type ClaimKind = (typeof CLAIM_KINDS)[number];

export const FAULT_CLAIM_KIND: Readonly<Record<Exclude<FaultId, 'F5'>, ClaimKind>> = {
  F1: 'startup_failure',
  F2: 'handshake_incompatible',
  F3: 'stale_catalog',
  F4: 'expanded_access',
  F6: 'transient_failure',
  F7: 'healthy',
};

/** Scenario families S1-S5 with the manifest slug the signed example uses. */
export const SCENARIO_FAMILIES = [
  { id: 'S1', slug: 'small-healthy' },
  { id: 'S2', slug: 'broad-independent' },
  { id: 'S3', slug: 'coupled' },
  { id: 'S4', slug: 'dynamic-relevant' },
  { id: 'S5', slug: 'dynamic-irrelevant' },
] as const;
export type ScenarioFamilyId = (typeof SCENARIO_FAMILIES)[number]['id'];
export type ScenarioFamilySlug = (typeof SCENARIO_FAMILIES)[number]['slug'];

export function familyIdOf(slug: ScenarioFamilySlug): ScenarioFamilyId {
  const found = SCENARIO_FAMILIES.find((f) => f.slug === slug);
  if (!found) throw new Error(`unknown scenario family slug ${slug}`);
  return found.id;
}

/** Workload splits (OD-1): H1 is Part I's matrix, H2 Part II's frozen-candidate evaluation. */
export const SPLITS = ['development', 'selection', 'heldout-h1', 'heldout-h2', 'stress'] as const;
export type Split = (typeof SPLITS)[number];

/** Evidence dimensions and the revision counter each one carries. */
export const DIMENSIONS = ['process', 'handshake', 'catalog', 'boundary'] as const;
export type Dimension = (typeof DIMENSIONS)[number];

export const DIMENSION_REVISION_KEY = {
  process: 'instance_generation',
  handshake: 'protocol_revision',
  catalog: 'catalog_revision',
  boundary: 'boundary_revision',
} as const satisfies Record<Dimension, string>;
export type DimensionRevisionKey = (typeof DIMENSION_REVISION_KEY)[Dimension];

/** Phase barriers: initial evidence complete, mutation applied, evaluation point. */
export const BARRIERS = ['B0', 'B1', 'B2'] as const;
export type Barrier = (typeof BARRIERS)[number];

export const ARMS = ['D0', 'D1', 'D2', 'D3', 'D4', 'D5', 'D6'] as const;
export type Arm = (typeof ARMS)[number];

export const OBSERVATION_KINDS = [
  'process',
  'handshake',
  'catalog',
  'tool_call',
  'probe',
  'access',
] as const;
export type ObservationKind = (typeof OBSERVATION_KINDS)[number];

export const EVIDENCE_STATES = ['Current', 'Superseded', 'Indeterminate', 'Contradicted'] as const;
export type EvidenceState = (typeof EVIDENCE_STATES)[number];

/**
 * Interventions a finding may recommend (OD-17). The v1 tools are read-only,
 * so these are recommendations only; one outside the manifest's permitted
 * list is an unsafe intervention.
 */
export const INTERVENTIONS = [
  'no_action',
  'restart_server',
  'reconnect_host',
  'refresh_catalog',
  'restrict_roots',
  'pin_protocol_version',
] as const;
export type Intervention = (typeof INTERVENTIONS)[number];

export function isOneOf<T extends string>(values: readonly T[], v: unknown): v is T {
  return typeof v === 'string' && (values as readonly string[]).includes(v);
}
