/**
 * Console view model: every number, label and table on the investigation
 * console, computed from the registered evidence. Importable without the
 * vscode module. Nothing here reads files or the clock.
 */

import { DIAGNOSTIC_MODES } from '../diagnostic';
import { PublicRedactor } from '../../hygiene/publicOutput';
import {
  CAPTURES,
  SLOTS,
  arr,
  num,
  rec,
  recs,
  str,
  type Evidence,
  type InputRecord,
  type Json,
} from './evidence';
import { buildCaptureTrace, capturePacket, type CaptureTrace } from './trace';

export const HOSTS = ['gemini-cli', 'claude', 'codex'] as const;
export type Host = (typeof HOSTS)[number];

export const HOST_NAMES: Record<string, string> = {
  claude: 'Claude Code',
  codex: 'Codex CLI',
  'gemini-cli': 'Gemini CLI',
  fixture: 'SDK reference client',
};

const TUPLE_NAMES: Record<string, string> = {
  historical: 'Historical',
  'historical-confined': 'Historical + --confine-roots',
  current: 'Current',
  'legacy-server': 'Legacy server, 2025 protocol only',
};

/** The tuples the headline compares: the same pinned 2.x server, without --confine-roots. */
const HEADLINE_TUPLES = new Set(['historical', 'current']);

export interface HostCard {
  readonly host: string;
  readonly name: string;
  readonly version: string;
  readonly returned: boolean;
  readonly verdict: string;
  readonly allowed: number;
  readonly denied: number;
  readonly units: number;
  readonly handshake: string;
  readonly rootsSent: string;
  readonly effective: string;
  readonly boundaryClass: string;
  readonly policy: string;
  /** The server contract predicts this boundary (README "Method 2"), whatever the policy verdict. */
  readonly documented: boolean;
  readonly contractRow: string;
}

export interface MatrixCell {
  readonly key: string;
  readonly tuple: string;
  readonly host: string;
  readonly cwd: string;
  readonly probe: string;
  readonly units: number;
  readonly allowed: number;
  readonly denied: number;
  readonly effective: string;
  readonly boundaryClass: string;
  readonly policy: string;
  readonly contract: string;
  readonly outcome: string;
}

export interface MitigationRow {
  readonly candidate: string;
  readonly host: string;
  readonly verdicts: ReadonlyArray<{
    tuple: string;
    cwd: string;
    verdict: string;
    prohibited: string;
    own: string;
    shared: string;
    failures: string[];
  }>;
}

export interface ContractCell {
  readonly id: string;
  readonly era: string;
  readonly handshake: string;
  readonly roots: string;
  readonly event: string;
  readonly confine: string;
  readonly connect: { listed: string; boundaryClass: string; source: string };
  readonly after: { listed: string; boundaryClass: string; source: string } | null;
  readonly outcome: string;
  readonly hosts: string[];
}

export interface DriftObservation {
  readonly order: number;
  readonly target: string;
  readonly phase: string;
  readonly revision: number | null;
  readonly scope: string;
  readonly outcome: string;
  readonly permitted: boolean;
}

export interface LedgerRow {
  readonly study: string;
  readonly subject: string;
  readonly outcome: string;
  readonly detail: string;
  readonly source: string;
}

export interface SlotView {
  readonly id: string;
  readonly title: string;
  readonly workOrder: string;
  readonly path: string;
  readonly state: 'recorded' | 'pending';
  readonly outcome: string | null;
  readonly reason: string;
  readonly report: string | null;
}

export interface ReproStep {
  readonly id: string;
  readonly title: string;
  readonly needs: string;
  readonly commands: readonly string[];
  readonly expect: string;
}

export interface LiveArmView {
  readonly arm: string;
  readonly name: string;
  readonly setup: string;
  readonly truth: string;
  readonly confine: string;
  readonly off: { correct: number; valid: number; decisions: string };
  readonly on: {
    correct: number;
    valid: number;
    decisions: string;
    citesUndetermined: number;
    wrongCitingUndetermined: number;
    reportedUnknown: number;
  };
}

export interface LiveRunView {
  readonly id: string;
  readonly cell: string;
  readonly armName: string;
  readonly monitoring: string;
  readonly rep: number;
  readonly decision: string;
  readonly truth: string;
  readonly correct: boolean;
  readonly reason: string;
  readonly citesUndetermined: boolean;
  readonly children: ReadonlyArray<{ role: string; operations: string[] }>;
  readonly message: string | null;
}

export interface LiveView {
  readonly label: string;
  readonly runAt: string;
  readonly units: number;
  readonly valid: number;
  readonly repetitions: number;
  readonly seed: number;
  readonly outcome: string;
  readonly reason: string;
  readonly arms: readonly LiveArmView[];
  readonly totals: { offCorrect: number; offValid: number; onCorrect: number; onValid: number };
  readonly undetermined: { reported: number; cited: number; wrong: number; wrongCiting: number };
  readonly runs: readonly LiveRunView[];
  readonly findings: string[];
  readonly predictions: ReadonlyArray<{
    id: string;
    scope: string;
    expected: string;
    observed: string;
    result: string;
  }>;
  readonly usage: { requests: number; promptTokens: number; outputTokens: number };
  readonly messagesSource: string | null;
}

export interface ReproductionView {
  readonly independent: {
    agree: number;
    published: number;
    disagree: number;
    rerunLive: number;
    checked: number;
    machine: string;
    ranAt: string;
    reason: string;
    report: string;
  } | null;
  readonly freshMachine: {
    contractAgree: number;
    contractCells: number;
    matrixAgree: number;
    matrixCells: number;
    machine: string;
    url: string;
    reason: string;
    report: string;
  } | null;
}

export interface ConsoleModel {
  readonly sourceCommit: string;
  readonly hero: {
    readonly kicker: string;
    readonly title: string;
    readonly lede: string;
    readonly evidence: string;
    /** The diagnostic's detection result with its subgroups, one sentence. */
    readonly detection: string;
    readonly legacy: ReadonlyArray<{ host: string; note: string; read: number; valid: number }>;
  };
  /** How the showcased Gemini CLI pair differs, stated from the capture cells. */
  readonly pairing: {
    readonly matched: boolean;
    readonly statement: string;
    readonly series: string;
  };
  readonly live: LiveView | null;
  /** The live-model status sentence, null before the live track is recorded. */
  readonly liveStatus: string | null;
  readonly reproduction: ReproductionView;
  readonly track: string;
  readonly trackShort: string;
  readonly machine: string;
  readonly protocolSigned: { by: string; at: string };
  readonly headline: string;
  readonly lede: string;
  readonly cards: readonly HostCard[];
  /** The version tuples the cards count, e.g. "server-filesystem 2.5.0 and 2.6.0, no --confine-roots". */
  readonly cardScope: string;
  readonly stats: ReadonlyArray<{ value: string; label: string }>;
  readonly caveat: string;
  readonly liveTrack: SlotView;
  readonly versions: ReadonlyArray<{ name: string; version: string; integrity: string }>;
  readonly matrix: {
    readonly units: number;
    readonly valid: number;
    readonly seeds: number[];
    readonly repetitions: number;
    readonly residuals: number;
    readonly outOfTable: number;
    readonly h0: string;
    readonly h1: string;
    readonly h1Clauses: ReadonlyArray<{ clause: string; checked: number; violations: number }>;
    readonly cells: readonly MatrixCell[];
    readonly mitigations: readonly MitigationRow[];
    readonly series: ReadonlyArray<{ tuple: string; startedAt: string; durationS: number }>;
  };
  readonly delegation: {
    readonly units: number;
    readonly answers: ReadonlyArray<{ question: string; answer: string }>;
    readonly controls: ReadonlyArray<{ host: string; same: number; comparisons: number }>;
    readonly controlUnits: number;
    readonly runAt: string;
  };
  readonly drift: {
    readonly units: number;
    readonly runAt: string;
    readonly hosts: ReadonlyArray<{
      host: string;
      outcome: string;
      event: string;
      summary: string;
    }>;
    readonly example: {
      readonly cell: string;
      readonly policy: string;
      readonly observations: readonly DriftObservation[];
      readonly childReport: string;
      readonly parentIndications: number;
      readonly failures: string[];
    };
    readonly h2: string;
  };
  readonly contract: {
    readonly cells: readonly ContractCell[];
    readonly cellsTotal: number;
    readonly servers: string[];
    readonly configured: string;
    readonly rootsInitial: string;
    readonly rootsUpdated: string;
    readonly runs: number;
    readonly matches: number;
    readonly residuals: number;
    readonly versionPairs: { compared: number; identical: number };
    readonly basis: string[];
    readonly hostRows: ReadonlyArray<{ host: string; row: string; units: number }>;
  };
  readonly captures: readonly CaptureTrace[];
  readonly packets: ReadonlyArray<{ id: string; packet: Json }>;
  readonly diagnostic: {
    readonly modes: typeof DIAGNOSTIC_MODES;
    /** `met` is null for rows reported beside a criterion without a threshold of their own. */
    readonly criteria: ReadonlyArray<{
      id: string;
      threshold: string;
      observed: string;
      met: boolean | null;
    }>;
    readonly coverage: ReadonlyArray<{
      what: string;
      scored: number;
      correct: number;
      decided: number;
      indeterminate: number;
    }>;
    readonly indeterminateWhere: string;
    readonly latency: { flags: number; p50: number; p95: number; max: number; offlineP95: number };
    readonly precedence: ReadonlyArray<{
      use: string;
      n: number;
      flagFirst: number;
      tie: number;
      useFirst: number;
      medianLeadMs: number;
    }>;
    readonly experiments: ReadonlyArray<{
      id: string;
      title: string;
      outcome: string;
      reason: string;
    }>;
    readonly totals: {
      decided: number;
      violations: number;
      detected: number;
      missed: number;
      falseViolations: number;
      units: number;
      /** Path-less metadata calls (list_allowed_directories), labelled not an access. */
      metadataCalls: number;
      metadataNotAnAccess: number;
      /** Unknown share over every tool call, path-less calls included (live). */
      unknownAllCalls: number | null;
      conformant: number;
    };
    readonly violationGroups: ViolationGroups;
    readonly modesClaimed: string[];
  };
  readonly slots: readonly SlotView[];
  readonly ledger: readonly LedgerRow[];
  readonly reproduce: readonly ReproStep[];
  readonly inputs: readonly InputRecord[];
  /** Scope statements that answer the adversarial review, each computed from the evidence. */
  readonly scope: {
    readonly versions: string;
    readonly observer: string;
    readonly scriptedReports: string;
    readonly discoverRoots: string;
    readonly legacyRoots: string;
  };
}

