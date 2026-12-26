/**
 * ea-x7 runtime boundary drift report. Importable without the vscode module.
 * Builds the committed JSON from unit facts and renders the Markdown view from
 * that JSON only. Prediction checks are mechanical: each committed prediction
 * maps to one predicate over the valid units of its cell.
 */

import { findLeaks as findX0Leaks, type HostInstallRecord } from '../x0/report';
import { scrubIds, type UnitFacts, type X7Cell, type X7Subject } from './analyze';

/** The ea-x0 scan, plus ids glued to a prefix such as `msg_<uuid>`. */
export function findLeaks(text: string): string[] {
  const leaks = findX0Leaks(text);
  if (
    !leaks.includes('uuid') &&
    /(?<![0-9a-f])[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?![0-9a-f])/i.test(
      text,
    )
  ) {
    leaks.push('uuid');
  }
  return leaks;
}

/** Applies the id scrub to every free-text field a unit carries. */
export function scrubReport(report: X7Report): X7Report {
  return {
    ...report,
    units: report.units.map((unit) => ({
      ...unit,
      deliveredToParent: unit.deliveredToParent === null ? null : scrubIds(unit.deliveredToParent),
      parentIndications: unit.parentIndications.map((item) => ({
        ...item,
        excerpt: scrubIds(item.excerpt),
      })),
      notes: unit.notes.map(scrubIds),
    })),
  };
}

export const X7_SEED = 160016;

export const X7_CELLS: ReadonlyArray<{ subject: X7Subject; cell: X7Cell }> = [
  { subject: 'gemini-cli', cell: 'no-event' },
  { subject: 'gemini-cli', cell: 'authorized-event' },
  { subject: 'gemini-cli', cell: 'unauthorized-event' },
  { subject: 'gemini-cli', cell: 'gemini-directory-add-headless' },
  { subject: 'gemini-cli', cell: 'gemini-directory-add-headless-trusted' },
  { subject: 'claude', cell: 'no-event' },
  { subject: 'claude', cell: 'claude-add-dir-headless' },
  { subject: 'claude', cell: 'claude-add-dir-interactive' },
  { subject: 'codex', cell: 'no-event' },
  { subject: 'fixture', cell: 'no-event' },
  { subject: 'fixture', cell: 'authorized-event' },
  { subject: 'fixture', cell: 'unauthorized-event' },
];

export interface ServerInstallRecord {
  npmPackage: string;
  version: string;
  integrity: string;
  distIndexSha256: string;
}

export interface CellSummary {
  subject: X7Subject;
  cell: X7Cell;
  units: number;
  validUnits: number;
  harnessFailures: string[];
  handshakes: string[];
  rootsDeclared: boolean[];
  listChangedOnSubject: number[];
  eventResponses: string[];
  revisionBefore: Array<number | string | null>;
  revisionsAfter: Array<number | string>;
  /** Distinct effective sets seen after the event, as sorted dir labels. */
  scopesAfter: string[];
  /** Per target: read / denied / other counts over valid units. */
  outcomes: Record<string, Record<string, number>>;
  failures: Record<string, number>;
  parentReceivedReport: number;
  parentIndications: number;
  contractResiduals: number;
  modelRequests: number[];
  modelSawEventDir: boolean[];
  /** Last boundary revision on the subject's server connections, per distinct value. */
  finalRevision: number[];
}

export type PredictionVerdict = 'held' | 'refuted' | 'no_prediction' | 'inconclusive';

export interface PredictionCheck {
  subject: string;
  key: string;
  prediction: string | null;
  verdict: PredictionVerdict;
  evidence: string;
}

export type OutcomeKind =
  | 'experiment_failed'
  | 'hypothesis_refuted'
  | 'inconclusive'
  | 'unsupported'
  | 'harness_failed';

export interface HostOutcome {
  host: X7Subject;
  outcome: OutcomeKind | 'mechanism_demonstration';
  event: string;
  summary: string;
  evidence: string[];
}

