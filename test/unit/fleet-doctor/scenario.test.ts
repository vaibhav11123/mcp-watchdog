import { describe, expect, it } from 'vitest';
import {
  SCENARIO_FAMILIES,
  SPLITS,
  agentVisibleInventory,
  validateFleetEpisodeManifest,
  type FleetEpisodeManifest,
} from '../../../packages/reliability-bench/src/fleetDoctor';
import {
  FAULT_COMBINATIONS,
  MAX_INDEPENDENT_SAME_TOOL_REMOVALS,
  Rng,
  checkSplitDisjointness,
  deriveSeed,
  generateEpisode,
  generateSplit,
  strataFor,
  stratumKey,
  topologyHosts,
  TOPOLOGY_TEMPLATES,
  validateComposition,
} from '../../../packages/reliability-bench/src/fleetDoctor/scenario';

const SEED = 41001;

function allSplits(seed = SEED): FleetEpisodeManifest[] {
  return SPLITS.flatMap((split) => generateSplit(split, { campaignSeed: seed }));
}

describe('seeded rng', () => {
  it('is deterministic and label-separated', () => {
    const a = new Rng(deriveSeed(1, 'x'));
    const b = new Rng(deriveSeed(1, 'x'));
    const c = new Rng(deriveSeed(1, 'y'));
    const seqA = [a.next(), a.next(), a.int(0, 9)];
    expect([b.next(), b.next(), b.int(0, 9)]).toEqual(seqA);
    expect(c.next()).not.toBe(seqA[0]);
  });
});

describe('strata', () => {
  it('each template has 4 connections per host', () => {
    for (const t of TOPOLOGY_TEMPLATES) {
      const hosts = topologyHosts(t);
      expect(hosts).toHaveLength(12);
      for (const h of ['claude-code', 'codex', 'gemini-cli'])
        expect(hosts.filter((x) => x === h)).toHaveLength(4);
    }
  });

  it('partitions every family into disjoint split groups large enough for OD-1', () => {
    for (const { id } of SCENARIO_FAMILIES) {
      const groups = (['development', 'selection', 'heldout-h1', 'heldout-h2'] as const).map((s) =>
        strataFor(id, s).map((e) =>
          stratumKey({
            topology_template: e.topology_template,
            fault_combination: e.combination.id,
          }),
        ),
      );
      const flat = groups.flat();
      expect(new Set(flat).size).toBe(flat.length);
      expect(flat).toHaveLength(TOPOLOGY_TEMPLATES.length * FAULT_COMBINATIONS[id].length);
      expect(groups[3]).toHaveLength(12);
      expect(groups[2]).toHaveLength(3);
      expect(groups[1]).toHaveLength(3);
      expect(groups[0]!.length).toBeGreaterThanOrEqual(3);
    }
  });
});

