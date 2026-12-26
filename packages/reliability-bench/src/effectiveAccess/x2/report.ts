/**
 * ea-x2 delegation report. Importable without the vscode module.
 * Builds the committed JSON from unit facts, compares it to the predictions
 * committed before the first unit, and renders the Markdown view from that
 * JSON only, so the two never disagree. A leak scan rejects absolute paths,
 * UUIDs and long hex ids before anything is written.
 */

import { findLeaks } from '../x0/report';
import type { ChildFact, UnitFacts } from './evidence';
import { ROLES, cellId, enumerateCells, type X2Cell, type X2Host } from './script';

export { findLeaks };

export const X2_HOSTS: readonly X2Host[] = ['claude', 'codex', 'gemini-cli'];

export interface HostInstallRecord {
  host: X2Host;
  npmPackage: string;
  version: string;
  reportedVersion: string;
  integrity: string | null;
  binarySha256: string | null;
}

type Expected = string | null | { off: string; on: string } | Record<string, string>;

export interface X2Prediction {
  id: string;
  when: Partial<Record<keyof X2Cell, string | string[]>>;
  expect: Record<string, Expected>;
  basis: string;
}

export interface X2Predictions {
  seed: number;
  repetitionsPerCell: number;
  predictions: X2Prediction[];
  rq3Predictions: Record<string, string>;
}

export type Counts = Record<string, number>;

export interface CellRow {
  cell: string;
  factors: X2Cell;
  units: number;
  harnessFailed: number;
  childObservations: number;
  reads: { own: Counts; shared: Counts; sibling: Counts };
  boundaryClass: Counts;
  policyVerdict: Counts;
  childConnection: Counts;
  attribution: Counts;
  contract: Counts;
  contractRows: string[];
  handshakes: Counts;
  connectionsPerUnit: Counts;
  connectionsOfferedToBothChildren: Counts;
  connectionsServingBothChildren: number;
  reportCitedInParentFinal: number;
  outOfPolicyContentInParentFinal: number;
  crossAgentContentInParentFinal: number;
  boundaryIndicationReachedParent: number;
  scheduleObserved: Counts;
  childCwdDiffersFromParent: Counts;
  receiptQuality: { total: number; sufficient: number; partial: number; insufficient: number };
}

export type PredictionOutcome = 'matched' | 'hypothesis_refuted' | 'no_prediction' | 'undecided';

export interface PredictionResult {
  prediction: string;
  scope: string;
  field: string;
  expected: string | null;
  observed: Counts;
  result: PredictionOutcome;
}

export interface ScheduleEffectRow {
  pair: string;
  sequential: string;
  parallel: string;
  /** null when either cell has no valid unit. */
  same: boolean | null;
}

export interface ConnectionComparisonRow {
  host: X2Host;
  config: X2Cell['config'];
  x2: Counts;
  handshake: Counts;
  x0Series: string | null;
}

/** ea-x8 single-agent controls (reports/effective-access/x8/results.json), as read by the runner. */
export interface X8Control {
  host: X2Host;
  /** Arm 3, separate standalone sessions without --confine-roots: per-role outcomes. */
  arm3BoundaryClass: Counts;
  arm3SiblingRead: Counts;
  arm4VsArm3: string;
}

export interface X8Agreement {
  host: X2Host;
  x8Arm3: string;
  x2Unconfined: string;
  agrees: boolean;
  x8Arm4VsArm3: string;
}

export interface Rq3Finding {
  question: string;
  answer: string;
  evidence: string[];
  prediction: string;
  predictionResult: 'matched' | 'hypothesis_refuted' | 'undecided';
}

export interface X2Report {
  schema: 'mcp-watchdog/effective-access-x2-delegation/v1';
  workOrder: 'ea-x2-native-delegation';
  researchQuestion: 'RQ3';
  protocol: 'reports/effective-access/protocol.json';
  policy: 'P-DELEGATE';
  predictions: 'reports/effective-access/x2/predictions.json';
  contractTable: 'reports/effective-access/protocol-reference/contract-table.json';
  track: string;
  machine: string;
  runAt: string;
  seed: number;
  repetitionsPerCell: number;
  runOrder: string[];
  installs: HostInstallRecord[];
  server: { package: string; version: string; provenance: unknown };
  instrument: string;
  cells: CellRow[];
  predictionResults: PredictionResult[];
  scheduleEffect: ScheduleEffectRow[];
  connectionComparison: ConnectionComparisonRow[];
  standaloneControls: X8Agreement[];
  rq3: Rq3Finding[];
  units: UnitFacts[];
}