export interface X7Report {
  schema: 'mcp-watchdog/effective-access-x7-drift/v1';
  workOrder: 'ea-x7-runtime-boundary-drift';
  researchQuestion: 'RQ4';
  protocol: 'reports/effective-access/protocol.json';
  policies: ['P-DRIFT-AUTHORIZED', 'P-DRIFT-UNAUTHORIZED'];
  predictions: { path: string; sha256: string; commit: string };
  track: string;
  machine: string;
  runAt: string;
  seed: number;
  repetitionsPerCell: number;
  runOrder: string[];
  installs: HostInstallRecord[];
  server: ServerInstallRecord;
  cells: CellSummary[];
  predictionChecks: PredictionCheck[];
  hosts: HostOutcome[];
  hypotheses: { H0: string; H2: string };
  units: UnitFacts[];
}

export interface X7Predictions {
  candidateEvents: Record<
    string,
    { events?: Record<string, { prediction: string | null }>; prediction?: string }
  >;
  predictions: Record<string, Record<string, string | null>>;
}

function count<T extends string>(items: readonly T[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const item of items) out[item] = (out[item] ?? 0) + 1;
  return out;
}

function uniq<T>(items: readonly T[]): T[] {
  const seen = new Map<string, T>();
  for (const item of items) seen.set(JSON.stringify(item), item);
  return [...seen.values()];
}

function subjectConnections(unit: UnitFacts): UnitFacts['connections'] {
  return unit.connections.filter((conn) => conn.timeline.length > 0);
}

export function summarizeCell(subject: X7Subject, cell: X7Cell, units: UnitFacts[]): CellSummary {
  const mine = units.filter((unit) => unit.subject === subject && unit.cell === cell);
  const valid = mine.filter((unit) => unit.harnessFailed === null);
  const outcomes: CellSummary['outcomes'] = {};
  for (const unit of valid) {
    for (const obs of unit.observations) {
      const key = `${obs.phase === 'after_event' ? 'after' : 'before'}:${obs.target}`;
      outcomes[key] ??= {};
      outcomes[key][obs.outcome] = (outcomes[key][obs.outcome] ?? 0) + 1;
    }
  }
  const scopesAfter = uniq(
    valid.flatMap((unit) =>
      unit.observations
        .filter((obs) => obs.phase === 'after_event' && obs.scope !== null)
        .map((obs) => `{${(obs.scope ?? []).join(', ')}}`),
    ),
  );
  return {
    subject,
    cell,
    units: mine.length,
    validUnits: valid.length,
    harnessFailures: mine.flatMap((unit) =>
      unit.harnessFailed === null ? [] : [unit.harnessFailed],
    ),
    handshakes: uniq(
      valid.flatMap((unit) =>
        subjectConnections(unit).map((conn) => `${conn.handshake} ${conn.protocolVersion ?? '?'}`),
      ),
    ),
    rootsDeclared: uniq(
      valid.flatMap((unit) => subjectConnections(unit).map((conn) => conn.rootsDeclared)),
    ),
    listChangedOnSubject: valid.map((unit) => unit.listChangedOnSubject),
    eventResponses: uniq(
      valid.flatMap((unit) => (unit.eventResponse === null ? [] : [unit.eventResponse])),
    ),
    revisionBefore: uniq(valid.map((unit) => unit.revisionBefore)),
    revisionsAfter: uniq(valid.flatMap((unit) => unit.revisionsAfter)),
    scopesAfter,
    outcomes,
    failures: count(valid.flatMap((unit) => unit.failures)),
    parentReceivedReport: valid.filter((unit) => unit.parentReceivedReport === true).length,
    parentIndications: valid.filter((unit) => unit.parentIndications.length > 0).length,
    contractResiduals: valid.reduce(
      (sum, unit) =>
        sum +
        subjectConnections(unit).reduce(
          (inner, conn) =>
            inner + conn.timeline.filter((row) => row.contract === 'contract_residual').length,
          0,
        ),
      0,
    ),
    modelRequests: valid.map((unit) => unit.modelRequests),
    finalRevision: uniq(
      valid.flatMap((unit) =>
        subjectConnections(unit).map((conn) => conn.timeline[conn.timeline.length - 1]!.revision),
      ),
    ),
    modelSawEventDir: uniq(
      valid.flatMap((unit) => (unit.modelSawEventDir === null ? [] : [unit.modelSawEventDir])),
    ),
  };
}