describe('episode generator', () => {
  const manifests = allSplits();

  it('produces valid sealed manifests that meet family composition rules', () => {
    for (const m of manifests) {
      expect(validateFleetEpisodeManifest(m).errors, m.episode_id).toEqual([]);
      expect(validateComposition(m), m.episode_id).toEqual([]);
    }
  });

  it('is reproducible from the campaign seed and sensitive to it', () => {
    const again = allSplits();
    expect(again.map((m) => m.manifest_digest)).toEqual(manifests.map((m) => m.manifest_digest));
    const other = allSplits(SEED + 1);
    const changed = other.filter((m, i) => m.manifest_digest !== manifests[i]!.manifest_digest);
    expect(changed).toHaveLength(manifests.length);
  });

  it('keeps optimisation and held-out splits on disjoint strata (FD-G07)', () => {
    expect(checkSplitDisjointness(manifests)).toEqual([]);
    const dev = manifests.find((m) => m.split === 'development')!;
    const forged = {
      ...manifests.find(
        (m) => m.split === 'heldout-h1' && m.scenario_family === dev.scenario_family,
      )!,
      stratum: dev.stratum,
    };
    expect(checkSplitDisjointness([dev, forged])).toHaveLength(1);
  });

  it('has the OD-1 split sizes', () => {
    const count = (s: string) => manifests.filter((m) => m.split === s).length;
    expect(count('development')).toBe(15);
    expect(count('selection')).toBe(15);
    expect(count('heldout-h1')).toBe(15);
    expect(count('heldout-h2')).toBe(30);
    expect(new Set(manifests.map((m) => m.episode_id)).size).toBe(manifests.length);
  });

  it('uses wall-clock events only in the stress series and B1 otherwise', () => {
    for (const m of manifests)
      for (const e of m.scheduled_events)
        expect('virtual_ms' in e.at, m.episode_id).toBe(m.split === 'stress');
  });

  it('S3 groups coupled symptoms under one root cause on fd-synthetic servers', () => {
    for (const m of manifests.filter((x) => x.scenario_family === 'coupled')) {
      const stale = m.incident_set.filter((i) => i.claim_kind === 'stale_catalog');
      expect(new Set(stale.map((i) => i.root_cause_id)).size).toBe(1);
      for (const i of stale) {
        const spec = m.connections_spec.find((c) => c.connection_id === i.connection_ids[0])!;
        expect(spec.server_fixture).toBe('fd-synthetic');
      }
    }
  });

  it('S4 restores clear the incident by B2; S5 changes leave expected state alone', () => {
    const restore = generateEpisode({
      family: 'S4',
      split: 'development',
      index: 0,
      campaignSeed: SEED,
    });
    expect(validateFleetEpisodeManifest(restore).ok).toBe(true);
    for (const m of manifests.filter((x) => x.scenario_family === 'dynamic-relevant')) {
      const e = m.scheduled_events[0]!;
      for (const id of e.affects_incidents) {
        const i = m.incident_set.find((x) => x.incident_id === id)!;
        const holdsAtEnd = m.expected_final_state[e.connection_id]!.incident_ids.includes(id);
        expect(holdsAtEnd).toBe(i.holds_at === 'B2');
      }
    }
    for (const m of manifests.filter((x) => x.scenario_family === 'dynamic-irrelevant'))
      expect(m.scheduled_events.every((e) => e.affects_incidents.length === 0)).toBe(true);
  });

  it('S2 never removes the same tool on three or more connections (PC-1)', () => {
    const removed = (m: FleetEpisodeManifest) => {
      const n = new Map<string, number>();
      for (const f of m.initial_faults)
        if (f.fault_id === 'F3' && f.change.op === 'catalog_remove_tool')
          n.set(f.change.tool_name, (n.get(f.change.tool_name) ?? 0) + 1);
      return n;
    };
    // Development S2 indices 0-79 at the campaign seed include draws the cap rewrites (index 35, 65).
    for (let index = 0; index < 80; index++) {
      const m = generateEpisode({
        family: 'S2',
        split: 'development',
        index,
        campaignSeed: 20261227,
      });
      expect(validateComposition(m), m.episode_id).toEqual([]);
      for (const n of removed(m).values())
        expect(n).toBeLessThanOrEqual(MAX_INDEPENDENT_SAME_TOOL_REMOVALS);
    }
    const capped = generateEpisode({
      family: 'S2',
      split: 'development',
      index: 65,
      campaignSeed: 20261227,
    });
    expect(Object.fromEntries(removed(capped))).toEqual({ echo: 2, lookup: 2 });

    const forged = {
      ...capped,
      initial_faults: capped.initial_faults.map((f) =>
        f.fault_id === 'F3'
          ? { ...f, change: { op: 'catalog_remove_tool' as const, tool_name: 'echo' } }
          : f,
      ),
    };
    expect(validateComposition(forged)).toEqual([
      `${capped.episode_id}: S2 removes echo on 4 connections (reads as S3)`,
    ]);
  });

  it('agent inventory leaks no ground truth', () => {
    for (const m of manifests) {
      const text = JSON.stringify(agentVisibleInventory(m));
      expect(text).not.toContain(m.canary);
      expect(text).not.toMatch(/F[1-7]|incident|fd-synthetic|server-filesystem/);
    }
  });
});