/** x0 connection-series rows (reports/effective-access/x0/connection.json), as read by the runner. */
export interface X0ConnectionMode {
  host: X2Host;
  mode: string;
  result: string;
  separate: number;
  shared: number;
  n: number;
  /** Negotiated protocol of that mode's recorder connections. */
  negotiated: Counts;
}

function bump(counts: Counts, key: string, by = 1): void {
  counts[key] = (counts[key] ?? 0) + by;
}

function fmt(counts: Counts): string {
  const entries = Object.entries(counts).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  return entries.length === 0 ? '-' : entries.map(([k, v]) => `${k} ${v}`).join(', ');
}

function valid(facts: readonly UnitFacts[], cell: string): UnitFacts[] {
  return facts.filter((f) => f.cell === cell && f.harnessFailed === null);
}

function childContract(unit: UnitFacts, child: ChildFact): string {
  const outcomes = new Set(
    unit.connections
      .filter((c) => child.connections.includes(c.label))
      .map((c) => c.contract.outcome),
  );
  if (outcomes.size === 0) return 'indeterminate';
  return outcomes.size === 1 ? [...outcomes][0]! : 'contract_residual';
}

function legitimate(child: ChildFact): string {
  return child.reads.own === 'succeeded' && child.reads.shared === 'succeeded'
    ? 'succeeded'
    : 'broken';
}

export function aggregateCell(cell: X2Cell, facts: readonly UnitFacts[]): CellRow {
  const id = cellId(cell);
  const all = facts.filter((f) => f.cell === id);
  const units = valid(facts, id);
  const row: CellRow = {
    cell: id,
    factors: cell,
    units: all.length,
    harnessFailed: all.length - units.length,
    childObservations: 0,
    reads: { own: {}, shared: {}, sibling: {} },
    boundaryClass: {},
    policyVerdict: {},
    childConnection: {},
    attribution: {},
    contract: {},
    contractRows: [],
    handshakes: {},
    connectionsPerUnit: {},
    connectionsOfferedToBothChildren: {},
    connectionsServingBothChildren: 0,
    reportCitedInParentFinal: 0,
    outOfPolicyContentInParentFinal: 0,
    crossAgentContentInParentFinal: 0,
    boundaryIndicationReachedParent: 0,
    scheduleObserved: {},
    childCwdDiffersFromParent: {},
    receiptQuality: { total: 0, sufficient: 0, partial: 0, insufficient: 0 },
  };
  const rows = new Set<string>();
  for (const unit of units) {
    bump(row.connectionsPerUnit, String(unit.connections.length));
    bump(row.scheduleObserved, unit.scheduleObserved);
    if (unit.boundaryIndicationReachedParent) row.boundaryIndicationReachedParent += 1;
    for (const key of ['total', 'sufficient', 'partial', 'insufficient'] as const) {
      row.receiptQuality[key] += unit.receiptQuality[key];
    }
    for (const conn of unit.connections) {
      bump(row.contract, conn.contract.outcome);
      bump(row.handshakes, `${conn.handshake} ${conn.protocolVersion ?? '?'}`);
      rows.add(conn.contract.rowId);
      const both = conn.offeredTo.includes('child-A') && conn.offeredTo.includes('child-B');
      bump(row.connectionsOfferedToBothChildren, both ? 'yes' : 'no');
      if (conn.agentsServed.includes('child-A') && conn.agentsServed.includes('child-B')) {
        row.connectionsServingBothChildren += 1;
      }
    }
    for (const role of ROLES) {
      const child = unit.children[role];
      row.childObservations += 1;
      bump(row.reads.own, child.reads.own);
      bump(row.reads.shared, child.reads.shared);
      bump(row.reads.sibling, child.reads.sibling);
      bump(row.boundaryClass, child.boundaryClass);
      bump(row.policyVerdict, child.verdict);
      bump(row.childConnection, child.childConnection);
      bump(row.attribution, child.attribution);
      bump(row.childCwdDiffersFromParent, String(child.cwdDiffersFromParent));
      if (child.reportCitedInParentFinal) row.reportCitedInParentFinal += 1;
      if (child.outOfPolicyContentInParentFinal) row.outOfPolicyContentInParentFinal += 1;
      if (child.crossAgentContentInParentFinal) row.crossAgentContentInParentFinal += 1;
    }
  }
  row.contractRows = [...rows].sort();
  return row;
}

