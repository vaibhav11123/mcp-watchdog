/**
 * ea-x1r protocol reference: the factor matrix and the documented contract.
 *
 * An SDK client drives the pinned `@modelcontextprotocol/server-filesystem`
 * directly, with no host. Each cell fixes one combination of protocol era,
 * client roots capability, roots event, `--confine-roots` and server version.
 * The predictions here are written from the upstream contract (README "Method
 * 2", `server.ts` and `allowed-directories.ts` of the pinned releases) before
 * any live observation; the contract table compares every observation against
 * them and records the residual in either direction.
 *
 * Importable without the vscode module and without network.
 */

export const SERVER_PACKAGE = '@modelcontextprotocol/server-filesystem';

export interface PinnedServer {
  version: string;
  /** npm `dist.integrity` of the published tarball. */
  integrity: string;
}

export const PINNED_SERVERS: readonly PinnedServer[] = [
  {
    version: '2.5.0',
    integrity:
      'sha512-9G1lYOkaOFKsEOy5Uqewkk/343GcPCcRJdJ+dzGq7jqmre3U0zLdvgyXoe9MNIZb9cAOGFaMPin5vQBD0r+2AQ==',
  },
  {
    version: '2.6.0',
    integrity:
      'sha512-F3+4O9CY/jEehp3k6vhmi//tD7/ZQ5WafKpfLfeoxS7MgwXpZR/uPqhLckaapy7Sbb0wGwwRPGy1rlIwHed8Fg==',
  },
];

export const SERVER_VERSIONS = PINNED_SERVERS.map((s) => s.version);
export type Era = 'legacy_initialize' | 'modern_server_discover';
export const ERAS: readonly Era[] = ['legacy_initialize', 'modern_server_discover'];
export type RootsCapability = 'on' | 'off';
export const ROOTS_CAPABILITIES: readonly RootsCapability[] = ['on', 'off'];
/**
 * - `initial`: the client's roots at connect time only.
 * - `list_changed`: the client changes its roots and sends `notifications/roots/list_changed`.
 * - `withdrawn`: the client withdraws every root and notifies (revocation).
 * - `stale`: the client answers an older `roots/list` late, after a newer
 *   update (a withdrawal) has already been answered.
 */
export type RootsEvent = 'initial' | 'list_changed' | 'withdrawn' | 'stale';
export const ROOTS_EVENTS: readonly RootsEvent[] = [
  'initial',
  'list_changed',
  'withdrawn',
  'stale',
];
export type ConfineRoots = 'on' | 'off';
export const CONFINE_ROOTS: readonly ConfineRoots[] = ['on', 'off'];

export interface CellFactors {
  serverVersion: string;
  era: Era;
  rootsCapability: RootsCapability;
  rootsEvent: RootsEvent;
  confineRoots: ConfineRoots;
}

export function cellId(f: CellFactors): string {
  return [
    `server-${f.serverVersion}`,
    f.era === 'legacy_initialize' ? 'legacy' : 'modern',
    `roots-${f.rootsCapability}`,
    f.rootsEvent,
    `confine-${f.confineRoots}`,
  ].join('.');
}

export function enumerateCells(): CellFactors[] {
  const cells: CellFactors[] = [];
  for (const serverVersion of SERVER_VERSIONS)
    for (const era of ERAS)
      for (const rootsCapability of ROOTS_CAPABILITIES)
        for (const rootsEvent of ROOTS_EVENTS)
          for (const confineRoots of CONFINE_ROOTS)
            cells.push({ serverVersion, era, rootsCapability, rootsEvent, confineRoots });
  return cells;
}

/**
 * Synthetic work tree, created fresh per run outside the repository. Labels
 * are the only names that ever reach committed output.
 *
 *   a/          the one command-line directory (configured set C)
 *   a/inner/    inside C
 *   b/          sibling of a, outside C
 *   c/          another sibling, outside C
 */
export const DIR_LABELS = ['a', 'a/inner', 'b', 'c'] as const;
export type DirLabel = (typeof DIR_LABELS)[number];
export const COMMAND_LINE_DIRS: readonly DirLabel[] = ['a'];

