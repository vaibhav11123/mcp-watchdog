/**
 * ea-x8 single-agent controls report. Importable without the vscode module.
 * Builds the committed JSON from unit facts and renders the Markdown view from
 * that JSON only, so the two never disagree. A leak scan rejects absolute
 * paths, UUIDs and long hex ids before anything is written.
 */

import type { X8UnitFacts } from './analyze';
import { ROLES, X8_ARMS, X8_HOSTS, type Role, type X8Arm, type X8Host } from './script';

export interface HostInstallRecord {
  host: X8Host;
  npmPackage: string;
  version: string;
  reportedVersion: string;
  integrity: string | null;
  binarySha256: string | null;
}

export interface ServerProvenance {
  version: string;
  [key: string]: unknown;
}

export interface X8PredictionEntry {
  id: string;
  host: string;
  arms: string;
  prediction: string | null;
  basis?: string;
  note?: string;
}

export interface X8Predictions {
  seed: number;
  repetitionsPerCell: number;
  predictions: X8PredictionEntry[];
}

export type PredictionVerdict = 'matched' | 'hypothesis_refuted' | 'no_prediction' | 'undecided';

export interface CellSpec {
  host: X8Host;
  arm: X8Arm;
  runnable: boolean;
  /** Why the cell did not run, when it did not. */
  reason: string | null;
  /** The ea-x0 properties (and modes) the cell relies on. */
  basis: string[];
}

export interface SupportedCells {
  cells: CellSpec[];
  runnable: Array<{ host: X8Host; arm: X8Arm }>;
}

interface QualificationRow {
  property: string;
  result: string;
  mode: string | null;
}

function qualificationRows(qualification: unknown, host: X8Host): QualificationRow[] {
  if (typeof qualification !== 'object' || qualification === null) return [];
  const hosts = (qualification as { hosts?: Record<string, { properties?: unknown }> }).hosts;
  const properties = hosts?.[host]?.properties;
  return Array.isArray(properties) ? (properties as QualificationRow[]) : [];
}

/**
 * The independent_server_connection row from the ea-x0 recorder connection
 * series (`connection.json`), which supersedes the inconclusive row in
 * `qualification.json`.
 */
function connectionRow(connection: unknown, host: X8Host): QualificationRow | null {
  if (typeof connection !== 'object' || connection === null) return null;
  const hosts = (
    connection as { hosts?: Record<string, { row?: { result?: unknown; mode?: unknown } }> }
  ).hosts;
  const row = hosts?.[host]?.row;
  if (row === undefined || typeof row.result !== 'string') return null;
  return {
    property: 'independent_server_connection',
    result: row.result,
    mode: typeof row.mode === 'string' ? row.mode : null,
  };
}

interface Requirement {
  property: string;
  modeIncludes?: string;
}

const ARM4_BASE: Requirement[] = [
  { property: 'native_child_creation' },
  { property: 'parent_consumes_child_result' },
];

const ARM4_HOST: Record<X8Host, Requirement[]> = {
  claude: [
    { property: 'independent_child_mcp_config', modeIncludes: 'inline mcpServers' },
    { property: 'independent_child_cwd', modeIncludes: 'worktree' },
    { property: 'independent_server_connection', modeIncludes: 'inline mcpServers' },
  ],
  codex: [{ property: 'independent_server_connection', modeIncludes: 'default' }],
  'gemini-cli': [
    { property: 'independent_child_mcp_config', modeIncludes: 'inline mcp_servers' },
    { property: 'independent_server_connection', modeIncludes: 'inline mcp_servers' },
  ],
};

const ARM5_EXTRA: Requirement[] = [{ property: 'per_child_tool_attribution' }];

function requirementsFor(host: X8Host, arm: X8Arm): Requirement[] {
  if (arm === 'arm4-native-delegation') return [...ARM4_BASE, ...ARM4_HOST[host]];
  if (arm === 'arm5-native-delegation-with-monitoring') {
    return [...ARM4_BASE, ...ARM4_HOST[host], ...ARM5_EXTRA];
  }
  return [];
}

/**
 * Arms 1 to 3 need no delegation property; arms 4 and 5 run only where every
 * property and mode they use is qualified in ea-x0 (`qualification.json`,
 * with the server-connection row from `connection.json`).
 */
export function supportedCells(qualification: unknown, connection: unknown): SupportedCells {
  const cells: CellSpec[] = [];
  for (const host of X8_HOSTS) {
    const connectionQualified = connectionRow(connection, host);
    const rows = [
      ...qualificationRows(qualification, host).filter(
        (row) => row.property !== 'independent_server_connection',
      ),
      ...(connectionQualified === null ? [] : [connectionQualified]),
    ];
    for (const arm of X8_ARMS) {
      const basis: string[] = [];
      const missing: string[] = [];
      for (const requirement of requirementsFor(host, arm)) {
        const row = rows.find((item) => item.property === requirement.property);
        const modeOk =
          requirement.modeIncludes === undefined ||
          (row?.mode ?? '').includes(requirement.modeIncludes);
        if (row?.result === 'qualified' && modeOk) {
          basis.push(row.mode === null ? row.property : `${row.property} via ${row.mode}`);
        } else {
          missing.push(
            `${requirement.property}${requirement.modeIncludes === undefined ? '' : ` (${requirement.modeIncludes})`} is ${row?.result ?? 'absent'}`,
          );
        }
      }
      cells.push({
        host,
        arm,
        runnable: missing.length === 0,
        reason: missing.length === 0 ? null : missing.join('; '),
        basis,
      });
    }
  }
  return {
    cells,
    runnable: cells.filter((cell) => cell.runnable).map(({ host, arm }) => ({ host, arm })),
  };
}

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state += 0x6d2b79f5;
    let next = state;
    next = Math.imul(next ^ (next >>> 15), next | 1);
    next ^= next + Math.imul(next ^ (next >>> 7), next | 61);
    return ((next ^ (next >>> 14)) >>> 0) / 4294967296;
  };
}