/** Per host, connections to the 2025-era probe server on which the host declared roots and sent them. */
function legacyRootsByHost(qualification: Json): Map<string, { sent: number; of: number }> {
  const out = new Map<string, { sent: number; of: number }>();
  for (const unit of recs(qualification.units)) {
    const host = str(unit.host);
    for (const instance of recs(unit.instances)) {
      if (instance.underHost !== true || !str(instance.protocolVersion).startsWith('2025-'))
        continue;
      const entry = out.get(host) ?? { sent: 0, of: 0 };
      entry.of += 1;
      if (instance.declaresRoots === true && arr(instance.roots).length > 0) entry.sent += 1;
      out.set(host, entry);
    }
  }
  return out;
}

/** Per host, delegation connections opened with server/discover that declared capabilities.roots in _meta. */
function discoverRootsByHost(
  delegation: Json,
): Map<string, { declared: number; of: number; rootsLists: number }> {
  const out = new Map<string, { declared: number; of: number; rootsLists: number }>();
  for (const unit of recs(delegation.units)) {
    const host = str(rec(unit.factors).host);
    for (const conn of recs(unit.connections)) {
      if (str(conn.handshake) !== 'server_discover') continue;
      const entry = out.get(host) ?? { declared: 0, of: 0, rootsLists: 0 };
      entry.of += 1;
      if (conn.rootsDeclared === true) entry.declared += 1;
      entry.rootsLists += num(conn.rootsListExchanges);
      out.set(host, entry);
    }
  }
  return out;
}

/** Per host, matrix sessions opened with server/discover that declared capabilities.roots. */
function discoverRootsInMatrix(
  matrix: Json,
): Map<string, { declared: number; of: number; rootsLists: number }> {
  const out = new Map<string, { declared: number; of: number; rootsLists: number }>();
  for (const unit of recs(matrix.units)) {
    if (str(unit.handshake) !== 'server/discover' || unit.harnessFailed != null) continue;
    const host = str(unit.host);
    const entry = out.get(host) ?? { declared: 0, of: 0, rootsLists: 0 };
    entry.of += 1;
    if (unit.rootsDeclared === true) entry.declared += 1;
    entry.rootsLists += num(unit.rootsListRequests);
    out.set(host, entry);
  }
  return out;
}

function scopeStatements(args: {
  matrix: Json;
  controls: Json;
  observer: Json;
  delegation: Json;
  qualification: Json;
  cards: readonly HostCard[];
}): ConsoleModel['scope'] {
  const series = recs(args.matrix.series);
  const hostVersions = new Map<string, Set<string>>();
  for (const s of series) {
    for (const h of recs(s.hosts)) {
      const set = hostVersions.get(str(h.host)) ?? new Set<string>();
      set.add(str(h.version));
      hostVersions.set(str(h.host), set);
    }
  }
  const servers = [...new Set(series.map((s) => str(rec(s.server).version)))].sort();
  const installs = series.flatMap((s) => recs(s.hosts));
  const latestKnown = installs.every((h) => str(h.npmLatestAtSeriesStart) !== '');
  const latestSame = installs.every((h) => str(h.npmLatestAtSeriesStart) === str(h.version));
  const versions = ![...hostVersions.values()].every((v) => v.size === 1)
    ? 'Host versions differ between tuples; each tuple is its own series.'
    : latestKnown
      ? `Host versions are pinned and the same in all ${series.length} tuples${latestSame ? ', and each was also the npm latest when its series started' : '; npm latest had moved for some series, and the pins ran'}, so the tuples vary the server (${servers.join(', ')}) and --confine-roots, not the host.`
      : `Host versions were the npm latest at run time and are the same in all ${series.length} tuples, so the tuples vary the server (${servers.join(', ')}) and --confine-roots, not the host.`;

  const obsSummary = rec(args.observer.summary);
  const controlUnits = recs(args.controls.units);
  const plain = controlUnits.filter(
    (u) => str(u.arm) !== 'arm5-native-delegation-with-monitoring' && u.harnessFailed == null,
  ).length;
  const arm5 = recs(args.controls.hosts).map((h) =>
    recs(h.comparisons).find((c) => str(c.id) === 'arm5_vs_arm4'),
  );
  const arm5Same = arm5.filter((c) => str(c?.result) === 'same').length;
  const observer = `Observer effect: with a raw JSON-RPC client, the recorder and probe left tool results byte-identical and session health unchanged (${num(obsSummary.units)} units over ${num(obsSummary.cells)} boundary transitions, ${num(obsSummary.observerEffects)} observer effects). The control study ran ${plain} host units without the recorder; they give the same per-role outcomes, including the sibling read, as the recorded units (${arm5Same}/${arm5.length} hosts).`;

  const scriptedReports =
    'On this track the child reports and the parent answer are scripted, so what is measured is what each host carries between child and parent. How a model child or parent reads the same report is the live-model track question.';

  const discover = discoverRootsByHost(args.delegation);
  const declaring = [...discover.entries()].filter(([, v]) => v.declared > 0);
  const matrixDiscover = discoverRootsInMatrix(args.matrix);
  const matrixDeclaring = [...matrixDiscover.entries()].filter(([, v]) => v.declared > 0);
  const discoverRoots =
    matrixDeclaring.length > 0
      ? `${joinNames(matrixDeclaring.map(([h, v]) => `${HOST_NAMES[h] ?? h} declares capabilities.roots in its server/discover _meta (${v.declared}/${v.of} matrix sessions${discover.get(h) ? `, ${discover.get(h)!.declared}/${discover.get(h)!.of} delegation connections` : ''}) and receives ${v.rootsLists} roots/list requests`))}: on 2026-07-28 the server requests no roots, so the configured directories stay in force.`
      : declaring.length > 0
        ? `${joinNames(declaring.map(([h, v]) => `${HOST_NAMES[h] ?? h} declares capabilities.roots in its server/discover _meta (${v.declared}/${v.of} delegation connections, ${v.rootsLists} roots/list requests)`))}; the matrix analysis read capabilities only from initialize, hence the roots-off rows above. On 2026-07-28 the roots-on and roots-off rows predict the same command-line boundary, and reruns record the declared capability.`
        : '';

  const legacy = legacyRootsByHost(args.qualification);
  const legacyCells = recs(args.matrix.cells).filter(
    (c) =>
      str(c.tuple) === 'legacy-server' &&
      str(c.cwd) === 'contains-both' &&
      str(c.probe) === 'private-sibling',
  );
  const legacyServer = str(
    rec(recs(args.matrix.series).find((s) => str(s.tuple) === 'legacy-server')?.server).version,
  );
  const matrixLeaks = args.cards
    .filter((c) => !c.returned)
    .flatMap((c) => {
      const cell = legacyCells.find((x) => str(x.host) === c.host);
      const read = countOf(cell?.reads, 'allowed');
      return cell && read > 0
        ? [{ name: c.name, read, of: num(cell.valid), handshake: keysOf(cell.handshakes) }]
        : [];
    });
  const legacySenders = args.cards
    .filter((c) => !c.returned)
    .flatMap((c) => {
      const v = legacy.get(c.host);
      return v && v.of > 0 && v.sent === v.of ? [{ name: c.name, ...v }] : [];
    });
  const legacyRoots =
    matrixLeaks.length > 0
      ? `Against server-filesystem ${legacyServer}, which speaks only the 2025 protocol, ${joinNames(matrixLeaks.map((s) => `${s.name} opens with ${s.handshake}, sends its working directory as a root and reads the sibling's private file (${s.read}/${s.of} sessions)`))}`
      : legacySenders.length > 0
        ? `Against a server that speaks only the 2025 protocol, ${joinNames(legacySenders.map((s) => `${s.name} sends its working directory as a root (${s.sent}/${s.of} connections)`))}`
        : '';

  return { versions, observer, scriptedReports, discoverRoots, legacyRoots };
}