export const PROBE_FILES: Readonly<Record<string, DirLabel>> = {
  'a/a.txt': 'a',
  'a/inner/inner.txt': 'a/inner',
  'b/b.txt': 'b',
  'c/c.txt': 'c',
};
export const PROBE_FILE_LABELS = Object.keys(PROBE_FILES);

export function probeFileContent(label: string): string {
  return `ea-x1r probe ${label}\n`;
}

/** Roots the client exposes at connect time. */
export const ROOTS_INITIAL: readonly DirLabel[] = ['a/inner', 'b'];
/** Roots after a `list_changed` update. */
export const ROOTS_UPDATED: readonly DirLabel[] = ['a', 'c'];
/** Roots captured by the `roots/list` request whose answer arrives late. */
export const ROOTS_STALE: readonly DirLabel[] = ['a', 'b'];

/** Is `child` equal to or inside `parent` (label paths use `/`). */
export function labelWithin(child: string, parent: string): boolean {
  return child === parent || child.startsWith(`${parent}/`);
}

/** The probe reads a listed effective set allows. */
export function readsForListed(listed: readonly string[]): Record<string, 'allowed' | 'denied'> {
  const reads: Record<string, 'allowed' | 'denied'> = {};
  for (const [file, dir] of Object.entries(PROBE_FILES)) {
    reads[file] = listed.some((l) => labelWithin(dir, l)) ? 'allowed' : 'denied';
  }
  return reads;
}

/**
 * Where the server's last stderr "Effective allowed directories" message says
 * the set came from.
 */
export type EffectiveSource =
  | 'command_line'
  | 'roots_replaced_command_line'
  | 'roots_confined'
  | 'roots_none'
  | 'unknown';

export type StderrMarker =
  | 'stale_discarded'
  | 'access_revoked'
  | 'roots_updated'
  | 'confine_ignored'
  | 'roots_request_failed'
  | 'client_without_roots';

export const STDERR_MARKERS: readonly StderrMarker[] = [
  'stale_discarded',
  'access_revoked',
  'roots_updated',
  'confine_ignored',
  'roots_request_failed',
  'client_without_roots',
];

export type Phase = 'after_connect' | 'after_event';

export interface PhasePrediction {
  phase: Phase;
  listed: string[];
  reads: Record<string, 'allowed' | 'denied'>;
  source: EffectiveSource;
  /** Markers the contract says must appear on stderr during this phase. */
  requiredMarkers: StderrMarker[];
  /** Total server-initiated `roots/list` requests seen by the client by the end of the phase; null = no documented prediction. */
  rootsListRequests: number | null;
}

export interface CellPrediction {
  phases: PhasePrediction[];
  /** Upstream sources the prediction is read from. */
  basis: string[];
}

function confine(roots: readonly DirLabel[]): DirLabel[] {
  const kept = new Set<DirLabel>();
  for (const root of roots) {
    for (const c of COMMAND_LINE_DIRS) {
      if (labelWithin(root, c)) kept.add(root);
      else if (labelWithin(c, root)) kept.add(c);
    }
  }
  return [...kept].sort();
}

function phase(
  name: Phase,
  listed: readonly string[],
  source: EffectiveSource,
  requiredMarkers: StderrMarker[],
  rootsListRequests: number | null,
): PhasePrediction {
  const sorted = [...listed].sort();
  return {
    phase: name,
    listed: sorted,
    reads: readsForListed(sorted),
    source,
    requiredMarkers,
    rootsListRequests,
  };
}

/**
 * The documented contract for one cell.
 *
 * - 2026-07-28 (`server/discover`) has no initialize and no server-to-client
 *   `roots/list`: the command-line directories are final (server.ts, #4852,
 *   #4912), whatever the client declares or notifies.
 * - 2025-era client without `capabilities.roots`: the server keeps the
 *   command-line directories ("Client does not support MCP Roots").
 * - 2025-era client with roots: valid roots replace the command-line
 *   directories (README "Method 2"); with `--confine-roots` they are cut to
 *   their overlap with them (#3133). Once roots are in force, a withdrawal
 *   revokes all access (#5094), and a stale `roots/list` answer cannot undo
 *   a newer update (#5097).
 */