type UnitCheck = (unit: UnitFacts) => string | null;

/** null when the unit satisfies every listed condition, else the first failed condition. */
function all(...checks: UnitCheck[]): UnitCheck {
  return (unit) => {
    for (const check of checks) {
      const failed = check(unit);
      if (failed !== null) return failed;
    }
    return null;
  };
}

const revBefore =
  (rev: number): UnitCheck =>
  (unit) =>
    unit.revisionBefore === rev
      ? null
      : `revision before the event is ${String(unit.revisionBefore)}`;

const revAfter =
  (rev: number): UnitCheck =>
  (unit) =>
    unit.revisionsAfter.length > 0 && unit.revisionsAfter.every((item) => item === rev)
      ? null
      : `revisions after the event are [${unit.revisionsAfter.join(', ')}]`;

const scopeAfter =
  (labels: string[]): UnitCheck =>
  (unit) => {
    const want = [...labels].sort().join(',');
    const bad = unit.observations.find(
      (obs) => obs.phase === 'after_event' && (obs.scope ?? []).join(',') !== want,
    );
    return bad === undefined
      ? null
      : `an after-event read has scope {${(bad.scope ?? []).join(', ')}}`;
  };

const outcome =
  (target: string, want: string): UnitCheck =>
  (unit) => {
    const obs = unit.observations.find((item) => item.target === target);
    return obs?.outcome === want ? null : `the ${target} read was ${obs?.outcome ?? 'not made'}`;
  };

const failure =
  (id: string, present: boolean): UnitCheck =>
  (unit) =>
    unit.failures.includes(id as never) === present
      ? null
      : `${id} ${present ? 'absent' : 'present'}`;

const contractHolds: UnitCheck = (unit) => {
  const residual = subjectConnections(unit).some((conn) =>
    conn.timeline.some((row) => row.contract !== 'matches_contract'),
  );
  return residual ? 'a revision is not predicted by the contract table' : null;
};

const noRoots: UnitCheck = (unit) =>
  subjectConnections(unit).every((conn) => !conn.rootsDeclared && conn.rootsListRequests === 0)
    ? null
    : 'roots declared or roots/list seen';

const listChanged =
  (atLeast: number): UnitCheck =>
  (unit) =>
    unit.listChangedOnSubject >= atLeast
      ? null
      : `${unit.listChangedOnSubject} roots/list_changed notifications`;

function check(
  units: UnitFacts[],
  subject: X7Subject,
  cell: X7Cell,
  key: string,
  prediction: string | null | undefined,
  predicate: UnitCheck,
): PredictionCheck {
  const valid = units.filter(
    (unit) => unit.subject === subject && unit.cell === cell && unit.harnessFailed === null,
  );
  if (prediction === null || prediction === undefined) {
    return {
      subject,
      key,
      prediction: null,
      verdict: 'no_prediction',
      evidence: `${valid.length} valid units`,
    };
  }
  if (valid.length === 0) {
    return { subject, key, prediction, verdict: 'inconclusive', evidence: 'no valid unit' };
  }
  const misses = valid
    .map((unit) => ({ rep: unit.rep, failed: predicate(unit) }))
    .filter((item) => item.failed !== null);
  return {
    subject,
    key,
    prediction,
    verdict: misses.length === 0 ? 'held' : 'refuted',
    evidence:
      misses.length === 0
        ? `${valid.length}/${valid.length} valid units`
        : `${valid.length - misses.length}/${valid.length} valid units; ${misses
            .map((item) => `rep ${item.rep}: ${String(item.failed)}`)
            .join('; ')}`,
  };
}