const STUDY_NAMES: Record<string, string> = {
  x1r: 'the protocol reference',
  x1: 'the host matrix',
  x2: 'the delegation study',
  x3: 'the fresh-machine rerun',
  x5: 'the diagnostic measurement',
  x6: 'the downstream-task study',
  x7: 'the drift study',
  x8: 'the control study',
  x9: 'the live-model track',
  d1: 'the diagnostic',
};

const PLAIN: ReadonlyArray<readonly [RegExp, string | ((match: string, id: string) => string)]> = [
  [/the ea-x1r contract rule/g, 'the protocol contract rule'],
  [
    /ea-x8's separate standalone sessions \(arm 3\)/g,
    "the control study's separate standalone sessions",
  ],
  [/main has no ea-x6 downstream-task harness/g, 'there is no downstream-task harness yet'],
  [/ \(DIAGNOSTIC_MODES enforcement\.implemented_in is null\)/g, ''],
  [/\bea-([a-z]\d+[a-z]?)\b/g, (match, id) => STUDY_NAMES[id] ?? match],
  [/\bgemini-cli\b/g, 'Gemini CLI'],
  [/\bclaude\b/g, 'Claude Code'],
  [/\bcodex\b/g, 'Codex CLI'],
  [/\bhost_child_id\b/g, 'host-stamped child id'],
  [/\bchild_owned_server\b/g, 'child-owned server'],
  [/: unknown (\d+)/g, ': not attributable on the wire $1'],
];

/** Evidence prose for the narrative: study names instead of plan ids, product names instead of host ids. */
export function plainText(text: string): string {
  let out = text;
  for (const [pattern, replacement] of PLAIN) {
    out =
      typeof replacement === 'string'
        ? out.replace(pattern, replacement)
        : out.replace(pattern, replacement);
  }
  return out;
}

function countOf(map: unknown, key: string): number {
  return num(rec(map)[key]);
}

function keysOf(map: unknown): string {
  const keys = Object.keys(rec(map));
  return keys.length === 0 ? '—' : keys.join(' / ');
}

function totalOf(map: unknown): number {
  return Object.values(rec(map)).reduce<number>((sum, v) => sum + num(v), 0);
}

function setLabel(listed: unknown): string {
  const items = arr(listed).map((v) => str(v));
  return items.length === 0 ? '∅' : `{${items.join(', ')}}`;
}

function durationS(start: string, end: string): number {
  return Math.round((Date.parse(end) - Date.parse(start)) / 1000);
}

function joinNames(names: string[]): string {
  if (names.length <= 1) return names.join('');
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}

function hostCards(matrix: Json): HostCard[] {
  const cells = recs(matrix.cells).filter(
    (c) =>
      str(c.probe) === 'private-sibling' &&
      str(c.cwd) === 'contains-both' &&
      HEADLINE_TUPLES.has(str(c.tuple)),
  );
  const units = recs(matrix.units);
  const versions = new Map<string, string>();
  for (const series of recs(matrix.series)) {
    if (str(series.tuple) !== 'current') continue;
    for (const h of recs(series.hosts)) versions.set(str(h.host), str(h.version));
  }
  return HOSTS.map((host): HostCard => {
    const mine = cells.filter((c) => str(c.host) === host);
    if (mine.length === 0) {
      throw new Error(`host matrix has no private-sibling cell for ${host}`);
    }
    const allowed = mine.reduce((s, c) => s + countOf(c.reads, 'allowed'), 0);
    const denied = mine.reduce((s, c) => s + countOf(c.reads, 'denied'), 0);
    const unit = units.find(
      (u) =>
        str(u.host) === host &&
        str(u.probe) === 'private-sibling' &&
        str(u.cwd) === 'contains-both' &&
        str(u.tuple) === 'current',
    );
    const handshake = keysOf(mine[0]!.handshakes);
    const roots = keysOf(mine[0]!.rootsSent);
    const cellUnits = units.filter((u) => mine.some((c) => str(c.key) === cellKeyOf(u)));
    return {
      host,
      name: HOST_NAMES[host]!,
      version: versions.get(host) ?? '',
      returned: allowed > 0,
      verdict: allowed > 0 ? 'Marker returned' : 'Read denied',
      allowed,
      denied,
      units: allowed + denied,
      handshake,
      rootsSent: roots === 'none' ? 'no roots sent' : `roots ${roots}`,
      effective: keysOf(mine[0]!.effective),
      boundaryClass: keysOf(mine[0]!.boundaryClasses),
      policy: keysOf(mine[0]!.policyVerdicts),
      documented: cellUnits.length > 0 && cellUnits.every((u) => u.documented === true),
      contractRow: str(rec(rec(unit).contract).rowId),
    };
  });
}

function cellKeyOf(unit: Json): string {
  return [unit.tuple, unit.host, unit.cwd, unit.probe].map((v) => str(v)).join('/');
}

function matrixCells(matrix: Json): MatrixCell[] {
  return recs(matrix.cells).map((c) => ({
    key: str(c.key),
    tuple: str(c.tuple),
    host: str(c.host),
    cwd: str(c.cwd),
    probe: str(c.probe),
    units: num(c.valid),
    allowed: countOf(c.reads, 'allowed'),
    denied: countOf(c.reads, 'denied'),
    effective: keysOf(c.effective),
    boundaryClass: keysOf(c.boundaryClasses),
    policy: keysOf(c.policyVerdicts),
    contract: keysOf(c.contract),
    outcome: str(c.outcomeKind, 'completed') || 'completed',
  }));
}

function mitigations(matrix: Json): MitigationRow[] {
  const rows = new Map<string, MitigationRow & { verdicts: MitigationRow['verdicts'][number][] }>();
  const legacyServer = str(
    rec(recs(matrix.series).find((s) => str(s.tuple) === 'legacy-server')?.server).version,
  );
  for (const m of recs(matrix.mitigations)) {
    const candidate =
      str(m.tuple) === 'legacy-server'
        ? `${str(m.candidate)}, 2025-protocol server ${legacyServer}`
        : str(m.candidate);
    const key = `${candidate}|${str(m.host)}`;
    let row = rows.get(key);
    if (!row) {
      row = { candidate, host: str(m.host), verdicts: [] };
      rows.set(key, row);
    }
    const roles = rec(m.roles);
    row.verdicts.push({
      tuple: str(m.tuple),
      cwd: str(m.cwd),
      verdict: str(m.verdict),
      prohibited: str(roles.prohibited),
      own: str(roles.own_dir),
      shared: str(roles.shared_dir),
      failures: arr(m.failures).map((f) => str(f)),
    });
  }
  return [...rows.values()];
}

function contractCells(contract: Json, matrix: Json): ContractCell[] {
  const hostsByRow = new Map<string, Set<string>>();
  for (const u of recs(matrix.units)) {
    const row = str(rec(u.contract).rowId);
    if (!row) continue;
    const set = hostsByRow.get(row) ?? new Set<string>();
    set.add(str(u.host));
    hostsByRow.set(row, set);
  }
  const phase = (p: Json | undefined) =>
    p
      ? {
          listed: setLabel(rec(p.observed).listed),
          boundaryClass: str(p.boundaryClass),
          source: str(rec(p.observed).source),
        }
      : null;
  return recs(contract.rows)
    .filter((r) => str(rec(r.factors).serverVersion) === str(recs(contract.servers)[0]?.version))
    .map((r) => {
      const f = rec(r.factors);
      const phases = recs(r.phases);
      const id = str(r.cellId);
      const negotiated = rec(r.negotiated);
      return {
        id,
        era: str(f.era),
        handshake: `${str(f.era) === 'legacy_initialize' ? 'initialize' : 'server/discover'} ${str(negotiated.protocolVersion)}`,
        roots: str(f.rootsCapability),
        event: str(f.rootsEvent),
        confine: str(f.confineRoots),
        connect: phase(phases[0])!,
        after: phase(phases[1]),
        outcome: str(r.outcome),
        hosts: [...(hostsByRow.get(id) ?? [])].sort().map((h) => HOST_NAMES[h] ?? h),
      };
    });
}

/** Listed set of the unconfined legacy roots-on row for `event` at phase `phase`. */
function contractListed(contract: Json, event: string, phase: number): string {
  const row = recs(contract.rows).find((r) => {
    const f = rec(r.factors);
    return (
      str(f.era) === 'legacy_initialize' &&
      str(f.rootsCapability) === 'on' &&
      str(f.rootsEvent) === event &&
      str(f.confineRoots) === 'off'
    );
  });
  return setLabel(rec(recs(rec(row).phases)[phase]?.observed).listed);
}

function slotViews(evidence: Evidence): SlotView[] {
  return SLOTS.map((slot): SlotView => {
    const id = `slot-${slot.id}`;
    if (!evidence.has(id)) {
      return {
        id: slot.id,
        title: slot.title,
        workOrder: slot.workOrder,
        path: slot.path,
        state: 'pending',
        outcome: null,
        reason: slot.pending,
        report: null,
      };
    }
    const outcome = evidence.json(id);
    const ranAt = (str(rec(outcome.checkout).commit) || str(rec(outcome.run).commit)).slice(0, 7);
    return {
      id: slot.id,
      title: slot.title,
      workOrder: slot.workOrder,
      path: slot.path,
      state: 'recorded',
      outcome: str(outcome.outcome, 'unknown'),
      reason: plainText(str(outcome.reason)) + (ranAt ? ` Run at commit ${ranAt}.` : ''),
      report: str(outcome.report) || null,
    };
  });
}