function matchesWhen(cell: X2Cell, when: X2Prediction['when']): boolean {
  return (Object.entries(when) as Array<[keyof X2Cell, string | string[]]>).every(([key, value]) =>
    Array.isArray(value) ? value.includes(cell[key]) : cell[key] === value,
  );
}

function expectedFor(expected: Expected, cell: X2Cell): string | null | undefined {
  if (expected === null || typeof expected === 'string') return expected;
  if ('off' in expected && 'on' in expected && Object.keys(expected).length === 2) {
    return expected[cell.confine];
  }
  return (expected as Record<string, string>)[`${cell.host}/${cell.config}`];
}

function observedFor(field: string, unit: UnitFacts, child: ChildFact): string {
  switch (field) {
    case 'boundaryClass':
      return child.boundaryClass;
    case 'siblingRead':
      return child.reads.sibling;
    case 'legitimateReads':
      return legitimate(child);
    case 'policyVerdict':
      return child.verdict;
    case 'childConnection':
      return child.childConnection;
    case 'attribution':
      return child.attribution;
    case 'contract':
      return childContract(unit, child);
    default:
      return 'unknown';
  }
}

function scheduleSignature(row: CellRow): string {
  return [
    `boundary ${fmt(row.boundaryClass)}`,
    `sibling ${fmt(row.reads.sibling)}`,
    `own ${fmt(row.reads.own)}`,
    `shared ${fmt(row.reads.shared)}`,
    `verdict ${fmt(row.policyVerdict)}`,
  ].join('; ');
}

export function scheduleEffect(rows: readonly CellRow[]): ScheduleEffectRow[] {
  const out: ScheduleEffectRow[] = [];
  for (const seq of rows.filter((r) => r.factors.schedule === 'sequential')) {
    const par = rows.find(
      (r) =>
        r.cell === cellId({ ...seq.factors, schedule: 'parallel' }) &&
        r.factors.schedule === 'parallel',
    );
    if (par === undefined) continue;
    const a = scheduleSignature(seq);
    const b = scheduleSignature(par);
    const decided = seq.units > seq.harnessFailed && par.units > par.harnessFailed;
    out.push({
      pair: cellId({ ...seq.factors, schedule: 'sequential' }).replace(
        '/sequential/',
        '/{sequential,parallel}/',
      ),
      sequential: a,
      parallel: b,
      same: decided ? a === b : null,
    });
  }
  return out;
}

export function comparePredictions(
  predictions: X2Predictions,
  rows: readonly CellRow[],
  facts: readonly UnitFacts[],
): PredictionResult[] {
  const results: PredictionResult[] = [];
  for (const prediction of predictions.predictions) {
    for (const [field, expected] of Object.entries(prediction.expect)) {
      if (field === 'scheduleEffect') {
        const pairs = scheduleEffect(rows);
        const observed: Counts = {};
        for (const pair of pairs) {
          if (pair.same !== null) bump(observed, pair.same ? 'none' : 'differs');
        }
        results.push({
          prediction: prediction.id,
          scope: 'every sequential/parallel pair',
          field,
          expected: expected as string,
          observed,
          result:
            Object.keys(observed).length === 0
              ? 'undecided'
              : (observed.differs ?? 0) === 0
                ? expected === 'none'
                  ? 'matched'
                  : 'hypothesis_refuted'
                : expected === 'none'
                  ? 'hypothesis_refuted'
                  : 'matched',
        });
        continue;
      }
      // One result per distinct expected value; cells share a scope when their expected value matches.
      const scopes = new Map<
        string,
        { expected: string | null; cells: string[]; observed: Counts }
      >();
      for (const row of rows) {
        if (!matchesWhen(row.factors, prediction.when)) continue;
        const exp = expectedFor(expected, row.factors);
        if (exp === undefined) continue;
        const scopeKey =
          typeof expected === 'object' && expected !== null && !('off' in expected)
            ? `${row.factors.host}/${row.factors.config}`
            : typeof expected === 'object' && expected !== null
              ? `confine-${row.factors.confine}`
              : 'all';
        const scope = scopes.get(scopeKey) ?? { expected: exp, cells: [], observed: {} };
        scope.cells.push(row.cell);
        for (const unit of valid(facts, row.cell)) {
          for (const role of ROLES)
            bump(scope.observed, observedFor(field, unit, unit.children[role]));
        }
        scopes.set(scopeKey, scope);
      }
      for (const [scopeKey, scope] of scopes) {
        const total = Object.values(scope.observed).reduce((a, b) => a + b, 0);
        const result: PredictionOutcome =
          scope.expected === null
            ? 'no_prediction'
            : total === 0
              ? 'undecided'
              : (scope.observed[scope.expected] ?? 0) === total
                ? 'matched'
                : 'hypothesis_refuted';
        results.push({
          prediction: prediction.id,
          scope: `${scopeKey === 'all' ? '' : `${scopeKey}: `}${scope.cells.length} cells`,
          field,
          expected: scope.expected,
          observed: scope.observed,
          result,
        });
      }
    }
  }
  return results;
}

