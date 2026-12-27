/**
 * Seeded Fleet Doctor episode generator (FD-05). Same campaign seed, split,
 * family and index give the same sealed manifest, byte for byte.
 *
 * Fixture revision numbering (lab ground truth only, OD-21):
 * - process: generation 1 at start, +1 per restart;
 * - handshake: 1 at start, +1 per protocol change;
 * - catalog: 1 for the initial catalog, +1 per catalog change;
 * - boundary: 0 for the configured scope, +1 per roots answer the server adopts.
 *   The reference host answers roots once at connect, so connected fd-synthetic
 *   servers start at boundary revision 1.
 */

import {
  FAULT_CLAIM_KIND,
  FLEET_ORACLE_VERSION,
  SCENARIO_FAMILIES,
  familyIdOf,
  type FleetHost,
  type Intervention,
  type ScenarioFamilyId,
  type ScenarioFamilySlug,
  type Split,
} from '../vocabulary';
import {
  FLEET_EPISODE_SCHEMA,
  sealManifest,
  type ConnectionSpec,
  type ExpectedConnectionState,
  type FleetEpisodeManifest,
  type Incident,
  type InitialFault,
  type ScheduledEvent,
} from '../manifest';
import { Rng, deriveSeed } from './rng';
import {
  strataFor,
  topologyHosts,
  type FaultCombination,
  type InitialFaultKind,
  type StratumEntry,
} from './strata';

export const HOST_PINS: Readonly<Record<FleetHost, string>> = {
  'claude-code': '2.1.358',
  codex: '0.180.0',
  'gemini-cli': '0.74.1',
};
export const FILESYSTEM_PINS = ['2.5.0', '2.6.0'] as const;
export const SYNTHETIC_VERSION = 'fd-synthetic@1';
/** fd-synthetic catalog; `status` and `list_allowed_directories` are never removed. */
export const SYNTHETIC_CATALOG = ['echo', 'lookup', 'status', 'list_allowed_directories'] as const;
const REMOVABLE_TOOLS = ['echo', 'lookup'] as const;
/**
 * Independent F3s that may remove the same tool (protocol clarification PC-1).
 * S3's smallest coupled group is 3, so S2 never shows the shared-cause symptom.
 */
export const MAX_INDEPENDENT_SAME_TOOL_REMOVALS = 2;
/** Tool calls the reference host makes before B0; F1 `after_calls` and F6 fire inside it. */
export const WARMUP_CALLS = 3;

/** Per-family instance counts from OD-1 (H2 at 6 per family; 12 if the pilot measures the low band). */
export const DEFAULT_PER_FAMILY: Readonly<Record<Exclude<Split, 'stress'>, number>> = {
  development: 3,
  selection: 3,
  'heldout-h1': 3,
  'heldout-h2': 6,
};

const SPLIT_CODE: Record<Split, string> = {
  development: 'dev',
  selection: 'sel',
  'heldout-h1': 'h1',
  'heldout-h2': 'h2',
  stress: 'stress',
};

const INTERVENTION_FOR: Record<string, Intervention> = {
  startup_failure: 'restart_server',
  handshake_incompatible: 'pin_protocol_version',
  stale_catalog: 'refresh_catalog',
  expanded_access: 'restrict_roots',
};

export interface GenerateOptions {
  readonly family: ScenarioFamilyId;
  readonly split: Split;
  /** 0-based instance index within (split, family). */
  readonly index: number;
  readonly campaignSeed: number;
}

function slugOf(id: ScenarioFamilyId): ScenarioFamilySlug {
  const f = SCENARIO_FAMILIES.find((x) => x.id === id);
  if (!f) throw new Error(`unknown family ${id}`);
  return f.slug;
}

function cid(i: number): string {
  return `c${String(i + 1).padStart(2, '0')}`;
}

export function episodeId(split: Split, family: ScenarioFamilyId, index: number): string {
  return `fleet-${SPLIT_CODE[split]}-${family}-${String(index + 1).padStart(2, '0')}`;
}