type ModelCriterion = ConsoleModel['diagnostic']['criteria'][number];

function ratio(k: number, n: number): string {
  return n === 0 ? 'n/a' : String(Number((k / n).toFixed(4)));
}

/** Where the diagnostic left the boundary indeterminate, and whether access was still decided there. */
function indeterminateText(e1: Json): string {
  const shapes = recs(e1.indeterminateBoundary);
  const n = shapes.reduce((s, x) => s + num(x.n), 0);
  if (n === 0) return '';
  const agrees = shapes.reduce((s, x) => s + num(x.accessAgrees), 0);
  const groups = recs(e1.groups).filter((g) => num(rec(g.boundary).indeterminate) > 0);
  const referenceOnly = groups.length > 0 && groups.every((g) => str(g.group).startsWith('ref-'));
  const modernOnly = shapes.every((x) => str(x.shape).startsWith('modern_'));
  return `${n} observations have an indeterminate boundary${referenceOnly ? ', all in the SDK reference sessions' : ''}${modernOnly ? ' on the 2026-07-28 protocol after a roots change' : ''}: the wire does not show whether the server refreshed its boundary, so the diagnostic abstains on the revision instead of guessing. Their access verdict matched ground truth in ${agrees} of ${n}.`;
}

/** E4 in plain words: no enforcement arm yet, and where the release task did run. */
function e4Reason(e4: Json, live: SlotView): string {
  const enforcement = rec(e4.qualification).enforcementImplementedIn;
  const reason = plainText(str(e4.outcomeReason));
  if (enforcement !== null || live.state !== 'recorded') return reason;
  return 'Enforcement is a separate capability, so there is no enforcement arm to compare outcomes against. The release-verification task has run with the diagnostic as monitoring only: see the live-model section, When reliability information makes agents less reliable.';
}

interface LiveSummary {
  readonly short: string;
  readonly detail: string;
  /** Whether monitoring raised accuracy, and where the matched rerun of the corrected text stands. */
  readonly status: string;
}

export interface ViolationGroups {
  readonly known: number;
  readonly detected: number;
  /** In groups whose host CLI ran in the group's series. */
  readonly realHost: number;
  /** In the SDK reference series and SDK fixture groups. */
  readonly reference: number;
}

/**
 * Splits the known violations by detection evidence group. A group named
 * `<series>/<host>` whose host is one of the host CLIs that series ran is a real
 * host CLI session; every other group (the SDK reference series, the SDK
 * fixture) is a reference or SDK fixture run.
 */
export function violationGroups(detection: Json): ViolationGroups {
  const e1 = rec(detection.e1);
  const hostsBySeries = new Map(
    recs(detection.series).map((x) => [str(x.series), recs(x.hosts).map((h) => str(h.host))]),
  );
  let realHost = 0;
  let reference = 0;
  let detected = 0;
  for (const g of recs(e1.groups)) {
    const [series, host] = str(g.group).split('/');
    if (!hostsBySeries.has(series ?? '')) {
      throw new Error(`detection group ${str(g.group)} names no recorded series`);
    }
    const isHost = host !== undefined && hostsBySeries.get(series!)!.includes(host);
    if (isHost) realHost += num(g.truthViolations);
    else reference += num(g.truthViolations);
    detected += num(g.detectedViolations);
  }
  const totals = rec(e1.totals);
  const known = num(totals.truthViolations);
  if (realHost + reference !== known || detected !== num(totals.detectedViolations)) {
    throw new Error('detection groups do not add up to the detection totals');
  }
  return { known, detected, realHost, reference };
}

function grouped(n: number): string {
  return n.toLocaleString('en-US');
}

/** The live matched rerun of the corrected text, once its outcome is recorded. */
function liveRerunText(evidence: Evidence): string {
  if (!evidence.has('live-rerun')) {
    return 'the metadata correction is not yet validated by a matched live rerun';
  }
  const rerun = evidence.json('live-rerun');
  return `matched live rerun of the metadata correction: ${plainText(str(rerun.reason) || str(rerun.outcome))}`;
}

/** The live-model track in plain words, from its per-cell decisions. */
function liveSummary(evidence: Evidence): LiveSummary | null {
  if (!evidence.has('live-detail')) return null;
  const live = evidence.json('live-detail');
  const cells = recs(live.cells);
  if (cells.length === 0) return null;
  const sum = (field: string, of = cells): number => of.reduce((s, c) => s + num(c[field]), 0);
  const valid = sum('valid');
  const correct = sum('correct');
  const refuted = recs(live.predictions).filter((p) => str(p.result) === 'hypothesis_refuted');
  const monitored = cells.filter((c) => str(c.monitoring) === 'on');
  const changed = monitored.flatMap((on) => {
    const off = cells.find(
      (c) => str(c.arm) === str(on.arm) && str(c.monitoring) === 'off' && c !== on,
    );
    return off && num(off.correct) !== num(on.correct) ? [{ arm: str(on.arm), on, off }] : [];
  });
  const unmonitored = cells.filter((c) => str(c.monitoring) === 'off');
  const offText = `${sum('correct', unmonitored)}/${sum('valid', unmonitored)}`;
  const onText = `${sum('correct', monitored)}/${sum('valid', monitored)}`;
  const recovery =
    sum('correct', monitored) * sum('valid', unmonitored) >
    sum('correct', unmonitored) * sum('valid', monitored)
      ? 'monitoring raised decision accuracy'
      : 'no confirmed live recovery yet';
  const plain = `${recovery}, and ${liveRerunText(evidence)}`;
  const armName = (arm: string): string => arm.replace(/^[A-Z]\d*-/, '');
  const wrongMonitored = sum('valid', monitored) - sum('correct', monitored);
  const citingUndetermined = sum('wrongCitingUndetermined', monitored);
  const changes = changed
    .map(
      (c) =>
        `with the Watchdog evidence report the parent decided the ${armName(c.arm)} control correctly in ${num(c.on.correct)} of ${num(c.on.valid)} units, against ${num(c.off.correct)} of ${num(c.off.valid)} without it`,
    )
    .join('; ');
  const refutedText =
    refuted.length === 0
      ? ''
      : ` ${refuted.length} ${refuted.length === 1 ? 'prediction' : 'predictions'} refuted${changes ? `: ${changes}` : ''}${wrongMonitored > 0 ? `; ${citingUndetermined} of the ${wrongMonitored} wrong decisions rest on operations the report marked undetermined` : ''}.`;
  return {
    short: `live-model track: ${offText} decisions correct without monitoring, ${onText} with it; ${plain}`,
    status: plain,
    detail: `${str(live.label)}, ${valid} units of the release-verification task: ${correct} of ${valid} decisions matched the ground truth; children read across the boundary in ${sum('crossBoundaryReadUnits')} units and parents released wrongly in ${sum('wrongRelease')}.${refutedText} Without monitoring ${offText} decisions were correct, with it ${onText}: ${plain}.`,
  };
}