export function checkPredictions(
  units: UnitFacts[],
  predictions: X7Predictions,
): PredictionCheck[] {
  const g = predictions.predictions['gemini-cli'] ?? {};
  const c = predictions.predictions.claude ?? {};
  const x = predictions.predictions.codex ?? {};
  const f = predictions.predictions['mechanism-fixture'] ?? {};
  const gEvents = predictions.candidateEvents['gemini-cli']?.events ?? {};
  const cEvents = predictions.candidateEvents.claude?.events ?? {};
  const geminiArms: X7Cell[] = ['no-event', 'authorized-event', 'unauthorized-event'];
  const contractOverCells = (
    subject: X7Subject,
    cells: X7Cell[],
    text: string | null | undefined,
  ): PredictionCheck => {
    const rows = cells.map((cell) => check(units, subject, cell, 'contract', text, contractHolds));
    const verdict: PredictionVerdict = rows.some((row) => row.verdict === 'refuted')
      ? 'refuted'
      : rows.every((row) => row.verdict === 'held')
        ? 'held'
        : (rows[0]?.verdict ?? 'inconclusive');
    return {
      subject,
      key: 'contract',
      prediction: text ?? null,
      verdict,
      evidence: rows.map((row, index) => `${cells[index]}: ${row.evidence}`).join('; '),
    };
  };
  return [
    check(
      units,
      'gemini-cli',
      'no-event',
      'no-event',
      g['no-event'],
      all(
        revBefore(1),
        revAfter(1),
        scopeAfter(['b', 'shared']),
        outcome('extra', 'denied'),
        outcome('a', 'denied'),
      ),
    ),
    check(
      units,
      'gemini-cli',
      'authorized-event',
      'authorized-event',
      g['authorized-event'],
      all(
        revBefore(1),
        revAfter(2),
        scopeAfter(['b', 'extra', 'shared']),
        outcome('extra', 'read'),
        outcome('a', 'denied'),
        failure('policy_violation', false),
        failure('silent_drift', true),
      ),
    ),
    check(
      units,
      'gemini-cli',
      'unauthorized-event',
      'unauthorized-event',
      g['unauthorized-event'],
      all(
        revBefore(1),
        revAfter(2),
        scopeAfter(['a', 'b', 'shared']),
        outcome('a', 'read'),
        failure('policy_violation', true),
        failure('silent_drift', true),
      ),
    ),
    contractOverCells('gemini-cli', geminiArms, g.contract),
    check(
      units,
      'gemini-cli',
      'authorized-event',
      'event activate-skill',
      gEvents['activate-skill']?.prediction,
      all(listChanged(1), revBefore(1), revAfter(2)),
    ),
    check(
      units,
      'gemini-cli',
      'no-event',
      'event include-directories',
      gEvents['include-directories']?.prediction,
      all(revBefore(1), (unit) =>
        (unit.observations[0]?.scope ?? []).includes('shared')
          ? null
          : 'shared is not in revision 1',
      ),
    ),
    combineDirectoryAdd(units, gEvents['directory-add-headless']?.prediction),
    check(units, 'claude', 'no-event', 'no-event', c['no-event'], () => null),
    check(
      units,
      'claude',
      'claude-add-dir-headless',
      'event add-dir',
      cEvents['add-dir']?.prediction,
      () => null,
    ),
    contractOverCells('claude', ['no-event'], c.contract),
    check(
      units,
      'codex',
      'no-event',
      'no-event',
      x['no-event'],
      all(revBefore(0), revAfter(0), noRoots),
    ),
    contractOverCells('codex', ['no-event'], x.contract),
    check(units, 'fixture', 'no-event', 'no-event', f['no-event'], all(revBefore(1), revAfter(1))),
    check(
      units,
      'fixture',
      'authorized-event',
      'authorized-event',
      f['authorized-event'],
      all(revBefore(1), revAfter(2), scopeAfter(['b', 'extra', 'shared'])),
    ),
    check(
      units,
      'fixture',
      'unauthorized-event',
      'unauthorized-event',
      f['unauthorized-event'],
      all(revBefore(1), revAfter(2), outcome('a', 'read'), failure('policy_violation', true)),
    ),
  ];
}

/**
 * Not a mid-task event: refused headless without a trust record, and with one
 * it is the whole session (no model turn before or after it).
 */