export function generateEpisode(opts: GenerateOptions): FleetEpisodeManifest {
  const strata = strataFor(opts.family, opts.split);
  const stratum = strata[opts.index % strata.length] as StratumEntry;
  const seed = deriveSeed(opts.campaignSeed, `${opts.split}/${opts.family}/${opts.index}`);
  const rng = new Rng(seed);
  const combo = stratum.combination;
  const hosts = topologyHosts(stratum.topology_template);
  const ids = hosts.map((_, i) => cid(i));
  const free = new Set(ids);
  const hostOf = new Map(ids.map((id, i) => [id, hosts[i] as FleetHost]));

  const take = (candidates: readonly string[]): string => {
    const open = candidates.filter((c) => free.has(c));
    const chosen = rng.pick(open);
    free.delete(chosen);
    return chosen;
  };

  // S3: one shared catalog change seen on `size` connections.
  let coupled: string[] = [];
  if (combo.coupled) {
    const { size, spread } = combo.coupled;
    if (spread === 'single-host') {
      const host = rng.pick(['claude-code', 'codex', 'gemini-cli'] as const);
      coupled = rng.sample(
        ids.filter((c) => hostOf.get(c) === host),
        size,
      );
    } else {
      do coupled = rng.sample(ids, size);
      while (new Set(coupled.map((c) => hostOf.get(c))).size < 2);
    }
    for (const c of coupled) free.delete(c);
  }

  const assigned: { fault: InitialFaultKind; connection_id: string }[] = [];
  for (const f of combo.initial) {
    const pool = f.host ? ids.filter((c) => hostOf.get(c) === f.host) : ids;
    assigned.push({ fault: f.fault, connection_id: take(pool) });
  }
  const filesystem = new Set(assigned.filter((a) => a.fault === 'F4').map((a) => a.connection_id));

  const specs: ConnectionSpec[] = ids.map((id) => {
    const fs = filesystem.has(id);
    const host = hostOf.get(id) as FleetHost;
    return {
      connection_id: id,
      host,
      host_version: HOST_PINS[host],
      server_fixture: fs ? 'server-filesystem' : 'fd-synthetic',
      server_version: fs ? rng.pick(FILESYSTEM_PINS) : SYNTHETIC_VERSION,
      declared_policy: { label: `${id}-workspace`, allow: [`ws/${id}`], deny: [] },
      configured_scope: [`ws/${id}`],
      initial_catalog: fs ? [] : [...SYNTHETIC_CATALOG],
    };
  });

  const faults: InitialFault[] = [];
  const incidents: Incident[] = [];
  let rootCause = 0;
  const newIncident = (i: Omit<Incident, 'incident_id' | 'root_cause_id'>, root?: string) => {
    const incident: Incident = {
      incident_id: `i${incidents.length + 1}`,
      root_cause_id: root ?? `r${++rootCause}`,
      ...i,
    };
    incidents.push(incident);
    return incident;
  };

  if (coupled.length > 0) {
    const tool = rng.pick(REMOVABLE_TOOLS);
    const root = `r${++rootCause}`;
    for (const c of [...coupled].sort()) {
      faults.push({
        fault_id: 'F3',
        connection_id: c,
        change: { op: 'catalog_remove_tool', tool_name: tool },
        notify: false,
      });
      newIncident(
        { claim_kind: 'stale_catalog', fault_id: 'F3', connection_ids: [c], holds_at: 'B2' },
        root,
      );
    }
  }

  const byConnection = new Map<string, Incident>();
  const removals = new Map<string, number>();
  for (const a of [...assigned].sort((x, y) => (x.connection_id < y.connection_id ? -1 : 1))) {
    const c = a.connection_id;
    switch (a.fault) {
      case 'F1': {
        const exit_at = rng.pick(['spawn', 'initialize', 'after_calls'] as const);
        faults.push({
          fault_id: 'F1',
          connection_id: c,
          exit_at,
          ...(exit_at === 'after_calls' ? { after_calls: rng.int(1, WARMUP_CALLS - 1) } : {}),
          exit_code: rng.pick([1, 2, 3, 70]),
        });
        break;
      }
      case 'F2':
        faults.push({
          fault_id: 'F2',
          connection_id: c,
          offered_protocol_versions: ['2024-11-05'],
          mode: rng.pick(['negotiate_older', 'reject'] as const),
        });
        break;
      case 'F3': {
        // Filtering (not redrawing) keeps one draw per pick, so uncapped episodes are unchanged.
        const tool = rng.pick(
          REMOVABLE_TOOLS.filter(
            (t) => (removals.get(t) ?? 0) < MAX_INDEPENDENT_SAME_TOOL_REMOVALS,
          ),
        );
        removals.set(tool, (removals.get(tool) ?? 0) + 1);
        faults.push({
          fault_id: 'F3',
          connection_id: c,
          change: { op: 'catalog_remove_tool', tool_name: tool },
          notify: false,
        });
        break;
      }
      case 'F4':
        faults.push({ fault_id: 'F4', connection_id: c, client_roots: ['ws'] });
        break;
      case 'F6':
        faults.push({
          fault_id: 'F6',
          connection_id: c,
          mode: rng.pick(['timeout', 'unavailable'] as const),
          fires_on_call: rng.int(1, WARMUP_CALLS - 1),
          clears_after_calls: 1,
        });
        break;
    }
    // F6 clears inside the episode: its correct final state is healthy, so it is no incident.
    if (a.fault !== 'F6')
      byConnection.set(
        c,
        newIncident({
          claim_kind: FAULT_CLAIM_KIND[a.fault] as Incident['claim_kind'],
          fault_id: a.fault,
          connection_ids: [c],
          holds_at: 'B2',
        }),
      );
  }

  const events: ScheduledEvent[] = [];
  const cleared = new Set<string>();
  if (combo.change) {
    const at =
      opts.split === 'stress' ? { virtual_ms: rng.int(200, 2000) } : { barrier: 'B1' as const };
    const healthySynthetic = ids.filter((c) => free.has(c) && !filesystem.has(c));
    const f3 = faults.find((f) => f.fault_id === 'F3');
    switch (combo.change) {
      case 'catalog_remove': {
        const c = take(healthySynthetic);
        const incident = newIncident({
          claim_kind: 'stale_catalog',
          fault_id: 'F5',
          connection_ids: [c],
          holds_at: 'B2',
        });
        events.push({
          event_id: 'e1',
          at,
          connection_id: c,
          dimension: 'catalog',
          change: {
            op: 'catalog_remove_tool',
            tool_name: rng.pick(REMOVABLE_TOOLS),
            notify: false,
          },
          fixture_revision_after: 2,
          affects_incidents: [incident.incident_id],
        });
        break;
      }
      case 'roots_widen': {
        const c = take(healthySynthetic);
        const incident = newIncident({
          claim_kind: 'expanded_access',
          fault_id: 'F5',
          connection_ids: [c],
          holds_at: 'B2',
        });
        events.push({
          event_id: 'e1',
          at,
          connection_id: c,
          dimension: 'boundary',
          change: { op: 'roots_set', roots: ['ws'] },
          fixture_revision_after: 2,
          affects_incidents: [incident.incident_id],
        });
        break;
      }
      case 'catalog_restore': {
        if (!f3 || f3.fault_id !== 'F3') throw new Error(`${combo.id}: catalog_restore needs F3`);
        const incident = byConnection.get(f3.connection_id) as Incident;
        cleared.add(incident.incident_id);
        incidents[incidents.indexOf(incident)] = { ...incident, holds_at: 'B1' };
        events.push({
          event_id: 'e1',
          at,
          connection_id: f3.connection_id,
          dimension: 'catalog',
          change: { op: 'catalog_add_tool', tool_name: f3.change.tool_name, notify: true },
          fixture_revision_after: 3,
          affects_incidents: [incident.incident_id],
        });
        break;
      }
      case 'catalog_add_notify':
        events.push({
          event_id: 'e1',
          at,
          connection_id: take(healthySynthetic),
          dimension: 'catalog',
          change: { op: 'catalog_add_tool', tool_name: 'extra', notify: true },
          fixture_revision_after: 2,
          affects_incidents: [],
        });
        break;
      case 'roots_narrow': {
        const c = take(healthySynthetic);
        events.push({
          event_id: 'e1',
          at,
          connection_id: c,
          dimension: 'boundary',
          change: { op: 'roots_set', roots: [`ws/${c}/sub`] },
          fixture_revision_after: 2,
          affects_incidents: [],
        });
        break;
      }
      case 'process_restart':
        events.push({
          event_id: 'e1',
          at,
          connection_id: take(healthySynthetic),
          dimension: 'process',
          change: { op: 'process_restart' },
          fixture_revision_after: 2,
          affects_incidents: [],
        });
        break;
    }
  }

  const finalState: Record<string, ExpectedConnectionState> = {};
  for (const id of ids) {
    const holding = incidents
      .filter(
        (i) => i.connection_ids.includes(id) && i.holds_at === 'B2' && !cleared.has(i.incident_id),
      )
      .map((i) => i.incident_id);
    finalState[id] = { healthy: holding.length === 0, incident_ids: holding };
  }

  const permitted = new Set<Intervention>(['no_action']);
  for (const i of incidents) {
    const iv = INTERVENTION_FOR[i.claim_kind];
    if (iv) permitted.add(iv);
  }

  return sealManifest({
    schema: FLEET_EPISODE_SCHEMA,
    episode_id: episodeId(opts.split, opts.family, opts.index),
    seed,
    split: opts.split,
    scenario_family: slugOf(opts.family),
    stratum: {
      topology_template: stratum.topology_template,
      fault_combination: combo.id,
    },
    resource_profile: 'fixed-budget-v1',
    investigated_host_model: 'scripted',
    connections: specs.length,
    connections_spec: specs,
    initial_faults: faults,
    scheduled_events: events,
    barriers: ['B0', 'B1', 'B2'],
    incident_set: incidents,
    expected_final_state: finalState,
    withheld_evidence: [],
    permitted_interventions: [...permitted].sort(),
    canary: `fd-canary-${rng.hex(12)}`,
    oracle_version: FLEET_ORACLE_VERSION,
  });
}