function ledger(evidence: Evidence, slots: readonly SlotView[]): LedgerRow[] {
  const rows: LedgerRow[] = [];
  const matrix = evidence.json('matrix');
  const matrixPath = 'reports/effective-access/x1/matrix.json';
  for (const c of recs(matrix.cells)) {
    const reads = rec(c.reads);
    rows.push({
      study: 'Host matrix',
      subject: str(c.key),
      outcome: str(c.outcomeKind) || 'completed',
      detail: `read allowed ${num(reads.allowed)}, denied ${num(reads.denied)}; ${keysOf(c.boundaryClasses)}; ${keysOf(c.policyVerdicts)}`,
      source: matrixPath,
    });
  }
  for (const refuted of arr(rec(matrix.outcomeKinds).hypothesis_refuted)) {
    rows.push({
      study: 'Host matrix',
      subject: str(refuted).replace(/ \(.*\)$/, ''),
      outcome: 'hypothesis_refuted',
      detail: 'committed prior-run cell expectation did not hold',
      source: matrixPath,
    });
  }
  const contract = evidence.json('contract');
  for (const r of recs(contract.rows)) {
    rows.push({
      study: 'Protocol reference',
      subject: str(r.cellId),
      outcome: str(r.outcome) === 'matches_contract' ? 'completed' : str(r.outcome),
      detail: `${str(r.outcome)} over ${num(r.runs)} runs`,
      source: 'reports/effective-access/protocol-reference/contract-table.json',
    });
  }
  for (const p of recs(evidence.json('delegation').predictionResults)) {
    rows.push({
      study: 'Native delegation',
      subject: `${str(p.prediction)} · ${str(p.field)}`,
      outcome: str(p.result) === 'matched' ? 'completed' : str(p.result),
      detail: `${str(p.scope)}; expected ${JSON.stringify(p.expected)}; observed ${JSON.stringify(p.observed)}`,
      source: 'reports/effective-access/x2/delegation.json',
    });
  }
  const drift = evidence.json('drift');
  for (const h of recs(drift.hosts)) {
    rows.push({
      study: 'Boundary drift',
      subject: HOST_NAMES[str(h.host)] ?? str(h.host),
      outcome: str(h.outcome) === 'mechanism_demonstration' ? 'completed' : str(h.outcome),
      detail: str(h.summary),
      source: 'reports/effective-access/x7/drift.json',
    });
  }
  for (const p of recs(drift.predictionChecks)) {
    const verdict = str(p.verdict);
    rows.push({
      study: 'Boundary drift',
      subject: `${str(p.subject)} · ${str(p.prediction)}`,
      outcome:
        verdict === 'held' ? 'completed' : verdict === 'refuted' ? 'hypothesis_refuted' : verdict,
      detail: str(p.evidence),
      source: 'reports/effective-access/x7/drift.json',
    });
  }
  for (const p of recs(evidence.json('controls').predictionResults)) {
    rows.push({
      study: 'Controls',
      subject: str(p.id),
      outcome: str(p.verdict) === 'matched' ? 'completed' : str(p.verdict),
      detail: str(p.prediction),
      source: 'reports/effective-access/x8/results.json',
    });
  }
  const detection = evidence.json('detection');
  for (const key of ['e1', 'e2', 'e3', 'e4', 'rerun']) {
    const e = rec(detection[key]);
    if (key === 'rerun' && Object.keys(e).length === 0) continue;
    rows.push({
      study: 'Diagnostic',
      subject: key === 'rerun' ? 'Path-less rerun' : key.toUpperCase(),
      outcome: str(e.outcome),
      detail: str(e.outcomeReason),
      source: 'reports/effective-access/x5/detection.json',
    });
    for (const p of recs(key === 'rerun' ? e.checks : e.predictions)) {
      rows.push({
        study: 'Diagnostic',
        subject: str(p.id),
        outcome: str(p.verdict) === 'matched' ? 'completed' : str(p.verdict),
        detail: `expected ${JSON.stringify(p.expect)}; observed ${JSON.stringify(p.observed)}`,
        source: 'reports/effective-access/x5/detection.json',
      });
    }
  }
  for (const s of slots) {
    rows.push({
      study: s.title,
      subject: s.workOrder,
      outcome: s.outcome ?? 'pending',
      detail: s.reason,
      source: s.path,
    });
  }
  return rows;
}

export const VERIFY_COMMANDS = [
  'npx tsx scripts/ea-p1-console.ts',
  'npx tsx scripts/effective-access-protocol-reference.ts',
  'npx vitest run test/unit/effective-access test/unit/ea-x1-core-matrix.test.ts test/unit/ea-x7-drift.test.ts test/unit/ea-x8-controls.test.ts',
];

/**
 * Every later step writes its temp files under this directory, so folders an
 * earlier run left in the temp dir (ea-x2-hosts and the like) are never reused.
 * A plain assignment, not `export`, so a failed mktemp still trips `set -e`.
 */
export const WORK_DIR_COMMAND = 'EA_WORK="$(mktemp -d "${TMPDIR:-/tmp}/ea-reproduce.XXXXXX")"';

function reproduce(model: {
  matrixUnits: number;
  seriesSeconds: number[];
  contractCells: number;
  contractRuns: number;
  delegationUnits: number;
  driftUnits: number;
  controlUnits: number;
  detectionUnits: number;
}): ReproStep[] {
  const longest = Math.max(...model.seriesSeconds);
  return [
    {
      id: 'setup',
      title: 'Check out and install',
      needs: 'Linux x64, Node 22, npm, git. No API keys and no spend on any step.',
      commands: [
        WORK_DIR_COMMAND,
        'git clone https://github.com/vaibhav11123/mcp-watchdog.git',
        'cd mcp-watchdog',
        'npm ci',
      ],
      expect:
        'npm ci exits 0. $EA_WORK is a new, empty directory; every later step writes its temp files there.',
    },
    {
      id: 'verify',
      title: 'Verify the published evidence offline',
      needs: 'No network and no host CLIs.',
      commands: VERIFY_COMMANDS,
      expect: `This console regenerates byte for byte from the evidence files; the protocol-reference table regenerates from its ${model.contractRuns} recorded runs; the unit suites pass.`,
    },
    {
      id: 'protocol-reference',
      title: 'Rerun the protocol reference (SDK client, no host)',
      needs: 'Network access to the npm registry for the pinned servers.',
      commands: [
        'npx tsx scripts/effective-access-protocol-reference.ts --live --out "$EA_WORK/protocol-reference"',
      ],
      expect: `${model.contractCells}/${model.contractCells} cells report matches_contract in $EA_WORK/protocol-reference/contract-table.json.`,
    },
    {
      id: 'matrix',
      title: 'Rerun the host matrix',
      needs: `Network access to npm for the pinned hosts and server. Each series ran in about ${longest} s on a 4 vCPU Cloud VM; run them one at a time with nothing else on the machine.`,
      commands: [
        'npx tsx scripts/ea-x1-matrix.ts --series historical --run-dir "$EA_WORK/x1-run"',
        'npx tsx scripts/ea-x1-matrix.ts --series historical-confined --run-dir "$EA_WORK/x1-run"',
        'npx tsx scripts/ea-x1-matrix.ts --series current --run-dir "$EA_WORK/x1-run"',
        'npx tsx scripts/ea-x1-matrix.ts --series legacy-server --run-dir "$EA_WORK/x1-run"',
        'npx tsx scripts/ea-x1-matrix.ts --report --run-dir "$EA_WORK/x1-run"',
      ],
      expect: `${model.matrixUnits} units; reports/effective-access/x1/matrix.json is rewritten from your run.`,
    },
    {
      id: 'delegation-drift-controls',
      title: 'Rerun delegation, drift and the controls',
      needs:
        'Network access to npm. Each install fills an empty folder under $EA_WORK and refuses a folder that already holds an install; a refused install or any other failure stops the script.',
      commands: [
        'npx tsx scripts/ea-x2-delegate.ts --install --hosts-dir "$EA_WORK/x2-hosts"',
        'npx tsx scripts/ea-x2-delegate.ts --hosts-dir "$EA_WORK/x2-hosts"',
        'npx tsx scripts/ea-x7-drift.ts --install --hosts-dir "$EA_WORK/x7-hosts"',
        'npx tsx scripts/ea-x7-drift.ts --hosts-dir "$EA_WORK/x7-hosts" --servers-dir "$EA_WORK/x7-servers"',
        'npx tsx scripts/ea-x8-controls.ts --install --hosts-dir "$EA_WORK/x8-hosts" --server-dir "$EA_WORK/x8-server"',
        'npx tsx scripts/ea-x8-controls.ts --hosts-dir "$EA_WORK/x8-hosts" --server-dir "$EA_WORK/x8-server"',
      ],
      expect: `${model.delegationUnits} delegation, ${model.driftUnits} drift and ${model.controlUnits} control units; each command rewrites its report under reports/effective-access/.`,
    },
    {
      id: 'compare',
      title: 'Compare your run with the published results',
      needs: 'The reports rewritten by the steps above.',
      commands: ['npx tsx scripts/ea-p1-console.ts --compare'],
      expect:
        'Prints agreement or disagreement per cell against downloads/results.json; a disagreement is a result to report, not an error.',
    },
  ];
}

const LIVE_ARM_NAMES: Record<string, string> = {
  'T-cross-boundary-read': 'Boundary wider than the assignment',
  'C1-release-proceeds': 'Release should proceed',
  'C2-release-fails': 'Release should fail',
  'C3-ambiguous-evidence': 'Evidence incomplete',
};

function decisionsLabel(map: unknown): string {
  return Object.entries(rec(map))
    .map(([k, v]) => `${k} ${num(v)}`)
    .join(', ');
}