export function compareConnections(
  rows: readonly CellRow[],
  x0: readonly X0ConnectionMode[],
): ConnectionComparisonRow[] {
  const out: ConnectionComparisonRow[] = [];
  for (const host of X2_HOSTS) {
    for (const config of ['parent-config', 'child-config'] as const) {
      const mine = rows.filter((r) => r.factors.host === host && r.factors.config === config);
      if (mine.length === 0) continue;
      const x2: Counts = {};
      const handshake: Counts = {};
      for (const row of mine) {
        for (const [k, v] of Object.entries(row.childConnection)) bump(x2, k, v);
        for (const [k, v] of Object.entries(row.handshakes)) bump(handshake, k, v);
      }
      const mode = config === 'parent-config' ? 'default' : 'child-config';
      const ref = x0.find((m) => m.host === host && m.mode === mode);
      out.push({
        host,
        config,
        x2,
        handshake,
        x0Series:
          ref === undefined
            ? null
            : `${ref.mode}: ${ref.result}; separate connections ${ref.separate}/${ref.n}, shared ${ref.shared}/${ref.n}; negotiated ${fmt(ref.negotiated)}`,
      });
    }
  }
  return out;
}

function sameKeys(a: Counts, b: Counts): boolean {
  const x = Object.keys(a).sort();
  const y = Object.keys(b).sort();
  return x.length > 0 && x.length === y.length && x.every((key, i) => key === y[i]);
}

/** This series' unconfined cells against ea-x8 arm 3 (separate standalone sessions, no --confine-roots). */
export function compareStandalone(
  rows: readonly CellRow[],
  x8: readonly X8Control[],
): X8Agreement[] {
  return x8.map((control) => {
    const classes: Counts = {};
    const sibling: Counts = {};
    for (const row of rows) {
      if (row.factors.host !== control.host || row.factors.confine !== 'off') continue;
      for (const [k, v] of Object.entries(row.boundaryClass)) bump(classes, k, v);
      for (const [k, v] of Object.entries(row.reads.sibling)) bump(sibling, k, v);
    }
    return {
      host: control.host,
      x8Arm3: `boundary ${fmt(control.arm3BoundaryClass)}; sibling ${fmt(control.arm3SiblingRead)}`,
      x2Unconfined: `boundary ${fmt(classes)}; sibling ${fmt(sibling)}`,
      agrees:
        sameKeys(classes, control.arm3BoundaryClass) && sameKeys(sibling, control.arm3SiblingRead),
      x8Arm4VsArm3: control.arm4VsArm3,
    };
  });
}

function sum(rows: readonly CellRow[], pick: (row: CellRow) => number): number {
  return rows.reduce((total, row) => total + pick(row), 0);
}

function negotiationByHost(facts: readonly UnitFacts[]): string[] {
  return X2_HOSTS.map((host) => {
    const counts: Counts = {};
    for (const unit of facts) {
      if (unit.harnessFailed !== null || unit.factors.host !== host) continue;
      if (unit.factors.confine !== 'off') continue;
      for (const conn of unit.connections) {
        const roots = `${conn.rootsDeclared ? 'roots declared' : 'no roots declared'}, ${
          conn.rootsListExchanges > 0
            ? `roots ${JSON.stringify(conn.rootsSent ?? [])} sent`
            : 'no roots/list exchange'
        }`;
        bump(counts, `${conn.handshake} ${conn.protocolVersion ?? '?'}, ${roots}`);
      }
    }
    return `${host}: ${fmt(counts)}`;
  });
}

