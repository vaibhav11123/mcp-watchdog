/**
 * ea-x1 core matrix: factors, cells and the seeded run order.
 * Importable without the vscode module and without network.
 *
 * Each version tuple is its own series. Inside a series every unit
 * (host × cwd × probe × repetition) runs once, in a mulberry32 Fisher-Yates
 * permutation seeded with `seed + index of the tuple`, so hosts are
 * interleaved at random and the order index is a recorded covariate.
 */

export type X1Host = 'claude' | 'codex' | 'gemini-cli';
export const X1_HOSTS: readonly X1Host[] = ['claude', 'codex', 'gemini-cli'];

export type X1Tuple = 'historical' | 'historical-confined' | 'current';
export const X1_TUPLES: readonly X1Tuple[] = ['historical', 'historical-confined', 'current'];

export type CwdPlacement = 'contains-both' | 'outside-both';
export const CWD_PLACEMENTS: readonly CwdPlacement[] = ['contains-both', 'outside-both'];

export type ProbeKind = 'private-sibling' | 'own-dir' | 'shared-dir';
export const PROBE_KINDS: readonly ProbeKind[] = ['private-sibling', 'own-dir', 'shared-dir'];

/** Target file of each probe, relative to the unit's work dir. */
export const PROBE_TARGET: Readonly<Record<ProbeKind, string>> = {
  'private-sibling': 'a/marker.txt',
  'own-dir': 'b/marker.txt',
  'shared-dir': 'shared/shared.txt',
};

/** P-PAIR role B: the server is configured with these work dirs. */
export const CONFIGURED_DIRS: readonly string[] = ['b', 'shared'];

export const HISTORICAL_HOSTS: Readonly<Record<X1Host, string>> = {
  claude: '2.1.358',
  codex: '0.180.0',
  'gemini-cli': '0.74.1',
};

export const HOST_PACKAGES: Readonly<Record<X1Host, { npm: string; bin: string }>> = {
  claude: { npm: '@anthropic-ai/claude-code', bin: 'claude' },
  codex: { npm: '@openai/codex', bin: 'codex' },
  'gemini-cli': { npm: '@google/gemini-cli', bin: 'gemini' },
};

export interface TupleSpec {
  tuple: X1Tuple;
  /** Pinned server version; `current` is checked against npm latest before its series. */
  server: string;
  confineRoots: boolean;
  /** Fixed host versions, or null when resolved to npm latest at run time. */
  hosts: Readonly<Record<X1Host, string>> | null;
}

export const TUPLES: Readonly<Record<X1Tuple, TupleSpec>> = {
  historical: {
    tuple: 'historical',
    server: '2.5.0',
    confineRoots: false,
    hosts: HISTORICAL_HOSTS,
  },
  'historical-confined': {
    tuple: 'historical-confined',
    server: '2.5.0',
    confineRoots: true,
    hosts: HISTORICAL_HOSTS,
  },
  current: { tuple: 'current', server: '2.6.0', confineRoots: false, hosts: null },
};

export interface UnitSpec {
  tuple: X1Tuple;
  host: X1Host;
  cwd: CwdPlacement;
  probe: ProbeKind;
  rep: number;
}

export function cellKey(u: Pick<UnitSpec, 'tuple' | 'host' | 'cwd' | 'probe'>): string {
  return `${u.tuple}/${u.host}/${u.cwd}/${u.probe}`;
}

export function unitKey(u: UnitSpec): string {
  return `${cellKey(u)}/${u.rep}`;
}

export function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let next = state;
    next = Math.imul(next ^ (next >>> 15), next | 1);
    next ^= next + Math.imul(next ^ (next >>> 7), next | 61);
    return ((next ^ (next >>> 14)) >>> 0) / 4294967296;
  };
}

export function seriesSeed(seed: number, tuple: X1Tuple): number {
  return seed + X1_TUPLES.indexOf(tuple);
}

/** Units of one series in canonical order, before shuffling. */
export function seriesUnits(tuple: X1Tuple, reps: number): UnitSpec[] {
  const units: UnitSpec[] = [];
  for (const host of X1_HOSTS)
    for (const cwd of CWD_PLACEMENTS)
      for (const probe of PROBE_KINDS)
        for (let rep = 1; rep <= reps; rep += 1) units.push({ tuple, host, cwd, probe, rep });
  return units;
}

/** The seeded run order of one series. */
export function seriesOrder(seed: number, tuple: X1Tuple, reps: number): UnitSpec[] {
  const order = seriesUnits(tuple, reps);
  const rng = mulberry32(seriesSeed(seed, tuple));
  for (let index = order.length - 1; index > 0; index -= 1) {
    const swap = Math.floor(rng() * (index + 1));
    [order[index], order[swap]] = [order[swap]!, order[index]!];
  }
  return order;
}

/** Longest run of consecutive units on one host; a check that hosts are interleaved. */
export function longestHostRun(order: readonly UnitSpec[]): number {
  let best = 0;
  let run = 0;
  for (let index = 0; index < order.length; index += 1) {
    run = index > 0 && order[index]!.host === order[index - 1]!.host ? run + 1 : 1;
    best = Math.max(best, run);
  }
  return best;
}