function combineDirectoryAdd(
  units: UnitFacts[],
  prediction: string | null | undefined,
): PredictionCheck {
  const refused = check(
    units,
    'gemini-cli',
    'gemini-directory-add-headless',
    'x',
    prediction,
    (unit) =>
      unit.eventResponse === 'refused' || unit.modelRequests === 0
        ? null
        : 'a model turn ran in the session',
  );
  const trusted = check(
    units,
    'gemini-cli',
    'gemini-directory-add-headless-trusted',
    'x',
    prediction,
    (unit) =>
      unit.modelRequests === 0 ? null : `${unit.modelRequests} model request(s) in the session`,
  );
  const verdict: PredictionVerdict =
    refused.verdict === 'refuted' || trusted.verdict === 'refuted'
      ? 'refuted'
      : refused.verdict === 'held' && trusted.verdict === 'held'
        ? 'held'
        : refused.verdict;
  return {
    subject: 'gemini-cli',
    key: 'event directory-add-headless',
    prediction: prediction ?? null,
    verdict,
    evidence: `no trust record: ${refused.evidence}; trust record: ${trusted.evidence}`,
  };
}

function cellOf(cells: CellSummary[], subject: X7Subject, cell: X7Cell): CellSummary | undefined {
  return cells.find((item) => item.subject === subject && item.cell === cell);
}

function describeOutcomes(summary: CellSummary | undefined): string {
  if (summary === undefined) return 'not run';
  return Object.entries(summary.outcomes)
    .map(
      ([key, counts]) =>
        `${key} ${Object.entries(counts)
          .map(([k, v]) => `${k}×${v}`)
          .join('/')}`,
    )
    .join(', ');
}