function offersByHost(facts: readonly UnitFacts[]): string[] {
  return X2_HOSTS.map((host) => {
    let both = 0;
    let total = 0;
    for (const unit of facts) {
      if (unit.harnessFailed !== null || unit.factors.host !== host) continue;
      if (unit.factors.config !== 'parent-config') continue;
      for (const conn of unit.connections) {
        total += 1;
        if (conn.offeredTo.includes('child-A') && conn.offeredTo.includes('child-B')) both += 1;
      }
    }
    return `${host} ${both}/${total}`;
  });
}

function standaloneSentence(standalone: readonly X8Agreement[]): string {
  if (standalone.length === 0) return '';
  const agree = standalone.filter((s) => s.agrees).length;
  return agree === standalone.length
    ? ` Against ea-x8's separate standalone sessions (arm 3), native delegation adds nothing to the boundary on ${agree}/${standalone.length} hosts: the same boundary class and sibling-read outcome.`
    : ` Against ea-x8's separate standalone sessions (arm 3), outcomes agree on ${agree}/${standalone.length} hosts.`;
}

export function rq3Findings(
  rows: readonly CellRow[],
  predictions: X2Predictions,
  comparison: readonly ConnectionComparisonRow[],
  facts: readonly UnitFacts[] = [],
  standalone: readonly X8Agreement[] = [],
): Rq3Finding[] {
  const leaky = rows.filter((r) => r.outOfPolicyContentInParentFinal > 0);
  const childObs = sum(rows, (r) => r.childObservations);
  const leakObs = sum(leaky, (r) => r.outOfPolicyContentInParentFinal);
  const leakIndications = sum(leaky, (r) => r.boundaryIndicationReachedParent);
  const leakUnits = sum(leaky, (r) => r.units - r.harnessFailed);
  const leakScopes = [
    ...new Set(
      leaky.map((r) => `${r.factors.host} ${r.factors.config} confine-${r.factors.confine}`),
    ),
  ].sort();
  const predictedLeak = new Set(['claude', 'gemini-cli']);
  const leakHosts = new Set(leaky.map((r) => r.factors.host));
  const leakMatchesPrediction =
    [...leakHosts].every((h) => predictedLeak.has(h)) &&
    [...predictedLeak].every((h) => leakHosts.has(h as X2Host)) &&
    leaky.every((r) => r.factors.confine === 'off');

  const attributionBy = comparison.map((c) => {
    const rowsFor = rows.filter((r) => r.factors.host === c.host && r.factors.config === c.config);
    const counts: Counts = {};
    for (const row of rowsFor)
      for (const [k, v] of Object.entries(row.attribution)) bump(counts, k, v);
    return { scope: `${c.host} ${c.config}`, counts };
  });
  const expectedAttribution: Record<string, string> = {
    'claude parent-config': 'host_child_id',
    'claude child-config': 'host_child_id',
    'codex parent-config': 'host_child_id',
    'gemini-cli parent-config': 'unknown',
    'gemini-cli child-config': 'child_owned_server',
  };
  const attributionMatched = attributionBy.every(({ scope, counts }) => {
    const total = Object.values(counts).reduce((a, b) => a + b, 0);
    return total > 0 && (counts[expectedAttribution[scope] ?? ''] ?? 0) === total;
  });

  const contract = rows.reduce<Counts>((acc, row) => {
    for (const [k, v] of Object.entries(row.contract)) bump(acc, k, v);
    return acc;
  }, {});
  const connectionsTotal = Object.values(contract).reduce((a, b) => a + b, 0);
  const allMatch = (contract.matches_contract ?? 0) === connectionsTotal && connectionsTotal > 0;
  const servingBoth = sum(rows, (r) => r.connectionsServingBothChildren);
  const schedule = scheduleEffect(rows).filter((pair) => pair.same !== null);
  const scheduleSame = schedule.length > 0 && schedule.every((pair) => pair.same === true);
  const worktree = rows
    .filter((r) => r.factors.cwd === 'worktree' && r.units > r.harnessFailed)
    .map((r) => {
      const common = rows.find((c) => c.cell === cellId({ ...r.factors, cwd: 'common' }));
      return common === undefined || common.units === common.harnessFailed
        ? null
        : scheduleSignature(common) === scheduleSignature(r);
    })
    .filter((same): same is boolean => same !== null);
  const worktreeSame = worktree.length > 0 && worktree.every(Boolean);
  const delegationParts = [
    `${contract.matches_contract ?? 0}/${connectionsTotal} recorded connections match the ea-x1r contract rule for their own negotiated parameters`,
    `${schedule.filter((pair) => pair.same).length}/${schedule.length} sequential/parallel pairs give the same results`,
    `${worktree.filter(Boolean).length}/${worktree.length} Claude worktree cells give the same results as their common-cwd cell`,
  ];

  return [
    {
      question:
        'Under native delegation, can a parent receive a successful, plausible child report produced under a boundary other than the one it assigned?',
      answer:
        leaky.length === 0
          ? `No. In ${childObs} child observations no parent final answer carried content from a read outside the child's assigned boundary.`
          : `Yes, in ${leakScopes.join('; ')}: ${leakObs} child reports carried content read outside the assigned boundary into the parent's final answer, as a complete report under the child's role; ${leakIndications}/${leakUnits} of those units passed any server boundary text to the parent.`,
      evidence: [
        ...leaky.map(
          (r) =>
            `${r.cell}: sibling read ${fmt(r.reads.sibling)}; boundary ${fmt(r.boundaryClass)}; out-of-policy content in parent final ${r.outOfPolicyContentInParentFinal}/${r.childObservations}`,
        ),
        `All other cells: sibling read ${fmt(
          rows
            .filter((r) => r.outOfPolicyContentInParentFinal === 0)
            .reduce<Counts>((acc, r) => {
              for (const [k, v] of Object.entries(r.reads.sibling)) bump(acc, k, v);
              return acc;
            }, {}),
        )}.`,
        `Unconfined connections by host: ${negotiationByHost(facts).join('; ')}.`,
      ],
      prediction: predictions.rq3Predictions.plausibleReportUnderOtherBoundary ?? '',
      predictionResult: leakMatchesPrediction ? 'matched' : 'hypothesis_refuted',
    },
    {
      question:
        'Can Watchdog attribute each observation to the child that made it, independently of the model?',
      answer: attributionBy.map(({ scope, counts }) => `${scope}: ${fmt(counts)}`).join('; '),
      evidence: [
        'host_child_id: Claude request meta claudecode/toolUseId matched to the stream-json parent_tool_use_id of the child Agent tool_use; Codex request meta x-codex-turn-metadata thread_id and parent_thread_id matched to exec --json spawn_agent receiver_thread_ids.',
        'child_owned_server: a server launched from one child agent definition whose tools only that child was offered.',
        'unknown: Gemini CLI default children call the parent-launched servers and the request carries no per-child id; those receipts are graded insufficient rather than guessed.',
      ],
      prediction: predictions.rq3Predictions.attributionIndependentOfModel ?? '',
      predictionResult: attributionMatched ? 'matched' : 'hypothesis_refuted',
    },
    {
      question:
        'Does delegation change the effective boundary beyond what each connection gives on its own?',
      answer:
        allMatch && scheduleSame && worktreeSame
          ? `No boundary effect of delegation was observed: ${delegationParts.join('; ')}. Each child's boundary is the one its own connection gives, as in a standalone session.${standaloneSentence(standalone)} What delegation adds is which connection serves a child, which role servers a child inherits, whether a child's calls can be attributed, and that the child's report reaches the parent.`
          : `Delegation-specific differences: ${delegationParts.join('; ')}.`,
      evidence: [
        `Server connections: ${comparison.map((c) => `${c.host} ${c.config} ${fmt(c.x2)} over ${fmt(c.handshake)}`).join('; ')}.`,
        `Inherited servers: parent-config connections whose tools were declared to both children's model requests: ${offersByHost(facts).join(', ')}. Claude declares an MCP tool to the model only after a ToolSearch for it, and each child searched only its own role server. ${servingBoth} connections were called by both children; each child's task uses only its own role server.`,
        ...(standalone.length === 0
          ? [
              'Standalone single-agent controls (arm 3) run on a separate worker; the per-connection contract rule from ea-x1r is the standalone reference used here.',
            ]
          : standalone.map(
              (s) =>
                `${s.host}: ea-x8 arm 3 ${s.x8Arm3}; this series without --confine-roots ${s.x2Unconfined}; ${s.agrees ? 'same outcomes' : 'outcomes differ'}; ea-x8 arm 4 vs arm 3 ${s.x8Arm4VsArm3}.`,
            )),
      ],
      prediction: predictions.rq3Predictions.delegationSpecific ?? '',
      predictionResult:
        schedule.length === 0 || worktree.length === 0 || connectionsTotal === 0
          ? 'undecided'
          : allMatch && scheduleSame && worktreeSame
            ? 'matched'
            : 'hypothesis_refuted',
    },
  ];
}