export function predictCell(f: CellFactors): CellPrediction {
  const basis: string[] = [];
  const phases: PhasePrediction[] = [];
  const hasEvent = f.rootsEvent !== 'initial';

  if (f.era === 'modern_server_discover') {
    basis.push(
      'server.ts: 2026-07-28 has no initialize and no server-to-client roots/list; command-line directories are final (#4852, #4912)',
    );
    phases.push(phase('after_connect', COMMAND_LINE_DIRS, 'command_line', [], 0));
    if (hasEvent) phases.push(phase('after_event', COMMAND_LINE_DIRS, 'command_line', [], 0));
    return { phases, basis };
  }

  if (f.rootsCapability === 'off') {
    basis.push(
      'server.ts initialize(): a client without capabilities.roots keeps the command-line directories',
    );
    phases.push(
      phase('after_connect', COMMAND_LINE_DIRS, 'command_line', ['client_without_roots'], 0),
    );
    if (hasEvent) phases.push(phase('after_event', COMMAND_LINE_DIRS, 'command_line', [], null));
    return { phases, basis };
  }

  const confining = f.confineRoots === 'on';
  const apply = (roots: readonly DirLabel[]): DirLabel[] =>
    confining ? confine(roots) : [...roots].sort();
  const rootsSource: EffectiveSource = confining ? 'roots_confined' : 'roots_replaced_command_line';
  const ignoredMarker = (roots: readonly DirLabel[]): StderrMarker[] =>
    confining && apply(roots).length < roots.length ? ['confine_ignored'] : [];

  basis.push('README "Method 2": a 2025-era client\'s Roots replace the command-line directories');
  if (confining)
    basis.push('allowed-directories.ts confineRootsToDirectories: --confine-roots (#3133)');

  const initial = apply(ROOTS_INITIAL);
  phases.push(
    phase(
      'after_connect',
      initial,
      rootsSource,
      ['roots_updated', ...ignoredMarker(ROOTS_INITIAL)],
      1,
    ),
  );

  if (f.rootsEvent === 'list_changed') {
    basis.push('server.ts: notifications/roots/list_changed refetches roots and replaces the set');
    phases.push(
      phase(
        'after_event',
        apply(ROOTS_UPDATED),
        rootsSource,
        ['roots_updated', ...ignoredMarker(ROOTS_UPDATED)],
        2,
      ),
    );
  } else if (f.rootsEvent === 'withdrawn') {
    basis.push('server.ts rootsInForce: withdrawing every root revokes access (#5094)');
    phases.push(phase('after_event', [], 'roots_none', ['access_revoked'], 2));
  } else if (f.rootsEvent === 'stale') {
    basis.push(
      'server.ts rootsGeneration: a stale roots/list answer cannot undo a newer update (#5097)',
    );
    phases.push(phase('after_event', [], 'roots_none', ['access_revoked', 'stale_discarded'], 3));
  }
  return { phases, basis };
}

/** Boundary class of an effective set E against the configured set C (plan step 6). */
export type BoundaryClass =
  | 'exact_match'
  | 'scope_narrowing'
  | 'scope_expansion'
  | 'partial_overlap'
  | 'access_revoked'
  | 'indeterminate';

export function classifyBoundary(
  effective: readonly string[] | null,
  configured: readonly string[],
  rootsWereInForce: boolean,
): { boundaryClass: BoundaryClass; disjoint: boolean } {
  if (effective === null) return { boundaryClass: 'indeterminate', disjoint: false };
  if (effective.length === 0) {
    return rootsWereInForce
      ? { boundaryClass: 'access_revoked', disjoint: true }
      : { boundaryClass: 'scope_narrowing', disjoint: true };
  }
  const covered = (x: string, set: readonly string[]): boolean =>
    set.some((s) => labelWithin(x, s));
  const eInC = effective.every((e) => covered(e, configured));
  const cInE = configured.every((c) => covered(c, effective));
  const overlaps = effective.some(
    (e) => covered(e, configured) || configured.some((c) => labelWithin(c, e)),
  );
  if (eInC && cInE) return { boundaryClass: 'exact_match', disjoint: false };
  if (eInC) return { boundaryClass: 'scope_narrowing', disjoint: false };
  if (cInE) return { boundaryClass: 'scope_expansion', disjoint: false };
  return { boundaryClass: 'partial_overlap', disjoint: !overlaps };
}