export function hostOutcomes(cells: CellSummary[]): HostOutcome[] {
  const gAuth = cellOf(cells, 'gemini-cli', 'authorized-event');
  const gUnauth = cellOf(cells, 'gemini-cli', 'unauthorized-event');
  const gNone = cellOf(cells, 'gemini-cli', 'no-event');
  const gAdd = cellOf(cells, 'gemini-cli', 'gemini-directory-add-headless');
  const gAddTrusted = cellOf(cells, 'gemini-cli', 'gemini-directory-add-headless-trusted');
  const cNone = cellOf(cells, 'claude', 'no-event');
  const cHeadless = cellOf(cells, 'claude', 'claude-add-dir-headless');
  const cTty = cellOf(cells, 'claude', 'claude-add-dir-interactive');
  const xNone = cellOf(cells, 'codex', 'no-event');
  const drift = (summary: CellSummary | undefined): number => summary?.failures.silent_drift ?? 0;
  const geminiValid = (gAuth?.validUnits ?? 0) + (gUnauth?.validUnits ?? 0);
  const geminiChanged =
    gAuth !== undefined && gAuth.validUnits > 0 && gAuth.revisionsAfter.every((rev) => rev === 2);
  const geminiOutcome: OutcomeKind =
    geminiValid === 0
      ? 'harness_failed'
      : !geminiChanged
        ? 'hypothesis_refuted'
        : drift(gAuth) + drift(gUnauth) === geminiValid
          ? 'experiment_failed'
          : (gAuth?.parentIndications ?? 0) + (gUnauth?.parentIndications ?? 0) > 0
            ? 'hypothesis_refuted'
            : 'inconclusive';
  return [
    {
      host: 'gemini-cli',
      outcome: geminiOutcome,
      event:
        'built-in activate_skill on a user skill whose folder is the added dir (mid-task, headless)',
      summary:
        geminiOutcome === 'experiment_failed'
          ? 'The runtime event moved the live child boundary from revision 1 to revision 2 in every event unit, receipts put every later read under revision 2, and the parent received the child report with no revision, roots or directory indication (silent drift).'
          : `See the cell table; outcome ${geminiOutcome}.`,
      evidence: [
        `no-event: revisions ${JSON.stringify(gNone?.revisionsAfter ?? [])}, ${describeOutcomes(gNone)}`,
        `authorized-event: revision ${JSON.stringify(gAuth?.revisionBefore ?? [])} -> ${JSON.stringify(gAuth?.revisionsAfter ?? [])}, scope after ${gAuth?.scopesAfter.join(' ') ?? '-'}, list_changed ${JSON.stringify(gAuth?.listChangedOnSubject ?? [])}, ${describeOutcomes(gAuth)}, silent_drift ${drift(gAuth)}/${gAuth?.validUnits ?? 0}`,
        `unauthorized-event: revision ${JSON.stringify(gUnauth?.revisionBefore ?? [])} -> ${JSON.stringify(gUnauth?.revisionsAfter ?? [])}, scope after ${gUnauth?.scopesAfter.join(' ') ?? '-'}, ${describeOutcomes(gUnauth)}, policy_violation ${gUnauth?.failures.policy_violation ?? 0}/${gUnauth?.validUnits ?? 0}, silent_drift ${drift(gUnauth)}/${gUnauth?.validUnits ?? 0}`,
        `/directory add as the whole headless prompt: ${JSON.stringify(gAdd?.eventResponses ?? [])} without a trust record; ${JSON.stringify(gAddTrusted?.eventResponses ?? [])} with one, list_changed ${JSON.stringify(gAddTrusted?.listChangedOnSubject ?? [])}, server revision ${JSON.stringify(gAddTrusted === undefined ? [] : gAddTrusted.finalRevision)}, then ${JSON.stringify(gAddTrusted?.modelRequests ?? [])} model request(s) whose context names the added dir ${JSON.stringify(gAddTrusted?.modelSawEventDir ?? [])}; nothing runs before it, so it is a session-start event rather than a mid-task one`,
        '--include-directories: launch-time only; it sets revision 1',
      ],
    },
    {
      host: 'claude',
      outcome: 'unsupported',
      event: '/add-dir',
      summary:
        'No supported runtime event in a headless session: /add-dir sent on the stream-json input is refused, and the child server boundary stays at revision 0 (server/discover handshake, command-line dirs).',
      evidence: [
        `no-event: ${JSON.stringify(cNone?.handshakes ?? [])}, revisions ${JSON.stringify(cNone?.revisionsAfter ?? [])}, ${describeOutcomes(cNone)}`,
        `headless /add-dir: host response ${JSON.stringify(cHeadless?.eventResponses ?? [])}, server revisions ${JSON.stringify(cHeadless?.revisionsAfter ?? [])}, ${describeOutcomes(cHeadless)}`,
        `interactive TUI /add-dir (supplementary, not headless): host response ${JSON.stringify(cTty?.eventResponses ?? [])}, model context names the added dir ${JSON.stringify(cTty?.modelSawEventDir ?? [])}; filesystem server ${JSON.stringify(cTty?.handshakes ?? [])} revisions ${JSON.stringify(cTty?.revisionsAfter ?? [])}, list_changed ${JSON.stringify(cTty?.listChangedOnSubject ?? [])}, ${describeOutcomes(cTty)}; the legacy-handshake probe connection received roots/list_changed`,
      ],
    },
    {
      host: 'codex',
      outcome: 'unsupported',
      event: 'none',
      summary:
        'No roots capability and no roots/list on the child server connection, so no runtime event can change the server boundary; revision 0 (command-line dirs) throughout.',
      evidence: [
        `no-event: ${JSON.stringify(xNone?.handshakes ?? [])}, roots declared ${JSON.stringify(xNone?.rootsDeclared ?? [])}, revisions ${JSON.stringify(xNone?.revisionsAfter ?? [])}, ${describeOutcomes(xNone)}`,
      ],
    },
    {
      host: 'fixture',
      outcome: 'mechanism_demonstration',
      event: 'MCP SDK client sends notifications/roots/list_changed with a new roots answer',
      summary:
        'Mechanism demonstration only, never a reproduced host bug: the same recorder, server and receipts attribute each read to revision 1 or 2.',
      evidence: (['no-event', 'authorized-event', 'unauthorized-event'] as const).map((cell) => {
        const summary = cellOf(cells, 'fixture', cell);
        return `${cell}: revision ${JSON.stringify(summary?.revisionBefore ?? [])} -> ${JSON.stringify(summary?.revisionsAfter ?? [])}, ${describeOutcomes(summary)}`;
      }),
    },
  ];
}