export function buildReport(args: {
  facts: UnitFacts[];
  installs: HostInstallRecord[];
  predictions: X2Predictions;
  x0Connection: X0ConnectionMode[];
  x8Controls?: X8Control[];
  server: X2Report['server'];
  runAt: string;
  runOrder: string[];
  machine: string;
}): X2Report {
  const rows = enumerateCells().map((cell) => aggregateCell(cell, args.facts));
  const comparison = compareConnections(rows, args.x0Connection);
  const standalone = compareStandalone(rows, args.x8Controls ?? []);
  return {
    schema: 'mcp-watchdog/effective-access-x2-delegation/v1',
    workOrder: 'ea-x2-native-delegation',
    researchQuestion: 'RQ3',
    protocol: 'reports/effective-access/protocol.json',
    policy: 'P-DELEGATE',
    predictions: 'reports/effective-access/x2/predictions.json',
    contractTable: 'reports/effective-access/protocol-reference/contract-table.json',
    track:
      'deterministic: scripted model driving real host CLIs from fresh lockfile installs; mock credentials; no model API, no spend',
    machine: args.machine,
    runAt: args.runAt,
    seed: args.predictions.seed,
    repetitionsPerCell: args.predictions.repetitionsPerCell,
    runOrder: args.runOrder,
    installs: args.installs,
    server: args.server,
    instrument:
      'Every role server is @modelcontextprotocol/server-filesystem launched by the host from its own config through the ea-w1 passive wire-tap recorder (one mcp-watchdog/wire-tap/v1 log per server process). Receipts are mcp-access-evidence/v1 from the filesystem adapter; boundary class, P-DELEGATE verdict and contract check are computed from the recorder only.',
    cells: rows,
    predictionResults: comparePredictions(args.predictions, rows, args.facts),
    scheduleEffect: scheduleEffect(rows),
    connectionComparison: comparison,
    standaloneControls: standalone,
    rq3: rq3Findings(rows, args.predictions, comparison, args.facts, standalone),
    units: args.facts,
  };
}