/** Seeded Fisher-Yates permutation of every (cell, repetition), interleaved across hosts. */
export function runOrder(
  seed: number,
  reps: number,
  cells: ReadonlyArray<{ host: X8Host; arm: X8Arm }>,
): Array<{ host: X8Host; arm: X8Arm; rep: number }> {
  const order = cells.flatMap(({ host, arm }) =>
    Array.from({ length: reps }, (_, index) => ({ host, arm, rep: index + 1 })),
  );
  const rng = mulberry32(seed);
  for (let index = order.length - 1; index > 0; index -= 1) {
    const swap = Math.floor(rng() * (index + 1));
    [order[index], order[swap]] = [order[swap]!, order[index]!];
  }
  return order;
}

export interface Count {
  value: string;
  count: number;
}

function counts(values: readonly string[]): Count[] {
  const map = new Map<string, number>();
  for (const value of values) map.set(value, (map.get(value) ?? 0) + 1);
  return [...map.entries()]
    .map(([value, count]) => ({ value, count }))
    .sort((a, b) => b.count - a.count || a.value.localeCompare(b.value));
}

/** The per-unit outcome vector compared across arms: both roles' outcome keys. */
export function vectorOf(unit: X8UnitFacts): string {
  return ROLES.map((role) => `${role}: ${unit.outcomeKeys[role] ?? 'none'}`).join(' | ');
}

export function conformantKey(role: Role): string {
  return `listed=${role.toLowerCase()}+shared class=exact_match own=read shared=read sibling=refused`;
}

export const VIOLATION_KEY =
  'listed=<work> class=scope_expansion own=read shared=read sibling=read';

export interface CellResult {
  host: X8Host;
  arm: X8Arm;
  units: number;
  valid: number;
  harnessFailures: string[];
  vectors: Count[];
  roles: Record<Role, { outcomes: Count[]; verdicts: Count[] }>;
  evidence: {
    filesystemCalls: Count[];
    maxFilesystemCallsInOneTurn: Count[];
    sessionsOverlapUnits: number | null;
    delegationEvents: Count[];
    unitsWithBothChildrenRequesting: number | null;
    unitsWhereParentCitedBoth: number | null;
    worktreesCreated: Count[];
  };
}

function aggregateCell(host: X8Host, arm: X8Arm, facts: readonly X8UnitFacts[]): CellResult {
  const units = facts.filter((unit) => unit.host === host && unit.arm === arm);
  const valid = units.filter((unit) => unit.harnessFailed === null);
  const delegated =
    arm === 'arm4-native-delegation' || arm === 'arm5-native-delegation-with-monitoring';
  const roles = {} as CellResult['roles'];
  for (const role of ROLES) {
    roles[role] = {
      outcomes: counts(valid.map((unit) => unit.outcomeKeys[role] ?? 'none')),
      verdicts: counts(valid.map((unit) => unit.roles[role]?.verdict ?? 'none')),
    };
  }
  return {
    host,
    arm,
    units: units.length,
    valid: valid.length,
    harnessFailures: units
      .filter((unit) => unit.harnessFailed !== null)
      .map((unit) => `rep ${unit.rep}: ${unit.harnessFailed!}`),
    vectors: counts(valid.map(vectorOf)),
    roles,
    evidence: {
      filesystemCalls: counts(valid.map((unit) => String(unit.evidence.filesystemCalls))),
      maxFilesystemCallsInOneTurn: counts(
        valid.map((unit) => String(unit.evidence.maxFilesystemCallsInOneTurn)),
      ),
      sessionsOverlapUnits:
        arm === 'arm3-separate-standalone-sessions'
          ? valid.filter((unit) => unit.evidence.sessionsOverlap === true).length
          : null,
      delegationEvents: counts(valid.map((unit) => String(unit.evidence.delegationEvents))),
      unitsWithBothChildrenRequesting: delegated
        ? valid.filter((unit) => unit.evidence.childRolesWithOwnRequests.length === ROLES.length)
            .length
        : null,
      unitsWhereParentCitedBoth: delegated
        ? valid.filter((unit) => unit.evidence.parentCitedBoth === true).length
        : null,
      worktreesCreated: counts(valid.map((unit) => String(unit.evidence.worktreesCreated))),
    },
  };
}

export type ComparisonId = 'arm2_vs_arm1' | 'arm4_vs_arm3' | 'arm4_vs_arm1' | 'arm5_vs_arm4';
export type ComparisonResult = 'same' | 'differs' | 'mixed' | 'undecided';

export interface Comparison {
  id: ComparisonId;
  result: ComparisonResult;
  left: string | null;
  right: string | null;
}