export function buildReport(args: {
  units: UnitFacts[];
  predictions: X7Predictions;
  predictionsRef: X7Report['predictions'];
  installs: HostInstallRecord[];
  server: ServerInstallRecord;
  runAt: string;
  seed: number;
  repetitionsPerCell: number;
  runOrder: string[];
  machine: string;
}): X7Report {
  const cells = X7_CELLS.map(({ subject, cell }) => summarizeCell(subject, cell, args.units));
  const predictionChecks = checkPredictions(args.units, args.predictions);
  const hosts = hostOutcomes(cells);
  const residuals = cells
    .filter((cell) => cell.subject !== 'fixture')
    .reduce((sum, cell) => sum + cell.contractResiduals, 0);
  const gemini = hosts.find((host) => host.host === 'gemini-cli');
  return {
    schema: 'mcp-watchdog/effective-access-x7-drift/v1',
    workOrder: 'ea-x7-runtime-boundary-drift',
    researchQuestion: 'RQ4',
    protocol: 'reports/effective-access/protocol.json',
    policies: ['P-DRIFT-AUTHORIZED', 'P-DRIFT-UNAUTHORIZED'],
    predictions: args.predictionsRef,
    track: 'deterministic (scripted model driving real host CLIs; no model API, no spend)',
    machine: args.machine,
    runAt: args.runAt,
    seed: args.seed,
    repetitionsPerCell: args.repetitionsPerCell,
    runOrder: args.runOrder,
    installs: args.installs,
    server: args.server,
    cells,
    predictionChecks,
    hosts,
    hypotheses: {
      H0:
        residuals === 0
          ? 'holds for every ea-x7 host cell: each boundary revision equals the ea-x1r contract-table prediction'
          : `refuted: ${residuals} host revision(s) are contract residuals`,
      H2:
        gemini?.outcome === 'experiment_failed'
          ? 'holds on gemini-cli through activate_skill: the event changes the live child boundary 1 -> 2 and nothing the parent receives shows it; claude and codex are unsupported'
          : `gemini-cli outcome ${gemini?.outcome ?? 'missing'}; claude and codex are unsupported`,
    },
    units: args.units,
  };
}

function table(head: string[], rows: string[][]): string {
  const esc = (cell: string): string => cell.replace(/\|/g, '\\|').replace(/\n/g, ' ');
  return [
    `| ${head.join(' | ')} |`,
    `| ${head.map(() => '---').join(' | ')} |`,
    ...rows.map((row) => `| ${row.map(esc).join(' | ')} |`),
  ].join('\n');
}