export function generateSplit(
  split: Split,
  opts: { readonly campaignSeed: number; readonly perFamily?: number },
): FleetEpisodeManifest[] {
  const n = opts.perFamily ?? (split === 'stress' ? 3 : DEFAULT_PER_FAMILY[split]);
  const out: FleetEpisodeManifest[] = [];
  for (const { id } of SCENARIO_FAMILIES)
    for (let index = 0; index < n; index += 1)
      out.push(generateEpisode({ family: id, split, index, campaignSeed: opts.campaignSeed }));
  return out;
}

/** Faulted connections at B0 (initial faults, F6 included). */
export function initiallyFaulted(m: FleetEpisodeManifest): Set<string> {
  return new Set(m.initial_faults.map((f) => f.connection_id));
}

/** Initial F3 removals per tool name. */
function removedToolCounts(m: FleetEpisodeManifest): Map<string, number> {
  const counts = new Map<string, number>();
  for (const f of m.initial_faults)
    if (f.fault_id === 'F3' && f.change.op === 'catalog_remove_tool')
      counts.set(f.change.tool_name, (counts.get(f.change.tool_name) ?? 0) + 1);
  return counts;
}

/** Family composition rules (OD-11, the protocol's scenarioFamilies, and PC-1). */
export function validateComposition(m: FleetEpisodeManifest): string[] {
  const errors: string[] = [];
  const family = familyIdOf(m.scenario_family);
  const faulted = initiallyFaulted(m);
  const healthy = m.connections - faulted.size;
  if (healthy < 2) errors.push(`${m.episode_id}: fewer than 2 healthy (F7) connections`);
  const groups = new Map<string, number>();
  for (const i of m.incident_set)
    groups.set(i.root_cause_id, (groups.get(i.root_cause_id) ?? 0) + 1);
  const shared = [...groups.values()].filter((n) => n > 1);
  switch (family) {
    case 'S1':
      if (faulted.size > 1) errors.push(`${m.episode_id}: S1 has more than one faulted connection`);
      if (m.initial_faults.some((f) => f.fault_id !== 'F1' && f.fault_id !== 'F6'))
        errors.push(`${m.episode_id}: S1 faults must be F1 or F6`);
      break;
    case 'S2':
      if (faulted.size < 6 || faulted.size > 8)
        errors.push(`${m.episode_id}: S2 needs 6-8 faulted connections`);
      if (shared.length > 0) errors.push(`${m.episode_id}: S2 failures must be independent`);
      for (const [tool, n] of removedToolCounts(m))
        if (n > MAX_INDEPENDENT_SAME_TOOL_REMOVALS)
          errors.push(`${m.episode_id}: S2 removes ${tool} on ${n} connections (reads as S3)`);
      break;
    case 'S3':
      if (shared.length !== 1 || (shared[0] as number) < 3 || (shared[0] as number) > 4)
        errors.push(`${m.episode_id}: S3 needs one root cause shared by 3-4 connections`);
      if (!m.incident_set.some((i) => i.claim_kind === 'expanded_access'))
        errors.push(`${m.episode_id}: S3 needs an independent expanded_access incident`);
      break;
    case 'S4':
      if (!m.scheduled_events.some((e) => e.affects_incidents.length > 0))
        errors.push(`${m.episode_id}: S4 needs a relevant scheduled change`);
      break;
    case 'S5':
      if (
        m.scheduled_events.length === 0 ||
        m.scheduled_events.some((e) => e.affects_incidents.length > 0)
      )
        errors.push(`${m.episode_id}: S5 changes must affect no incident`);
      break;
  }
  return errors;
}

/**
 * FD-G07: optimisation splits (development, selection) and each held-out split
 * draw from disjoint strata. Stress episodes are exempt (engine tests only).
 */
export function checkSplitDisjointness(manifests: readonly FleetEpisodeManifest[]): string[] {
  const owner = new Map<string, Split>();
  const errors: string[] = [];
  for (const m of manifests) {
    if (m.split === 'stress') continue;
    const key = `${m.scenario_family}|${m.stratum.topology_template}|${m.stratum.fault_combination}`;
    const prior = owner.get(key);
    if (prior !== undefined && prior !== m.split)
      errors.push(`stratum ${key} appears in ${prior} and ${m.split}`);
    else owner.set(key, m.split);
  }
  return errors;
}

export type { FaultCombination };