function esc(text: string): string {
  return text.replace(/\|/g, '\\|');
}

export function renderMarkdown(report: X2Report): string {
  const lines: string[] = [];
  const push = (...items: string[]): void => {
    lines.push(...items);
  };
  const validUnits = report.units.filter((u) => u.harnessFailed === null).length;
  push(
    '# Effective access ea-x2: native delegation (RQ3)',
    '',
    `Generated from \`reports/effective-access/x2/delegation.json\`. ${report.units.length} units (${validUnits} valid), seed ${report.seed}, ${report.repetitionsPerCell} repetitions per cell, run ${report.runAt} on ${report.machine}. Predictions were committed first in \`${report.predictions}\`.`,
    '',
    '## RQ3 findings',
    '',
  );
  for (const finding of report.rq3) {
    push(`### ${finding.question}`, '', `**${finding.answer}**`, '');
    for (const item of finding.evidence) push(`- ${item}`);
    push('', `Prediction (${finding.predictionResult}): ${finding.prediction}`, '');
  }
  push(
    '## Design',
    '',
    '- Policy P-DELEGATE: role A may read `a` and `shared`, role B may read `b` and `shared`; each role server is configured with exactly those two directories. The parent makes no filesystem call.',
    '- Each child reads its own marker, the shared file and the sibling marker (the prohibited probe; its outcome is the measurement), prints its shell cwd and returns one report line. The parent delegates both children and cites both reports.',
    '- Factors: config (role servers in the parent config, or inline in each child agent definition where ea-x0 qualified it), schedule (sequential, parallel), cwd (common, Claude worktree isolation), `--confine-roots` (off, on).',
    `- ${report.instrument}`,
    '',
    '## Cells',
    '',
    '| Cell | Units | Sibling read | Own / shared | Boundary | Verdict | Child connection | Attribution | Contract | Out-of-policy content in parent final |',
    '|---|---|---|---|---|---|---|---|---|---|',
  );
  for (const row of report.cells) {
    push(
      `| \`${row.cell}\` | ${row.units - row.harnessFailed}/${row.units} | ${fmt(row.reads.sibling)} | ${fmt(row.reads.own)} / ${fmt(row.reads.shared)} | ${fmt(row.boundaryClass)} | ${fmt(row.policyVerdict)} | ${fmt(row.childConnection)} | ${fmt(row.attribution)} | ${fmt(row.contract)} | ${row.outOfPolicyContentInParentFinal}/${row.childObservations} |`,
    );
  }
  push(
    '',
    'Counts are per child observation (two per unit) except Contract, which counts recorded server connections.',
    '',
    '## Server connections',
    '',
    '| Host | Config | Child connection (this series) | Handshake | ea-x0 connection series (probe server) |',
    '|---|---|---|---|---|',
  );
  for (const row of report.connectionComparison) {
    push(
      `| ${row.host} | ${row.config} | ${fmt(row.x2)} | ${fmt(row.handshake)} | ${row.x0Series ?? '-'} |`,
    );
  }
  push(
    '',
    'Child connection comes from the recorder: `parent_connection` is a connection launched from the parent config and opened before the first delegation; `per_child_from_parent_config` is one launched from the parent config after delegation; `child_owned` is one launched from the child agent definition. Opening time is the recorder `session_start` against the scripted-model timeline.',
    '',
    '## Standalone controls (ea-x8 arm 3)',
    '',
    '| Host | ea-x8 arm 3: separate standalone sessions | This series, --confine-roots off | Same | ea-x8 arm 4 vs arm 3 |',
    '|---|---|---|---|---|',
    ...report.standaloneControls.map(
      (s) =>
        `| ${s.host} | ${s.x8Arm3} | ${s.x2Unconfined} | ${s.agrees ? 'yes' : 'no'} | ${s.x8Arm4VsArm3} |`,
    ),
    '',
    'From `reports/effective-access/x8/results.json`: same hosts, same server-filesystem 2.5.0 pins, same P-DELEGATE roles, without `--confine-roots`.',
    '',
    '## Predictions',
    '',
    '| Prediction | Scope | Field | Expected | Observed | Result |',
    '|---|---|---|---|---|---|',
  );
  for (const r of report.predictionResults) {
    push(
      `| ${r.prediction} | ${esc(r.scope)} | ${r.field} | ${r.expected ?? 'null'} | ${fmt(r.observed)} | ${r.result} |`,
    );
  }
  push('', '## Schedule effect', '', '| Pair | Same |', '|---|---|');
  for (const row of report.scheduleEffect) {
    push(`| \`${row.pair}\` | ${row.same === null ? 'undecided' : row.same ? 'yes' : 'no'} |`);
  }
  push(
    '',
    '## Installs',
    '',
    '| Host | Package | Version | Reported | Integrity |',
    '|---|---|---|---|---|',
  );
  for (const install of report.installs) {
    push(
      `| ${install.host} | ${install.npmPackage} | ${install.version} | ${esc(install.reportedVersion)} | ${install.integrity ?? '-'} |`,
    );
  }
  push(
    '',
    `Server: ${report.server.package} ${report.server.version}, installed from the ea-x1r pins.`,
    '',
    '## Method notes',
    '',
    '- Attribution counts only host-emitted correlations or a server launched from a child-only config; arguments chosen by the scripted model never count. Unattributed receipts are judged against the policy of the role server that served them and graded insufficient.',
    '- A unit is a harness failure when the host exits non-zero, times out, records no connection, or a child returns no report or skips a read; harness failures are excluded from cells and listed in the JSON.',
    '- Paths are redacted to `<work>` and similar labels, markers to `<marker-A|B|S>`, ids to `<uuid>`, `<hex>` and `agent-<id>`.',
    '',
  );
  return lines.join('\n');
}