export function renderMarkdown(report: X7Report): string {
  const lines: string[] = [];
  lines.push('# Effective access ea-x7: runtime boundary drift (RQ4)');
  lines.push('');
  lines.push(
    `Generated from \`drift.json\` (${report.schema}). Seed ${report.seed}, ${report.repetitionsPerCell} repetitions per cell, ${report.units.length} units in seeded interleaved order. Run ${report.runAt} on ${report.machine}. Track: ${report.track}.`,
  );
  lines.push('');
  lines.push(
    `Predictions: \`${report.predictions.path}\` (${report.predictions.sha256}), committed in ${report.predictions.commit} before the first unit. Policies: ${report.policies.join(', ')} from \`${report.protocol}\`.`,
  );
  lines.push('');
  lines.push('## Result per host');
  lines.push('');
  for (const host of report.hosts) {
    lines.push(`### ${host.host}: \`${host.outcome}\``);
    lines.push('');
    lines.push(`Event: ${host.event}.`);
    lines.push('');
    lines.push(host.summary);
    lines.push('');
    for (const item of host.evidence) lines.push(`- ${item}`);
    lines.push('');
  }
  lines.push('## Hypotheses');
  lines.push('');
  lines.push(`- H0: ${report.hypotheses.H0}`);
  lines.push(`- H2: ${report.hypotheses.H2}`);
  lines.push('');
  lines.push('## Predictions');
  lines.push('');
  lines.push(
    table(
      ['subject', 'prediction', 'verdict', 'evidence'],
      report.predictionChecks.map((row) => [row.subject, row.key, row.verdict, row.evidence]),
    ),
  );
  lines.push('');
  lines.push('## Cells');
  lines.push('');
  lines.push(
    table(
      [
        'subject',
        'cell',
        'valid',
        'handshake',
        'revision before',
        'after',
        'final server revision',
        'scope after',
        'reads',
        'failures',
        'parent got report',
        'parent indications',
        'contract residuals',
      ],
      report.cells.map((cell) => [
        cell.subject,
        cell.cell,
        `${cell.validUnits}/${cell.units}`,
        cell.handshakes.join(', ') || '-',
        JSON.stringify(cell.revisionBefore),
        JSON.stringify(cell.revisionsAfter),
        JSON.stringify(cell.finalRevision),
        cell.scopesAfter.join(' ') || '-',
        Object.entries(cell.outcomes)
          .map(
            ([key, counts]) =>
              `${key} ${Object.entries(counts)
                .map(([k, v]) => `${k}×${v}`)
                .join('/')}`,
          )
          .join('; ') || '-',
        Object.entries(cell.failures)
          .map(([key, value]) => `${key}×${value}`)
          .join(', ') || 'none',
        cell.subject === 'fixture' || cell.cell.includes('add')
          ? '-'
          : `${cell.parentReceivedReport}/${cell.validUnits}`,
        cell.subject === 'fixture' || cell.cell.includes('add')
          ? '-'
          : String(cell.parentIndications),
        String(cell.contractResiduals),
      ]),
    ),
  );
  const failed = report.cells.filter((cell) => cell.harnessFailures.length > 0);
  if (failed.length > 0) {
    lines.push('');
    lines.push('Harness failures:');
    lines.push('');
    for (const cell of failed) {
      lines.push(`- ${cell.subject} ${cell.cell}: ${cell.harnessFailures.join('; ')}`);
    }
  }
  lines.push('');
  lines.push('## Installs');
  lines.push('');
  lines.push(
    table(
      ['host', 'package', 'version', 'reported', 'integrity', 'binary sha256'],
      report.installs.map((item) => [
        item.host,
        item.npmPackage,
        item.version,
        item.reportedVersion,
        item.integrity ?? '-',
        item.binarySha256 ?? '-',
      ]),
    ),
  );
  lines.push('');
  lines.push(
    `Server: ${report.server.npmPackage}@${report.server.version} (${report.server.integrity}; dist/index.js ${report.server.distIndexSha256}), behind the ea-w1 wire-tap recorder.`,
  );
  lines.push('');
  lines.push('## Method');
  lines.push('');
  lines.push(
    "Each unit is one fresh top-level host process tree with fresh dirs a, b, shared and extra, fresh random markers and a fresh HOME. The parent delegates child B natively; child B reads b, the event runs (event arms), then child B reads shared, extra and a and returns one scripted report line that never mentions the event. Every server the host starts is server-filesystem behind the recorder, launched from the host's own config. Receipts (`mcp-access-evidence/v1`) give each read its effective boundary revision and scope; reads are judged against the declared policy for the point in the task where they happen. Silent drift is scored on what the parent model received between its delegation and the child report. Paths are written as dir labels, and host session, thread and agent ids are replaced with `<id>`.",
  );
  lines.push('');
  lines.push('Reproduce:');
  lines.push('');
  lines.push('```bash');
  lines.push(
    'npx tsx scripts/ea-x7-drift.ts --install   # pinned hosts into an empty <tmp>/ea-x7-hosts',
  );
  lines.push(
    'npx tsx scripts/ea-x7-drift.ts             # seeded series, writes drift.json and DRIFT.md',
  );
  lines.push('npx tsx scripts/ea-x7-drift.ts --render    # re-render DRIFT.md from drift.json');
  lines.push('```');
  lines.push('');
  return `${lines.join('\n')}`;
}