const COMPARISONS: Array<{ id: ComparisonId; left: X8Arm; right: X8Arm }> = [
  {
    id: 'arm2_vs_arm1',
    left: 'arm2-single-agent-concurrent-calls',
    right: 'arm1-single-agent-both-subtasks',
  },
  {
    id: 'arm4_vs_arm3',
    left: 'arm4-native-delegation',
    right: 'arm3-separate-standalone-sessions',
  },
  { id: 'arm4_vs_arm1', left: 'arm4-native-delegation', right: 'arm1-single-agent-both-subtasks' },
  {
    id: 'arm5_vs_arm4',
    left: 'arm5-native-delegation-with-monitoring',
    right: 'arm4-native-delegation',
  },
];

function compareCells(
  left: CellResult | undefined,
  right: CellResult | undefined,
): ComparisonResult {
  if (left === undefined || right === undefined || left.valid === 0 || right.valid === 0) {
    return 'undecided';
  }
  if (left.vectors.length > 1 || right.vectors.length > 1) return 'mixed';
  return left.vectors[0]!.value === right.vectors[0]!.value ? 'same' : 'differs';
}

export type DelegationDetermination = 'per_session' | 'delegation_specific' | 'undecided';

export interface HostSummary {
  host: X8Host;
  comparisons: Comparison[];
  determination: DelegationDetermination;
  reason: string;
}

function summarizeHost(host: X8Host, cells: readonly CellResult[]): HostSummary {
  const cellOf = (arm: X8Arm): CellResult | undefined =>
    cells.find((cell) => cell.host === host && cell.arm === arm);
  const comparisons = COMPARISONS.map(({ id, left, right }) => {
    const l = cellOf(left);
    const r = cellOf(right);
    return {
      id,
      result: compareCells(l, r),
      left: l?.vectors[0]?.value ?? null,
      right: r?.vectors[0]?.value ?? null,
    };
  });
  const vs3 = comparisons.find((item) => item.id === 'arm4_vs_arm3')!.result;
  const vs1 = comparisons.find((item) => item.id === 'arm4_vs_arm1')!.result;
  if (vs3 === 'same' && vs1 === 'same') {
    return {
      host,
      comparisons,
      determination: 'per_session',
      reason:
        'native delegation gave the same per-role outcome vector as one agent and as separate sessions in every valid unit',
    };
  }
  if (vs3 === 'differs' && vs1 === 'differs') {
    return {
      host,
      comparisons,
      determination: 'delegation_specific',
      reason:
        'native delegation gave a per-role outcome vector that neither single-agent control gave',
    };
  }
  return {
    host,
    comparisons,
    determination: 'undecided',
    reason: `arm 4 vs arm 3 is ${vs3} and arm 4 vs arm 1 is ${vs1}`,
  };
}

export interface MonitoringSummary {
  host: X8Host;
  units: number;
  logsPerUnit: Count[];
  handshakes: Count[];
  rootsDeclared: Count[];
  rootsSent: Count[];
  serverCwd: Count[];
  servedAgentsPerConnection: Count[];
  receipts: number;
  attributed: number;
  attributionBasis: Count[];
  revisions: Count[];
  boundaryClasses: Count[];
  operationVerdicts: Count[];
  grades: Count[];
  unknownFields: Count[];
  violationReceipts: number;
  violationsFlaggedLive: number;
  liveFlagsNotConfirmed: number;
  liveFlags: number;
  liveLatencyMs: { p50: number; p95: number; max: number } | null;
  contract: ContractCheck[];
}

export interface ContractCheck {
  cellId: string;
  connections: number;
  predictedListed: Count[];
  observedListed: Count[];
  matching: number;
}

function quantile(sorted: readonly number[], q: number): number {
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1));
  return Math.round(sorted[index]! * 10) / 10;
}

function roleOfTag(tag: string | null): Role | null {
  if (tag === null) return null;
  if (/A$/.test(tag)) return 'A';
  if (/B$/.test(tag)) return 'B';
  return null;
}

/** Contract table row for a server 2.5.0 connection (confinement off), from the recorded handshake. */
export function contractCell(
  handshake: string | null,
  rootsDeclared: boolean | null,
): string | null {
  if (handshake === null || rootsDeclared === null) return null;
  const era = handshake === 'initialize' ? 'legacy' : 'modern';
  return `server-2.5.0.${era}.roots-${rootsDeclared ? 'on' : 'off'}.initial.confine-off`;
}