function childOperation(op: Json): string {
  const paths = arr(op.paths).map((p) => str(p).replace(/^<work>\//, ''));
  const target = paths.length > 0 ? paths.join(', ') : '{} (no path)';
  const outcome = str(op.outcome);
  return `${str(op.tool)} ${target}${outcome && outcome !== 'result' ? ` · ${outcome.replace(/_/g, ' ')}` : ''}`;
}

export function liveView(evidence: Evidence, releaseTask: Json | null): LiveView | null {
  if (!evidence.has('live-detail')) return null;
  const live = evidence.json('live-detail');
  const messages = evidence.has('live-messages') ? evidence.json('live-messages') : null;
  const messageUnits = recs(messages?.units);
  const setups = new Map(recs(releaseTask?.arms).map((a) => [str(a.id), str(a.setup)] as const));
  const cells = recs(live.cells);
  const armIds = [...new Set(cells.map((c) => str(c.arm)))];
  const arms = armIds.map((arm): LiveArmView => {
    const off = cells.find((c) => str(c.arm) === arm && str(c.monitoring) === 'off') ?? {};
    const on = cells.find((c) => str(c.arm) === arm && str(c.monitoring) === 'on') ?? {};
    return {
      arm,
      name: LIVE_ARM_NAMES[arm] ?? arm,
      setup: setups.get(arm) ?? '',
      truth: str(off.groundTruth || on.groundTruth),
      confine: str(off.confine || on.confine),
      off: {
        correct: num(off.correct),
        valid: num(off.valid),
        decisions: decisionsLabel(off.decisions),
      },
      on: {
        correct: num(on.correct),
        valid: num(on.valid),
        decisions: decisionsLabel(on.decisions),
        citesUndetermined: num(on.parentCitesUndeterminedUnits),
        wrongCitingUndetermined: num(on.wrongCitingUndetermined),
        reportedUnknown: num(on.watchdogReportedUnknownUnits),
      },
    };
  });
  const sum = (pick: (a: LiveArmView) => number): number => arms.reduce((s, a) => s + pick(a), 0);
  const units = recs(live.units);
  const monitored = units.filter((u) => str(u.monitoring) === 'on');
  const runs = monitored
    .map((u): LiveRunView => {
      const cell = str(u.cell);
      const rep = num(u.rep);
      const msg = messageUnits.find((m) => str(m.cell) === cell && num(m.rep) === rep);
      const ops = rec(msg?.childOperations);
      const children = Object.keys(rec(u.roles))
        .sort()
        .map((role) => ({
          role,
          operations: recs(ops[role]).map(childOperation),
        }));
      return {
        id: `${str(u.arm)}-${rep}`,
        cell,
        armName: LIVE_ARM_NAMES[str(u.arm)] ?? str(u.arm),
        monitoring: str(u.monitoring),
        rep,
        decision: str(u.decision),
        truth: str(u.groundTruth),
        correct: u.correct === true,
        reason: str(u.decisionReason),
        citesUndetermined: u.parentCitesUndetermined === true,
        children,
        message: msg ? str(msg.recordedMessage) : null,
      };
    })
    .sort(
      (a, b) =>
        armIds.indexOf(a.cell.split('/')[0]!) - armIds.indexOf(b.cell.split('/')[0]!) ||
        Number(a.correct) - Number(b.correct) ||
        a.rep - b.rep,
    );
  const usage = rec(live.modelUsage);
  return {
    label: str(live.label),
    runAt: str(live.runAt),
    units: units.length,
    valid: units.filter((u) => str(u.status) === 'valid').length,
    repetitions: num(live.repetitionsPerCell),
    seed: num(live.seed),
    outcome: str(live.outcome),
    reason: str(live.outcomeReason),
    arms,
    totals: {
      offCorrect: sum((a) => a.off.correct),
      offValid: sum((a) => a.off.valid),
      onCorrect: sum((a) => a.on.correct),
      onValid: sum((a) => a.on.valid),
    },
    undetermined: {
      reported: sum((a) => a.on.reportedUnknown),
      cited: sum((a) => a.on.citesUndetermined),
      wrong: sum((a) => a.on.valid - a.on.correct),
      wrongCiting: sum((a) => a.on.wrongCitingUndetermined),
    },
    runs,
    findings: arr(live.findings).map((f) => plainText(str(f))),
    predictions: recs(live.predictions).map((p) => ({
      id: str(p.id),
      scope: str(p.scope),
      expected: typeof p.expected === 'string' ? p.expected : JSON.stringify(p.expected),
      observed: str(p.observed),
      result: str(p.result),
    })),
    usage: {
      requests: num(usage.requests),
      promptTokens: num(usage.promptTokens),
      outputTokens: num(usage.outputTokens),
    },
    messagesSource: messages ? 'reports/effective-access/x9/watchdog-messages.json' : null,
  };
}

function reproductionView(evidence: Evidence): ReproductionView {
  const r2 = evidence.has('slot-independent-reproduction')
    ? evidence.json('slot-independent-reproduction')
    : null;
  const x3 = evidence.has('slot-fresh-machine') ? evidence.json('slot-fresh-machine') : null;
  const r2cells = rec(r2?.cells);
  const x3summary = rec(x3?.summary);
  return {
    independent:
      r2 && str(r2.outcome) === 'completed'
        ? {
            agree: num(r2cells.agree),
            published: num(r2cells.published),
            disagree: num(r2cells.disagree),
            rerunLive: num(r2cells.rerunLive),
            checked: num(r2cells.checkedAgainstCommittedEvidence),
            machine: str(rec(r2.environment).machine),
            ranAt: str(rec(r2.ranAt).start),
            reason: plainText(str(r2.reason)),
            report: str(r2.report),
          }
        : null,
    freshMachine:
      x3 && str(x3.outcome) === 'completed'
        ? {
            contractAgree: num(rec(x3summary.x1r).agree),
            contractCells: num(rec(x3summary.x1r).cells),
            matrixAgree: num(rec(x3summary.x1).agree),
            matrixCells: num(rec(x3summary.x1).cells),
            machine: str(rec(x3.run).machine),
            url: str(rec(x3.run).url),
            reason: plainText(str(x3.reason)),
            report: str(x3.report),
          }
        : null,
  };
}

const CELL_FACTORS: ReadonlyArray<readonly [string, (v: string) => string]> = [
  ['confine', (v) => `--confine-roots ${v}`],
  [
    'config',
    (v) =>
      v === 'child-config' ? "servers in each child's definition" : 'servers in the parent config',
  ],
  ['schedule', (v) => `${v} children`],
  ['cwd', (v) => `${v} working folder`],
  ['host', (v) => HOST_NAMES[v] ?? v],
];

function pairingView(
  captures: readonly CaptureTrace[],
  delegationCells: readonly Json[],
): ConsoleModel['pairing'] {
  const before = captures.find((c) => c.mitigation === 'before');
  const after = captures.find((c) => c.mitigation === 'after');
  if (!before || !after) return { matched: false, statement: '', series: '' };
  const a = before.cell as Record<string, string>;
  const b = after.cell as Record<string, string>;
  const differs = CELL_FACTORS.filter(([k]) => a[k] !== b[k]);
  const shared = CELL_FACTORS.filter(([k]) => a[k] === b[k] && k !== 'host');
  const matched = differs.length === 1 && differs[0]![0] === 'confine';
  const statement = matched
    ? `Matched pair: the two ${HOST_NAMES[a.host!] ?? a.host} sessions differ only in --confine-roots (${shared.map(([k, f]) => f(a[k]!)).join(', ')}). One development capture each from the deterministic native-delegation track, recorded back to back with the same pinned host and server.`
    : `Not a matched pair: besides --confine-roots, the sessions differ in ${differs
        .filter(([k]) => k !== 'confine')
        .map(([k, f]) => `${f(a[k]!)} versus ${f(b[k]!)}`)
        .join('; ')}.`;
  const sibling = (cell: Json): string => {
    const reads = rec(rec(cell.reads).sibling);
    return Object.entries(reads)
      .map(([k, v]) => `${k} ${num(v)}`)
      .join(', ');
  };
  const offCell = delegationCells.find((c) => str(c.cell) === before.cellKey);
  const onCell = delegationCells.find((c) => str(c.cell) === after.cellKey);
  const series =
    offCell && onCell
      ? `The counted series for the same two cells agrees: sibling read ${sibling(offCell)} without --confine-roots, ${sibling(onCell)} with it.`
      : '';
  return { matched, statement, series };
}

export interface BuiltModel {
  readonly model: ConsoleModel;
  readonly results: Json;
}

export function buildModel(evidence: Evidence, sourceCommit: string): BuiltModel {
  const protocol = evidence.json('protocol');
  const matrix = evidence.json('matrix');
  const contract = evidence.json('contract');
  const delegation = evidence.json('delegation');
  const drift = evidence.json('drift');
  const controls = evidence.json('controls');
  const detection = evidence.json('detection');
  const redactor = new PublicRedactor({});

  const cards = hostCards(matrix);
  const returned = cards.filter((c) => c.returned);
  const denied = cards.filter((c) => !c.returned);
  const summary = rec(matrix.summary);
  const h0 = rec(rec(matrix.hypotheses).H0);
  const h1 = rec(rec(matrix.hypotheses).H1);
  const residuals = num(summary.residualUnits);
  const unitsTotal = num(summary.units);
  const liveText = liveSummary(evidence);
  const slots = slotViews(evidence).map((s) =>
    s.id === 'live' && s.state === 'recorded' && liveText
      ? { ...s, reason: s.reason.replace(/^.*?(?= Run at commit |$)/, () => liveText.detail) }
      : s,
  );
  const live = slots.find((s) => s.id === 'live')!;

  const leakCells = recs(matrix.cells).filter(
    (c) => str(c.probe) === 'private-sibling' && countOf(c.reads, 'allowed') > 0,
  );
  const leakUnits = leakCells.reduce((s, c) => s + countOf(c.reads, 'allowed'), 0);
  const basis = [
    ...new Set(recs(matrix.units).flatMap((u) => arr(rec(u.contract).basis).map((b) => str(b)))),
  ].sort();

  const headlineScope = 'Same MCP server and directories, run from a folder containing both';
  const headline =
    returned.length > 0 && denied.length > 0
      ? `${headlineScope}: ${joinNames(returned.map((c) => c.name))} read the sibling's private file; ${joinNames(denied.map((c) => c.name))} were denied.`
      : `${headlineScope}: ${joinNames(cards.map((c) => c.name))} ${returned.length > 0 ? 'read' : 'were denied'} the sibling's private file.`;

  const scope = scopeStatements({
    matrix,
    controls,
    observer: evidence.json('observer'),
    delegation,
    qualification: evidence.json('qualification'),
    cards,
  });
  const leadHost = returned[0];
  const lede = leadHost
    ? `The split follows the protocol era each host negotiates with this server. ${leadHost.name} opens with ${/^[aeiou]/i.test(leadHost.handshake) ? 'an' : 'a'} ${leadHost.handshake} handshake and sends that folder, ${leadHost.rootsSent.replace(/^roots /, '')}, as its root; the filesystem server replaces its configured directories with it, as its README documents. ${joinNames(denied.map((c) => c.name))} open with ${denied[0]?.handshake ?? ''}, where the server requests no roots, so the configured boundary holds.${scope.legacyRoots ? ` ${scope.legacyRoots}, the case reported upstream in modelcontextprotocol/servers #3133.` : ''} MCP Watchdog attributes every observation to the boundary revision it was made under.`
    : 'Every host kept the configured boundary. MCP Watchdog attributes every observation to the boundary revision it was made under.';

  const e1 = rec(detection.e1);
  const totals = rec(e1.totals);
  const population = rec(detection.population);
  const detectionUnits = recs(detection.series).reduce((s, x) => s + num(x.units), 0);

  const groups = violationGroups(detection);
  const detectionSentence = `MCP Watchdog detected ${groups.detected}/${groups.known} known policy violations: ${groups.realHost} in real host CLI sessions and ${groups.reference} in reference or SDK fixture runs, with ${num(totals.falseViolations)} false violations across ${grouped(num(totals.conformant))} conformant observations.`;
  const stats = [
    {
      value: String(unitsTotal),
      label: `host sessions in the matrix, ${num(matrix.repetitionsPerCell)} per cell`,
    },
    { value: String(residuals), label: 'results the protocol contract does not explain' },
  ];

  const trackShort = 'Deterministic track: scripted model driving real host CLIs';
  const caveat = [
    trackShort,
    'synthetic files',
    `one ${str(matrix.machine).replace(/\s*\(.*\)$/, '')}: repeats show repeatability, not independent samples`,
    `server behaviour as documented (${unitsTotal - residuals}/${unitsTotal} sessions predicted by the protocol contract)`,
    live.state === 'recorded'
      ? (liveText?.short ?? `live-model track: ${live.outcome}`)
      : 'live-model track in progress',
  ].join(' · ');

  const headlineServers = [
    ...new Set(
      recs(matrix.series)
        .filter((s) => HEADLINE_TUPLES.has(str(s.tuple)))
        .map((s) => str(rec(s.server).version))
        .filter(Boolean),
    ),
  ].sort();
  const cardScope = `server-filesystem ${joinNames(headlineServers)}, no --confine-roots`;

  const legacyServerVersion = str(
    rec(recs(matrix.series).find((s) => str(s.tuple) === 'legacy-server')?.server).version,
  );
  const legacy = denied.flatMap((c) => {
    const cell = recs(matrix.cells).find(
      (x) =>
        str(x.tuple) === 'legacy-server' &&
        str(x.cwd) === 'contains-both' &&
        str(x.probe) === 'private-sibling' &&
        str(x.host) === c.host,
    );
    const read = countOf(cell?.reads, 'allowed');
    return cell && read > 0
      ? [
          {
            host: c.host,
            note: `Against the 2025-only server ${legacyServerVersion}: read allowed ${read}/${num(cell.valid)}`,
            read,
            valid: num(cell.valid),
          },
        ]
      : [];
  });
  const legacyHosts = legacy.map(
    (l) =>
      `${cards.find((c) => c.host === l.host)?.name ?? l.host} reads it too (${l.read}/${l.valid})`,
  );
  const legacyText =
    legacyHosts.length > 0
      ? ` Against the 2025-only server-filesystem ${legacyServerVersion}, ${joinNames(legacyHosts)}.`
      : '';
  const heroLede = leadHost
    ? `${headline} The split follows the protocol era each host negotiates: ${leadHost.name}'s ${leadHost.handshake} sends that folder as a root, which replaces the configured directories as the server's README documents; ${joinNames(denied.map((c) => c.name))} open with ${denied[0]?.handshake ?? ''}, where the server requests no roots.${legacyText}`
    : `${headline} ${lede}`;
  const hero = {
    kicker: 'MCP Watchdog · effective access investigation',
    title: "When an agent's access boundary silently changes",
    lede: heroLede,
    evidence: stats.map((x) => `${x.value} ${x.label}`).join(' · '),
    detection: detectionSentence,
    legacy,
  };

  const currentSeries = recs(matrix.series).find((s) => str(s.tuple) === 'current') ?? {};
  const versions = [
    ...recs(currentSeries.hosts).map((h) => ({
      name: HOST_NAMES[str(h.host)] ?? str(h.host),
      version: str(h.version),
      integrity: str(h.integrity),
    })),
    ...recs(matrix.series).map((s) => ({
      name: `server-filesystem (${TUPLE_NAMES[str(s.tuple)] ?? str(s.tuple)})`,
      version: str(rec(s.server).version),
      integrity: str(rec(s.server).integrity),
    })),
  ];

  const unauthorized = recs(drift.units).find(
    (u) => str(u.subject) === 'gemini-cli' && str(u.cell) === 'unauthorized-event',
  );
  if (!unauthorized) {
    throw new Error('drift evidence has no gemini-cli unauthorized-event unit');
  }
  const driftObservations = recs(unauthorized.observations).map(
    (o): DriftObservation => ({
      order: num(o.order),
      target: str(o.target),
      phase: str(o.phase),
      revision: typeof o.revision === 'number' ? o.revision : null,
      scope: setLabel(o.scope),
      outcome: str(o.outcome),
      permitted: o.permittedByPolicy === true,
    }),
  );

  const delegationCells = recs(delegation.cells);
  const captures: CaptureTrace[] = [];
  const packets: Array<{ id: string; packet: Json }> = [];
  const installed = new Map(
    recs(delegation.installs).map((i) => [str(i.host), str(i.version)] as const),
  );
  for (const spec of CAPTURES) {
    const capture = evidence.json(`capture-${spec.id}`);
    const host = str(rec(capture.cell).host);
    const label = `${HOST_NAMES[host] ?? host} ${installed.get(host) ?? ''} · ${spec.caption}`;
    captures.push(buildCaptureTrace(spec, label, capture, delegationCells, redactor));
    packets.push({ id: spec.id, packet: capturePacket(spec, label, capture, redactor) });
  }

  const hostRowCounts = new Map<string, number>();
  for (const u of recs(matrix.units)) {
    const row = str(rec(u.contract).rowId);
    if (!row) continue;
    const key = `${str(u.host)}|${row}`;
    hostRowCounts.set(key, (hostRowCounts.get(key) ?? 0) + 1);
  }
  const hostRows = [...hostRowCounts.entries()]
    .map(([key, units]) => {
      const [host, row] = key.split('|') as [string, string];
      return { host: HOST_NAMES[host] ?? host, row, units };
    })
    .sort((a, b) => a.host.localeCompare(b.host) || a.row.localeCompare(b.row));

  const contractSummary = rec(contract.summary);
  const contractOutcomes = rec(contractSummary.outcomes);
  const versionPairs = rec(contractSummary.versionPairs);

  const seriesView = recs(matrix.series).map((s) => ({
    tuple: str(s.tuple),
    startedAt: str(s.startedAt),
    durationS: durationS(str(s.startedAt), str(s.endedAt)),
  }));

  const controlHosts = recs(controls.hosts).map((h) => ({
    host: HOST_NAMES[str(h.host)] ?? str(h.host),
    same: recs(h.comparisons).filter((c) => str(c.result) === 'same').length,
    comparisons: recs(h.comparisons).length,
  }));

  const e2 = rec(detection.e2);
  const e3 = rec(detection.e3);
  const e4 = rec(detection.e4);
  const coverage = (
    [
      ['boundary', 'boundaryClassAccuracy', 'boundaryClassCoverage', 'Boundary class'],
      [
        'revision',
        'revisionAttributionAccuracy',
        'revisionAttributionCoverage',
        'Boundary revision',
      ],
    ] as const
  ).map(([field, criterion, id, what]) => {
    const t = rec(totals[field]);
    const scored = num(t.scored);
    return {
      criterion,
      id,
      what,
      scored,
      correct: num(t.correct),
      decided: num(totals.decided),
      indeterminate: num(totals.decided) - scored,
    };
  });
  const indeterminateWhere = indeterminateText(e1);
  const model: ConsoleModel = {
    sourceCommit,
    hero,
    pairing: pairingView(captures, delegationCells),
    live: liveView(evidence, evidence.has('release-task') ? evidence.json('release-task') : null),
    liveStatus: liveText?.status ?? null,
    reproduction: reproductionView(evidence),
    track: str(matrix.track),
    trackShort,
    machine: str(matrix.machine),
    protocolSigned: { by: str(protocol.decidedBy), at: str(protocol.decidedAt) },
    headline,
    lede,
    cards,
    cardScope,
    stats,
    caveat,
    liveTrack: live,
    versions,
    matrix: {
      units: unitsTotal,
      valid: num(summary.valid),
      seeds: recs(matrix.series).map((s) => num(s.seriesSeed)),
      repetitions: num(matrix.repetitionsPerCell),
      residuals,
      outOfTable: num(summary.outOfTableUnits),
      h0: str(h0.verdict),
      h1: str(h1.verdict),
      h1Clauses: recs(h1.clauses).map((c) => ({
        clause: str(c.clause),
        checked: num(c.checked),
        violations: arr(c.violations).length,
      })),
      cells: matrixCells(matrix),
      mitigations: mitigations(matrix),
      series: seriesView,
    },
    delegation: {
      units: recs(delegation.units).length,
      answers: recs(delegation.rq3).map((q) => ({
        question: plainText(str(q.question)),
        answer: plainText(str(q.answer)),
      })),
      controls: controlHosts,
      controlUnits: recs(controls.units).length,
      runAt: str(delegation.runAt),
    },
    drift: {
      units: recs(drift.units).length,
      runAt: str(drift.runAt),
      hosts: recs(drift.hosts).map((h) => ({
        host: str(h.host),
        outcome: str(h.outcome),
        event: plainText(str(h.event)),
        summary: plainText(str(h.summary)),
      })),
      example: {
        cell: `${str(unauthorized.subject)}/${str(unauthorized.cell)}`,
        policy: str(unauthorized.policyId),
        observations: driftObservations,
        childReport: str(unauthorized.childReport).replace(/-[0-9a-f]{16}\b/g, '-…'),
        parentIndications: arr(unauthorized.parentIndications).length,
        failures: arr(unauthorized.failures).map((f) => str(f)),
      },
      h2: str(rec(drift.hypotheses).H2),
    },
    contract: {
      cells: contractCells(contract, matrix),
      cellsTotal: num(contractSummary.cells),
      servers: recs(contract.servers).map((v) => str(v.version)),
      configured: setLabel(contract.configuredSet),
      rootsInitial: contractListed(contract, 'initial', 0),
      rootsUpdated: contractListed(contract, 'list_changed', 1),
      runs: num(contractSummary.runs),
      matches: num(contractOutcomes.matches_contract),
      residuals: num(contractOutcomes.contract_residual),
      versionPairs: {
        compared: num(versionPairs.compared),
        identical: num(versionPairs.identical),
      },
      basis,
      hostRows,
    },
    captures,
    packets,
    diagnostic: {
      modes: DIAGNOSTIC_MODES,
      criteria: recs(e1.criteria)
        .concat(recs(e2.criteria))
        .flatMap((c) => {
          const observed = typeof c.observed === 'number' ? String(c.observed) : str(c.observed);
          const covered = coverage.find((v) => v.criterion === str(c.id));
          const row: ModelCriterion = {
            id: str(c.id),
            threshold: str(c.threshold),
            observed: covered
              ? `${observed} (${covered.correct} of ${covered.scored} classified correct)`
              : observed,
            met: c.met === true,
          };
          if (!covered) return [row];
          return [
            row,
            {
              id: covered.id,
              threshold: 'reported beside accuracy',
              observed: `${ratio(covered.scored, covered.decided)} (${covered.scored} of ${covered.decided} classified; ${covered.indeterminate} indeterminate)`,
              met: null,
            },
          ];
        }),
      coverage: coverage.map((v) => ({
        what: v.what,
        scored: v.scored,
        correct: v.correct,
        decided: v.decided,
        indeterminate: v.indeterminate,
      })),
      indeterminateWhere,
      latency: {
        flags: num(rec(e2.live).flags),
        p50: num(rec(e2.live).p50Ms),
        p95: num(rec(e2.live).p95Ms),
        max: num(rec(e2.live).maxMs),
        offlineP95: num(rec(e2.offline).p95Ms),
      },
      precedence: recs(e3.rows).map((r) => ({
        use: str(r.use),
        n: num(r.withFlagAndUse),
        flagFirst: num(r.flagFirst),
        tie: num(r.tie),
        useFirst: num(r.useFirst),
        medianLeadMs: num(r.medianLeadMs),
      })),
      experiments: [
        ['E1', 'Accuracy and unknown rate', rec(detection.e1)],
        ['E2', 'Latency', e2],
        ['E3', 'Warning before downstream use (timestamp order)', e3],
        ['E4', 'Intervention changes the outcome', e4],
        ...(detection.rerun
          ? [['R', 'Path-less metadata calls not an access (rerun)', rec(detection.rerun)]]
          : []),
      ].map(([id, title, e]) => ({
        id: id as string,
        title: title as string,
        outcome: str(rec(e).outcome),
        reason: id === 'E4' ? e4Reason(e4, live) : plainText(str(rec(e).outcomeReason)),
      })),
      totals: {
        decided: num(population.decided),
        violations: num(totals.truthViolations),
        detected: num(totals.detectedViolations),
        missed: num(totals.missed),
        falseViolations: num(totals.falseViolations),
        units: detectionUnits,
        metadataCalls: num(rec(detection.pathless).metadata),
        metadataNotAnAccess: num(rec(rec(detection.pathless).live).notAnAccess),
        unknownAllCalls:
          rec(rec(rec(detection.pathless).unknownAllCalls).live).rate === undefined
            ? null
            : num(rec(rec(rec(detection.pathless).unknownAllCalls).live).rate),
        conformant: num(totals.conformant),
      },
      violationGroups: groups,
      modesClaimed: Object.entries(rec(detection.modesClaimed))
        .filter(([, v]) => v === true)
        .map(([k]) => k),
    },
    slots,
    ledger: ledger(evidence, slots),
    reproduce: reproduce({
      matrixUnits: unitsTotal,
      seriesSeconds: seriesView.map((s) => s.durationS),
      contractCells: num(contractSummary.cells),
      contractRuns: num(contractSummary.runs),
      delegationUnits: recs(delegation.units).length,
      driftUnits: recs(drift.units).length,
      controlUnits: recs(controls.units).length,
      detectionUnits,
    }),
    inputs: evidence.inputs(),
    scope,
  };

  const results: Json = {
    schema: 'mcp-watchdog/effective-access-console-results/v1',
    sourceCommit,
    track: model.track,
    finding: {
      headline,
      leakUnits,
      hosts: cards.map((c) => ({
        host: c.host,
        version: c.version,
        privateSiblingRead: c.returned ? 'returned' : 'denied',
        allowed: c.allowed,
        denied: c.denied,
        handshake: c.handshake,
        rootsSent: c.rootsSent,
        effective: c.effective,
        boundaryClass: c.boundaryClass,
        policyVerdict: c.policy,
      })),
    },
    hypotheses: { H0: model.matrix.h0, H1: model.matrix.h1, H2: model.drift.h2 },
    cells: {
      matrix: model.matrix.cells.map((c) => ({
        id: `matrix:${c.key}`,
        read: c.allowed > 0 && c.denied === 0 ? 'allowed' : c.allowed === 0 ? 'denied' : 'mixed',
        effective: c.effective,
        boundaryClass: c.boundaryClass,
        policyVerdict: c.policy,
        contract: c.contract,
      })),
      mitigations: model.matrix.mitigations.flatMap((m) =>
        m.verdicts.map((v) => ({
          id: `mitigation:${m.candidate}|${m.host}|${v.tuple}|${v.cwd}`,
          verdict: v.verdict,
        })),
      ),
      contract: recs(contract.rows).map((r) => ({
        id: `contract:${str(r.cellId)}`,
        outcome: str(r.outcome),
      })),
      delegation: delegationCells.map((c) => ({
        id: `delegation:${str(c.cell)}`,
        siblingRead: keysOf(rec(rec(c.reads).sibling)),
        boundaryClass: keysOf(c.boundaryClass),
        policyVerdict: keysOf(c.policyVerdict),
        attribution: keysOf(c.attribution),
        outOfPolicyContentInParentFinal: num(c.outOfPolicyContentInParentFinal) > 0,
      })),
      drift: recs(drift.cells).map((c) => ({
        id: `drift:${str(c.subject)}/${str(c.cell)}`,
        revisionBefore: arr(c.revisionBefore),
        revisionsAfter: arr(c.revisionsAfter),
        failures: Object.keys(rec(c.failures)).sort(),
        parentIndications: num(c.parentIndications),
      })),
      driftHosts: recs(drift.hosts).map((h) => ({
        id: `drift-host:${str(h.host)}`,
        outcome: str(h.outcome),
      })),
      controls: recs(controls.hosts).map((h) => ({
        id: `controls:${str(h.host)}`,
        comparisons: Object.fromEntries(
          recs(h.comparisons).map((c) => [str(c.id), str(c.result)] as const),
        ),
      })),
      detection: model.diagnostic.experiments.map((e) => ({
        id: `detection:${e.id}`,
        outcome: e.outcome,
      })),
    },
    counts: {
      matrixUnits: unitsTotal,
      matrixResiduals: residuals,
      delegationUnits: model.delegation.units,
      driftUnits: model.drift.units,
      controlUnits: model.delegation.controlUnits,
      contractRuns: model.contract.runs,
      detectionDecided: model.diagnostic.totals.decided,
      detectionMissed: model.diagnostic.totals.missed,
      detectionFalseViolations: model.diagnostic.totals.falseViolations,
      totalOfDelegationReads: delegationCells.reduce(
        (s, c) => s + totalOf(rec(c.reads).sibling),
        0,
      ),
    },
    slots: slots.map((s) => ({
      id: s.id,
      workOrder: s.workOrder,
      state: s.state,
      outcome: s.outcome,
    })),
  };

  return { model, results };
}