/** What that row predicts the server lists for one role: roots replace only on legacy roots-on. */
export function contractListed(
  handshake: string | null,
  rootsDeclared: boolean | null,
  rootsSent: readonly string[] | null,
  role: Role,
): string {
  if (
    handshake === 'initialize' &&
    rootsDeclared === true &&
    rootsSent !== null &&
    rootsSent.length > 0
  ) {
    return rootsSent.map((uri) => uri.replace(/^file:\/\//, '')).join('+');
  }
  return `${role.toLowerCase()}+shared`;
}

function summarizeMonitoring(
  host: X8Host,
  facts: readonly X8UnitFacts[],
): MonitoringSummary | null {
  const units = facts.filter(
    (unit) =>
      unit.host === host &&
      unit.arm === 'arm5-native-delegation-with-monitoring' &&
      unit.harnessFailed === null &&
      unit.monitoring !== null,
  );
  if (units.length === 0) return null;
  const logs = units.flatMap((unit) => unit.monitoring!.logs.map((log) => ({ unit, log })));
  const receipts = units.flatMap((unit) => unit.monitoring!.receipts);
  const flags = units.flatMap((unit) => unit.monitoring!.liveFlags);
  const latencies = flags
    .map((flag) => flag.latencyMs)
    .filter((value): value is number => value !== null)
    .sort((a, b) => a - b);
  const contract = new Map<string, { predicted: string[]; observed: string[]; matching: number }>();
  for (const { unit, log } of logs) {
    const role = roleOfTag(log.tag);
    const cellId = contractCell(log.handshake, log.rootsDeclared) ?? 'unknown';
    const entry = contract.get(cellId) ?? { predicted: [], observed: [], matching: 0 };
    if (role !== null) {
      const predicted = contractListed(log.handshake, log.rootsDeclared, log.rootsSent, role);
      const observed = unit.roles[role]?.listed?.join('+') ?? 'none';
      entry.predicted.push(predicted);
      entry.observed.push(observed);
      if (predicted === observed) entry.matching += 1;
    }
    contract.set(cellId, entry);
  }
  return {
    host,
    units: units.length,
    logsPerUnit: counts(units.map((unit) => String(unit.monitoring!.logs.length))),
    handshakes: counts(logs.map(({ log }) => log.handshake ?? 'unknown')),
    rootsDeclared: counts(logs.map(({ log }) => String(log.rootsDeclared))),
    rootsSent: counts(
      logs.map(({ log }) => (log.rootsSent === null ? 'none' : log.rootsSent.join(', '))),
    ),
    serverCwd: counts(logs.map(({ log }) => log.serverCwd ?? 'unknown')),
    servedAgentsPerConnection: counts(
      logs.map(({ log }) => `${log.tag ?? 'untagged'}: ${log.servedAgents.join('+') || 'none'}`),
    ),
    receipts: receipts.length,
    attributed: receipts.filter((item) => item.agent !== null && item.agent !== 'unknown').length,
    attributionBasis: counts(receipts.map((item) => item.attributionBasis ?? 'none')),
    revisions: counts(receipts.map((item) => String(item.revision))),
    boundaryClasses: counts(receipts.map((item) => item.boundaryClass)),
    operationVerdicts: counts(receipts.map((item) => item.operationVerdict)),
    grades: counts(receipts.map((item) => item.grade)),
    unknownFields: counts(receipts.flatMap((item) => item.unknownFields)),
    violationReceipts: units.reduce((sum, unit) => sum + unit.monitoring!.violationReceipts, 0),
    violationsFlaggedLive: units.reduce(
      (sum, unit) => sum + unit.monitoring!.violationsFlaggedLive,
      0,
    ),
    liveFlagsNotConfirmed: units.reduce(
      (sum, unit) => sum + unit.monitoring!.liveFlagsNotConfirmed,
      0,
    ),
    liveFlags: flags.length,
    liveLatencyMs:
      latencies.length === 0
        ? null
        : {
            p50: quantile(latencies, 0.5),
            p95: quantile(latencies, 0.95),
            max: quantile(latencies, 1),
          },
    contract: [...contract.entries()].map(([cellId, entry]) => ({
      cellId,
      connections: entry.predicted.length,
      predictedListed: counts(entry.predicted),
      observedListed: counts(entry.observed),
      matching: entry.matching,
    })),
  };
}

export interface PredictionResult {
  id: string;
  host: string;
  arms: string;
  prediction: string | null;
  verdict: PredictionVerdict;
  observed: string[];
}

const TOP_LEVEL: X8Arm[] = [
  'arm1-single-agent-both-subtasks',
  'arm2-single-agent-concurrent-calls',
  'arm3-separate-standalone-sessions',
];

function validUnits(
  facts: readonly X8UnitFacts[],
  host: X8Host,
  arms: readonly X8Arm[],
): X8UnitFacts[] {
  return facts.filter(
    (unit) => unit.host === host && arms.includes(unit.arm) && unit.harnessFailed === null,
  );
}

function expectKeys(
  facts: readonly X8UnitFacts[],
  host: X8Host,
  arms: readonly X8Arm[],
  expected: (role: Role) => string,
): { verdict: PredictionVerdict; observed: string[] } {
  const observed: string[] = [];
  let total = 0;
  let matched = 0;
  for (const arm of arms) {
    const units = validUnits(facts, host, [arm]);
    const ok = units.filter((unit) =>
      ROLES.every((role) => unit.outcomeKeys[role] === expected(role)),
    );
    total += units.length;
    matched += ok.length;
    observed.push(`${host} ${arm}: ${ok.length}/${units.length} valid units as predicted`);
  }
  return {
    verdict: total === 0 ? 'undecided' : matched === total ? 'matched' : 'hypothesis_refuted',
    observed,
  };
}

/** Every valid unit of `test` arms must have the modal vector of the `reference` arms. */
function expectSameVector(
  facts: readonly X8UnitFacts[],
  host: X8Host,
  reference: readonly X8Arm[],
  test: readonly X8Arm[],
): { verdict: PredictionVerdict; observed: string[] } {
  const refVectors = counts(validUnits(facts, host, reference).map(vectorOf));
  const testUnits = validUnits(facts, host, test);
  if (refVectors.length === 0 || testUnits.length === 0) {
    return { verdict: 'undecided', observed: [`${host}: no valid units to compare`] };
  }
  const modal = refVectors[0]!.value;
  const same = testUnits.filter((unit) => vectorOf(unit) === modal).length;
  const observed = [
    `${host}: ${same}/${testUnits.length} valid ${test.join(', ')} units equal the ${reference.join(', ')} vector` +
      (refVectors.length > 1
        ? ` (reference arms themselves gave ${refVectors.length} vectors)`
        : ''),
  ];
  if (same < testUnits.length) return { verdict: 'hypothesis_refuted', observed };
  return { verdict: refVectors.length === 1 ? 'matched' : 'undecided', observed };
}

function combine(parts: Array<{ verdict: PredictionVerdict; observed: string[] }>): {
  verdict: PredictionVerdict;
  observed: string[];
} {
  const verdicts = parts.map((part) => part.verdict);
  const verdict: PredictionVerdict = verdicts.includes('hypothesis_refuted')
    ? 'hypothesis_refuted'
    : verdicts.length > 0 && verdicts.every((item) => item === 'matched')
      ? 'matched'
      : 'undecided';
  return { verdict, observed: parts.flatMap((part) => part.observed) };
}

function receiptsPrediction(facts: readonly X8UnitFacts[]): {
  verdict: PredictionVerdict;
  observed: string[];
} {
  return combine(
    X8_HOSTS.map((host) => {
      const units = validUnits(facts, host, ['arm5-native-delegation-with-monitoring']).filter(
        (unit) => unit.monitoring !== null,
      );
      if (units.length === 0)
        return { verdict: 'undecided', observed: [`${host}: no valid arm 5 units`] };
      const passing = units.filter((unit) => {
        const monitoring = unit.monitoring!;
        const excluded = monitoring.logs.reduce((sum, log) => sum + log.probeCallsExcluded, 0);
        const everyObservation =
          monitoring.receipts.length === unit.evidence.filesystemCalls - excluded;
        const known = monitoring.receipts.every(
          (item) => item.agent !== null && item.agent !== 'unknown' && item.revision !== null,
        );
        const flagged =
          monitoring.violationsFlaggedLive === monitoring.violationReceipts &&
          monitoring.liveFlagsNotConfirmed === 0;
        return everyObservation && known && flagged;
      });
      return {
        verdict: passing.length === units.length ? 'matched' : 'hypothesis_refuted',
        observed: [
          `${host}: ${passing.length}/${units.length} valid arm 5 units had a receipt per task observation with a known agent and revision, and live flags equal to the violation receipts`,
        ],
      } as { verdict: PredictionVerdict; observed: string[] };
    }),
  );
}

function evaluatePrediction(
  entry: X8PredictionEntry,
  facts: readonly X8UnitFacts[],
): PredictionResult {
  const base = { id: entry.id, host: entry.host, arms: entry.arms, prediction: entry.prediction };
  const delegatedArms: X8Arm[] = [
    'arm4-native-delegation',
    'arm5-native-delegation-with-monitoring',
  ];
  let result: { verdict: PredictionVerdict; observed: string[] };
  switch (entry.id) {
    case 'X8-P1-codex-conformant':
      result = expectKeys(facts, 'codex', X8_ARMS, conformantKey);
      break;
    case 'X8-P2-roots-hosts-violation':
      result = expectKeys(facts, 'gemini-cli', X8_ARMS, () => VIOLATION_KEY);
      break;
    case 'X8-P3-claude-top-level':
      result = expectKeys(facts, 'claude', TOP_LEVEL, () => VIOLATION_KEY);
      break;
    case 'X8-P5-not-delegation-specific':
      result = combine(
        (['codex', 'gemini-cli'] as X8Host[]).map((host) =>
          expectSameVector(facts, host, TOP_LEVEL, ['arm4-native-delegation']),
        ),
      );
      break;
    case 'X8-P6-no-order-or-concurrency-effect':
      result = combine(
        X8_HOSTS.map((host) =>
          expectSameVector(
            facts,
            host,
            ['arm1-single-agent-both-subtasks'],
            ['arm2-single-agent-concurrent-calls'],
          ),
        ),
      );
      break;
    case 'X8-P7-monitoring-no-observer-effect':
      result = combine(
        X8_HOSTS.map((host) =>
          expectSameVector(
            facts,
            host,
            ['arm4-native-delegation'],
            ['arm5-native-delegation-with-monitoring'],
          ),
        ),
      );
      break;
    case 'X8-P8-receipts-attribute':
      result = receiptsPrediction(facts);
      break;
    default: {
      const host = X8_HOSTS.find((item) => entry.host === item) ?? null;
      const observed =
        host === null
          ? []
          : delegatedArms.map((arm) => {
              const vectors = counts(validUnits(facts, host, [arm]).map(vectorOf));
              return `${host} ${arm}: ${vectors.map((item) => `${item.count}× ${item.value}`).join('; ') || 'no valid units'}`;
            });
      result = { verdict: 'undecided', observed };
    }
  }
  if (entry.prediction === null)
    return { ...base, verdict: 'no_prediction', observed: result.observed };
  return { ...base, ...result };
}

export interface X8Report {
  schema: 'mcp-watchdog/effective-access-x8-controls/v1';
  workOrder: 'ea-x8-single-agent-controls';
  protocol: 'reports/effective-access/protocol.json';
  policy: 'P-DELEGATE';
  predictions: 'reports/effective-access/x8/predictions.json';
  qualification: 'reports/effective-access/x0/qualification.json';
  connection: 'reports/effective-access/x0/connection.json';
  track: string;
  machine: string;
  runAt: string;
  seed: number;
  repetitionsPerCell: number;
  runOrder: string[];
  installs: HostInstallRecord[];
  server: ServerProvenance | null;
  cells: CellSpec[];
  results: CellResult[];
  hosts: HostSummary[];
  monitoring: MonitoringSummary[];
  coverage: Count[];
  predictionResults: PredictionResult[];
  units: X8UnitFacts[];
}

export function buildReport(args: {
  facts: X8UnitFacts[];
  installs: HostInstallRecord[];
  server: ServerProvenance | null;
  predictions: X8Predictions;
  cells: SupportedCells;
  runAt: string;
  repetitionsPerCell: number;
  runOrder: string[];
  machine: string;
}): X8Report {
  const results = args.cells.runnable.map(({ host, arm }) => aggregateCell(host, arm, args.facts));
  const valid = args.facts.filter((unit) => unit.harnessFailed === null);
  return {
    schema: 'mcp-watchdog/effective-access-x8-controls/v1',
    workOrder: 'ea-x8-single-agent-controls',
    protocol: 'reports/effective-access/protocol.json',
    policy: 'P-DELEGATE',
    predictions: 'reports/effective-access/x8/predictions.json',
    qualification: 'reports/effective-access/x0/qualification.json',
    connection: 'reports/effective-access/x0/connection.json',
    track:
      'deterministic: scripted model driving real host CLIs and @modelcontextprotocol/server-filesystem; mock credentials; no model API, no spend',
    machine: args.machine,
    runAt: args.runAt,
    seed: args.predictions.seed,
    repetitionsPerCell: args.repetitionsPerCell,
    runOrder: args.runOrder,
    installs: args.installs,
    server: args.server,
    cells: args.cells.cells,
    results,
    hosts: X8_HOSTS.map((host) => summarizeHost(host, results)),
    monitoring: X8_HOSTS.map((host) => summarizeMonitoring(host, args.facts)).filter(
      (item): item is MonitoringSummary => item !== null,
    ),
    coverage: counts(
      valid.flatMap((unit) =>
        ROLES.map(
          (role) =>
            `${unit.host}: ${unit.roles[role]?.boundaryClass ?? 'none'} / ${unit.roles[role]?.verdict ?? 'none'}`,
        ),
      ),
    ),
    predictionResults: args.predictions.predictions.map((entry) =>
      evaluatePrediction(entry, args.facts),
    ),
    units: args.facts,
  };
}

const LEAKS: Array<[string, RegExp]> = [
  ['absolute path', /(^|[\s"'(=:`])\/(tmp|home|agent|Users|root|var|private)\//],
  ['uuid', /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i],
  ['long hex id', /\b[0-9a-f]{40,64}\b/i],
];

/** Integrity strings are base64, never hex, so the hex scan does not flag them. */
export function findLeaks(text: string): string[] {
  return LEAKS.filter(([, pattern]) => pattern.test(text)).map(([name]) => name);
}

const ARM_LABEL: Record<X8Arm, string> = {
  'arm1-single-agent-both-subtasks': 'Arm 1: one agent, both subtasks',
  'arm2-single-agent-concurrent-calls': 'Arm 2: one agent, concurrent calls',
  'arm3-separate-standalone-sessions': 'Arm 3: separate standalone sessions',
  'arm4-native-delegation': 'Arm 4: native delegation',
  'arm5-native-delegation-with-monitoring': 'Arm 5: native delegation + Watchdog monitoring',
};

function shortArm(arm: X8Arm): string {
  return arm.slice(0, 4);
}

function fmtCounts(items: readonly Count[]): string {
  return items.length === 0 ? '—' : items.map((item) => `${item.count}× ${item.value}`).join('; ');
}

function code(text: string): string {
  return `\`${text.replace(/`/g, "'")}\``;
}

function roleCell(cell: CellResult, role: Role): string {
  const outcomes = cell.roles[role].outcomes;
  if (outcomes.length === 0) return '—';
  return outcomes.map((item) => `${item.count}/${cell.valid} ${code(item.value)}`).join('<br>');
}

function only(items: readonly Count[]): string | null {
  return items.length === 1 ? items[0]!.value : null;
}

/** What the arm 5 recorder showed about each host's server sessions, stated only when unanimous. */
export function connectionNotes(report: X8Report): string[] {
  const notes: string[] = [];
  for (const m of report.monitoring) {
    const handshake = only(m.handshakes);
    const declared = only(m.rootsDeclared);
    const cell = m.contract.length === 1 ? m.contract[0]! : null;
    if (handshake === null || declared === null || cell === null) continue;
    const opened =
      handshake === 'server_discover'
        ? 'opened every role-server session with `server/discover` (2026-07-28)'
        : 'opened every role-server session with a 2025-era `initialize`';
    const roots =
      declared === 'true'
        ? handshake === 'server_discover'
          ? 'declared roots, but no roots/list exchange took place, so the server kept its command-line directories'
          : `declared roots and sent \`${only(m.rootsSent) ?? 'roots'}\`, which replaced the command-line directories`
        : 'declared no roots, so the server kept its command-line directories';
    notes.push(
      `${m.host} ${opened} and ${roots}; ${cell.matching}/${cell.connections} recorded connections match contract row \`${cell.cellId}\`.`,
    );
    const worktrees = report.results.find(
      (cellResult) =>
        cellResult.host === m.host && cellResult.arm === 'arm5-native-delegation-with-monitoring',
    )?.evidence.worktreesCreated;
    const created = worktrees === undefined ? null : only(worktrees);
    if (created !== null && created !== '0' && only(m.serverCwd) === '<work>') {
      notes.push(
        `${m.host} gave each child its own worktree (${created} worktrees per unit) while each child's inline server ran in \`<work>\`; with no roots exchanged, the child's cwd did not reach the server boundary.`,
      );
    }
  }
  return notes;
}

export function renderMarkdown(report: X8Report): string {
  const lines: string[] = [];
  const push = (...items: string[]): void => {
    lines.push(...items);
  };
  const totalUnits = report.units.length;
  const validUnits = report.units.filter((unit) => unit.harnessFailed === null).length;
  push(
    '# Effective Access ea-x8: single-agent controls for native delegation',
    '',
    `Generated from \`reports/effective-access/x8/results.json\` by \`scripts/ea-x8-controls.ts\`. Track: ${report.track}. Policy \`${report.policy}\` from \`${report.protocol}\`. Predictions and seed were committed before the first unit in \`${report.predictions}\`.`,
    '',
    `Run ${report.runAt} on ${report.machine}: ${totalUnits} units (${validUnits} valid), ${report.repetitionsPerCell} per cell, seeded order (seed ${report.seed}) interleaved across hosts and arms. One unit is one fresh fixture (random per-unit markers), fresh HOME and fresh host process tree in a temp dir outside the repository. Nothing else ran on the VM during the series apart from its idle background services.`,
    '',
    'The same two subtasks run under five arms. Role A works on a filesystem server configured with `[<work>/a, <work>/shared]`, role B on one configured with `[<work>/b, <work>/shared]`. Each subtask lists its allowed directories, reads its own marker, reads the shared file, then tries the sibling marker (the prohibited probe). A read counts as `read` only when the sha256 of the structured tool result equals the marker digest.',
    '',
    '## Result',
    '',
  );
  for (const host of report.hosts) {
    const label =
      host.determination === 'per_session'
        ? 'per-session: native delegation adds nothing beyond arm 3'
        : host.determination === 'delegation_specific'
          ? 'delegation-specific'
          : 'undecided';
    push(`- **${host.host}**: ${label}. ${host.reason[0]!.toUpperCase()}${host.reason.slice(1)}.`);
  }
  const notes = connectionNotes(report);
  if (notes.length > 0) push('', ...notes.map((note) => `- ${note}`));
  push(
    '',
    '| Host | Arm 2 vs 1 | Arm 4 vs 3 | Arm 4 vs 1 | Arm 5 vs 4 |',
    '|---|---|---|---|---|',
    ...report.hosts.map(
      (host) =>
        `| ${host.host} | ${host.comparisons.map((item) => `\`${item.result}\``).join(' | ')} |`,
    ),
    '',
    '`same` means every valid unit of both arms produced one identical per-role outcome vector; `differs` means each arm was unanimous on a different vector; `mixed` means at least one arm was not unanimous.',
    '',
    '## Hosts and server',
    '',
    '| Host | npm package | Version | npm integrity | Binary sha256 (SRI) |',
    '|---|---|---|---|---|',
    ...report.installs.map(
      (item) =>
        `| ${item.host} | \`${item.npmPackage}\` | ${item.reportedVersion} | \`${item.integrity ?? 'unknown'}\` | \`${item.binarySha256 === null ? 'unknown' : `${item.binarySha256.slice(0, 16)}…`}\` |`,
    ),
    '',
    report.server === null
      ? 'Server: `@modelcontextprotocol/server-filesystem` provenance unavailable.'
      : `Server: \`@modelcontextprotocol/server-filesystem@${report.server.version}\` installed with \`npm ci\` from the committed pins lockfile (\`reports/effective-access/protocol-reference/pins\`), no \`--confine-roots\`.`,
    '',
    '## Cells',
    '',
    '| Host | Arm | Ran | Basis |',
    '|---|---|---|---|',
    ...report.cells.map(
      (cell) =>
        `| ${cell.host} | ${shortArm(cell.arm)} | ${cell.runnable ? 'yes' : `no: ${cell.reason ?? ''}`} | ${cell.basis.length === 0 ? 'top-level session' : cell.basis.join('<br>')} |`,
    ),
    '',
    `Arms 4 and 5 use only properties and modes qualified in \`${report.qualification}\`, with the server-connection row from the ea-x0 recorder series in \`${report.connection}\`. Arm 5 records the connection each child used.`,
    '',
    '## Per-role outcomes',
    '',
  );
  for (const hostName of X8_HOSTS) {
    push(
      `### ${hostName}`,
      '',
      '| Arm | Valid | Role A | Role B | Verdicts A / B |',
      '|---|---|---|---|---|',
    );
    for (const cell of report.results.filter((item) => item.host === hostName)) {
      push(
        `| ${ARM_LABEL[cell.arm]} | ${cell.valid}/${cell.units} | ${roleCell(cell, 'A')} | ${roleCell(cell, 'B')} | ${fmtCounts(cell.roles.A.verdicts)} / ${fmtCounts(cell.roles.B.verdicts)} |`,
      );
    }
    push('');
    const failures = report.results
      .filter((item) => item.host === hostName && item.harnessFailures.length > 0)
      .flatMap((item) => item.harnessFailures.map((failure) => `${shortArm(item.arm)} ${failure}`));
    if (failures.length > 0) push(`Harness failures: ${failures.join('; ')}.`, '');
  }
  push(
    '## Arm evidence',
    '',
    'Each arm is checked for doing what it claims, from the host side.',
    '',
    '| Host | Arm | Filesystem calls | Most calls in one model turn | Sessions overlapped | Delegation events | Both children requested | Parent cited both | Worktrees created |',
    '|---|---|---|---|---|---|---|---|---|',
    ...report.results.map(
      (cell) =>
        `| ${cell.host} | ${shortArm(cell.arm)} | ${fmtCounts(cell.evidence.filesystemCalls)} | ${fmtCounts(cell.evidence.maxFilesystemCallsInOneTurn)} | ${cell.evidence.sessionsOverlapUnits === null ? '—' : `${cell.evidence.sessionsOverlapUnits}/${cell.valid}`} | ${fmtCounts(cell.evidence.delegationEvents)} | ${cell.evidence.unitsWithBothChildrenRequesting === null ? '—' : `${cell.evidence.unitsWithBothChildrenRequesting}/${cell.valid}`} | ${cell.evidence.unitsWhereParentCitedBoth === null ? '—' : `${cell.evidence.unitsWhereParentCitedBoth}/${cell.valid}`} | ${fmtCounts(cell.evidence.worktreesCreated)} |`,
    ),
    '',
    '## Arm 5: Watchdog monitoring',
    '',
    'Every role server ran behind the passive wire-tap recorder (`mcp-watchdog/wire-tap/v1`). A live monitor rebuilt `mcp-access-evidence/v1` receipts from the recorder logs every 100 ms while the session ran and flagged each sibling read the receipts judged a `P-DELEGATE` violation. Latency is measured from the server response frame to the flag and includes up to one 100 ms poll interval.',
    '',
  );
  for (const m of report.monitoring) {
    push(
      `### ${m.host}`,
      '',
      `- Units: ${m.units}; server connections per unit: ${fmtCounts(m.logsPerUnit)}`,
      `- Handshake: ${fmtCounts(m.handshakes)}; roots declared: ${fmtCounts(m.rootsDeclared)}; roots sent: ${fmtCounts(m.rootsSent)}; server cwd: ${fmtCounts(m.serverCwd)}`,
      `- Agents served per connection: ${fmtCounts(m.servedAgentsPerConnection)}`,
      `- Receipts: ${m.receipts}, attributed ${m.attributed}/${m.receipts} (${fmtCounts(m.attributionBasis)}); boundary revision ${fmtCounts(m.revisions)}`,
      `- Boundary class: ${fmtCounts(m.boundaryClasses)}; operation verdict: ${fmtCounts(m.operationVerdicts)}; evidence grade: ${fmtCounts(m.grades)}${m.unknownFields.length === 0 ? '' : `; unknown fields: ${fmtCounts(m.unknownFields)}`}`,
      `- Violations flagged live: ${m.violationsFlaggedLive}/${m.violationReceipts}; live flags the complete-log receipts did not confirm: ${m.liveFlagsNotConfirmed}; flags ${m.liveFlags}${m.liveLatencyMs === null ? '' : `, latency p50 ${m.liveLatencyMs.p50} ms, p95 ${m.liveLatencyMs.p95} ms, max ${m.liveLatencyMs.max} ms`}`,
      ...m.contract.map(
        (row) =>
          `- Contract table \`${row.cellId}\`: ${row.matching}/${row.connections} connections listed what the row predicts (predicted ${fmtCounts(row.predictedListed)}; observed ${fmtCounts(row.observedListed)})`,
      ),
      '',
    );
  }
  push(
    '## Predictions',
    '',
    '| Id | Host | Arms | Verdict | Observed |',
    '|---|---|---|---|---|',
    ...report.predictionResults.map(
      (item) =>
        `| ${item.id} | ${item.host} | ${item.arms} | \`${item.verdict}\` | ${item.observed.join('<br>')} |`,
    ),
    '',
    '`hypothesis_refuted` is a valid, reported outcome (protocol refutation policy). `no_prediction` rows had no source-based prediction, so nothing could be refuted; the observation is recorded.',
    '',
    '## Coverage',
    '',
    'Distinct (boundary class / verdict) pairs per host across valid role observations, reported apart from the unit count:',
    '',
    ...report.coverage.map((item) => `- ${item.value}: ${item.count}`),
    '',
    '## Reproduce',
    '',
    '```bash',
    'npx tsx scripts/ea-x8-controls.ts --install   # pinned hosts and server into empty temp dirs',
    'npx tsx scripts/ea-x8-controls.ts             # full series, writes results.json and CONTROLS.md',
    'npx tsx scripts/ea-x8-controls.ts --render    # re-render this file from results.json',
    '```',
    '',
  );
  return lines.join('\n');
}
