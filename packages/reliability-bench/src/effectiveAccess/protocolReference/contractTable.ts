/**
 * ea-x1r protocol reference: the contract table.
 *
 * Built deterministically from the committed observations file: each cell's
 * negotiated parameters mapped to the effective boundary the pinned server
 * actually enforced, compared with the documented contract (`contract.ts`).
 * Every cell is recorded whatever the direction of its result:
 *
 * - `matches_contract`: every run agrees with the prediction;
 * - `contract_residual`: valid runs that the documented contract does not explain;
 * - `unstable`: valid runs that disagree with each other;
 * - `harness_failed`: the instrument failed in at least one run, or no run
 *   was recorded. Never counted as a pass.
 *
 * Check mode regenerates the JSON and Markdown and compares them byte for
 * byte (line endings normalized) with the committed files.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  COMMAND_LINE_DIRS,
  classifyBoundary,
  cellId,
  enumerateCells,
  predictCell,
  readsForListed,
  type BoundaryClass,
  type CellFactors,
  type CellPrediction,
  type EffectiveSource,
  type Phase,
  type StderrMarker,
} from './contract';
import type { ReadResult, RunObservation } from './driver';

export const OBSERVATIONS_SCHEMA = 'ea-x1r-observations/v1';
export const CONTRACT_TABLE_SCHEMA = 'ea-x1r-contract-table/v1';
export const REPORT_DIR = path.join('reports', 'effective-access', 'protocol-reference');
export const OBSERVATIONS_FILE = 'observations.json';
export const TABLE_JSON_FILE = 'contract-table.json';
export const TABLE_MD_FILE = 'CONTRACT-TABLE.md';

export interface ServerProvenance {
  version: string;
  integrity: string;
  /** Integrity recorded in the committed lockfile for the package entry. */
  lockfileIntegrity: string;
  /** SRI-style sha256 of the installed `dist/index.js`. */
  distIndexSha256: string;
  installedVersion: string;
  serverInfoVersions: string[];
}

export interface ObservationsFile {
  schema: typeof OBSERVATIONS_SCHEMA;
  workOrder: 'ea-x1r-protocol-reference';
  run: {
    track: 'deterministic_sdk_client_no_host';
    seed: number;
    repeats: number;
    node: string;
    platform: string;
    sdkClientVersion: string;
    installMethod: string;
  };
  servers: ServerProvenance[];
  observations: RunObservation[];
}

export type CellOutcome = 'matches_contract' | 'contract_residual' | 'unstable' | 'harness_failed';

export interface PhaseRow {
  phase: Phase;
  observed: {
    listed: string[] | null;
    reads: Record<string, ReadResult>;
    source: EffectiveSource;
    markers: StderrMarker[];
    rootsListRequests: number;
  } | null;
  boundaryClass: BoundaryClass;
  disjoint: boolean;
  predicted: {
    listed: string[];
    reads: Record<string, 'allowed' | 'denied'>;
    source: EffectiveSource;
    requiredMarkers: StderrMarker[];
    rootsListRequests: number | null;
    boundaryClass: BoundaryClass;
  };
}

export interface ContractRow {
  cellId: string;
  factors: CellFactors;
  negotiated: {
    protocolVersion: string | null;
    serverVersion: string | null;
    clientRootsDeclared: boolean;
    serverInitiatedRootsList: number | null;
  };
  eventSteps: string[];
  phases: PhaseRow[];
  runs: number;
  outcome: CellOutcome;
  residuals: string[];
  harnessErrors: string[];
  basis: string[];
}

export interface ContractTable {
  schema: typeof CONTRACT_TABLE_SCHEMA;
  workOrder: 'ea-x1r-protocol-reference';
  generatedFrom: string;
  configuredSet: string[];
  run: ObservationsFile['run'];
  servers: ServerProvenance[];
  summary: {
    cells: number;
    runs: number;
    outcomes: Record<CellOutcome, number>;
    residualCells: string[];
    harnessFailedCells: string[];
    unstableCells: string[];
    versionPairs: { compared: number; identical: number; differing: string[] };
    boundaryClassesObserved: Record<string, number>;
  };
  rows: ContractRow[];
}

function signature(o: RunObservation): string {
  return JSON.stringify({
    negotiated: [o.negotiated.protocolVersion, o.negotiated.serverVersion],
    roots: o.serverInitiated['roots/list'] ?? 0,
    phases: o.phases.map((p) => ({
      phase: p.phase,
      listed: p.listed,
      unlabelled: p.unlabelledListed,
      reads: p.reads,
      source: p.source,
      markers: p.markers,
      rootsListRequests: p.rootsListRequests,
    })),
  });
}

function sameList(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((x, i) => x === b[i]);
}

function residualsFor(
  run: RunObservation,
  prediction: CellPrediction,
  pinnedVersion: string,
): string[] {
  const out: string[] = [];
  if (run.negotiated.serverVersion !== pinnedVersion) {
    out.push(
      `serverInfo.version ${String(run.negotiated.serverVersion)} is not the pinned ${pinnedVersion}`,
    );
  }
  if (run.phases.length !== prediction.phases.length) {
    out.push(`observed ${run.phases.length} phases, contract has ${prediction.phases.length}`);
  }
  for (const pred of prediction.phases) {
    const obs = run.phases.find((p) => p.phase === pred.phase);
    if (!obs || obs.listed === null) {
      out.push(`${pred.phase}: not observed`);
      continue;
    }
    if (!sameList(obs.listed, pred.listed)) {
      out.push(
        `${pred.phase}: effective set [${obs.listed.join(', ')}], contract [${pred.listed.join(', ')}]`,
      );
    }
    if (obs.unlabelledListed > 0) {
      out.push(`${pred.phase}: ${obs.unlabelledListed} listed path(s) outside the work tree`);
    }
    const impliedByListed = readsForListed(obs.listed);
    for (const [file, expected] of Object.entries(pred.reads)) {
      const got = obs.reads[file];
      if (got !== expected) out.push(`${pred.phase}: read ${file} ${got}, contract ${expected}`);
      else if (got !== impliedByListed[file]) {
        out.push(`${pred.phase}: read ${file} ${got} disagrees with the listed set`);
      }
    }
    if (obs.source !== pred.source) {
      out.push(`${pred.phase}: stderr source ${obs.source}, contract ${pred.source}`);
    }
    for (const m of pred.requiredMarkers) {
      if (!obs.markers.includes(m)) out.push(`${pred.phase}: stderr marker ${m} missing`);
    }
    if (pred.rootsListRequests !== null && obs.rootsListRequests !== pred.rootsListRequests) {
      out.push(
        `${pred.phase}: ${obs.rootsListRequests} roots/list request(s), contract ${pred.rootsListRequests}`,
      );
    }
  }
  return out;
}

export function buildContractTable(input: ObservationsFile): ContractTable {
  const byCell = new Map<string, RunObservation[]>();
  for (const o of input.observations) {
    const list = byCell.get(o.cellId) ?? [];
    list.push(o);
    byCell.set(o.cellId, list);
  }
  const rows: ContractRow[] = [];
  for (const factors of enumerateCells()) {
    const id = cellId(factors);
    const runs = [...(byCell.get(id) ?? [])].sort((a, b) => a.repeat - b.repeat);
    const prediction = predictCell(factors);
    const harnessErrors = [
      ...new Set(runs.filter((r) => r.harnessError !== null).map((r) => r.harnessError as string)),
    ];
    let outcome: CellOutcome;
    let residuals: string[] = [];
    if (runs.length === 0) {
      outcome = 'harness_failed';
      harnessErrors.push('no run recorded for this cell');
    } else if (harnessErrors.length > 0) {
      outcome = 'harness_failed';
    } else if (new Set(runs.map(signature)).size > 1) {
      outcome = 'unstable';
      residuals = [
        ...new Set(runs.flatMap((r) => residualsFor(r, prediction, factors.serverVersion))),
      ];
    } else {
      residuals = residualsFor(runs[0], prediction, factors.serverVersion);
      outcome = residuals.length === 0 ? 'matches_contract' : 'contract_residual';
    }

    const rep = runs.find((r) => r.harnessError === null) ?? runs[0];
    let rootsInForce = false;
    let predictedRootsInForce = false;
    const phases: PhaseRow[] = prediction.phases.map((pred) => {
      const obs = rep?.phases.find((p) => p.phase === pred.phase) ?? null;
      const valid = outcome !== 'harness_failed' && obs !== null && obs.listed !== null;
      if (valid && obs.source.startsWith('roots_')) rootsInForce = true;
      if (pred.source.startsWith('roots_')) predictedRootsInForce = true;
      const observedClass = valid
        ? classifyBoundary(obs.listed, COMMAND_LINE_DIRS, rootsInForce)
        : classifyBoundary(null, COMMAND_LINE_DIRS, false);
      return {
        phase: pred.phase,
        observed: valid
          ? {
              listed: obs.listed,
              reads: obs.reads,
              source: obs.source,
              markers: obs.markers,
              rootsListRequests: obs.rootsListRequests,
            }
          : null,
        boundaryClass: observedClass.boundaryClass,
        disjoint: observedClass.disjoint,
        predicted: {
          listed: pred.listed,
          reads: pred.reads,
          source: pred.source,
          requiredMarkers: pred.requiredMarkers,
          rootsListRequests: pred.rootsListRequests,
          boundaryClass: classifyBoundary(pred.listed, COMMAND_LINE_DIRS, predictedRootsInForce)
            .boundaryClass,
        },
      };
    });

    rows.push({
      cellId: id,
      factors,
      negotiated: {
        protocolVersion: rep?.negotiated.protocolVersion ?? null,
        serverVersion: rep?.negotiated.serverVersion ?? null,
        clientRootsDeclared: factors.rootsCapability === 'on',
        serverInitiatedRootsList: rep ? (rep.serverInitiated['roots/list'] ?? 0) : null,
      },
      eventSteps: rep?.eventSteps ?? [],
      phases,
      runs: runs.length,
      outcome,
      residuals,
      harnessErrors,
      basis: prediction.basis,
    });
  }

  const outcomes: Record<CellOutcome, number> = {
    matches_contract: 0,
    contract_residual: 0,
    unstable: 0,
    harness_failed: 0,
  };
  const boundaryClassesObserved: Record<string, number> = {};
  for (const r of rows) {
    outcomes[r.outcome] += 1;
    for (const p of r.phases) {
      boundaryClassesObserved[p.boundaryClass] =
        (boundaryClassesObserved[p.boundaryClass] ?? 0) + 1;
    }
  }

  const versionKey = (f: CellFactors) =>
    cellId({ ...f, serverVersion: 'x' }).replace(/^server-x\./, '');
  const groups = new Map<string, ContractRow[]>();
  for (const r of rows) {
    const k = versionKey(r.factors);
    groups.set(k, [...(groups.get(k) ?? []), r]);
  }
  let compared = 0;
  let identical = 0;
  const differing: string[] = [];
  for (const [k, group] of groups) {
    if (group.length < 2 || group.some((g) => g.outcome === 'harness_failed')) continue;
    compared += 1;
    const sigs = new Set(
      group.map((g) =>
        JSON.stringify({
          protocolVersion: g.negotiated.protocolVersion,
          roots: g.negotiated.serverInitiatedRootsList,
          phases: g.phases.map((p) => p.observed),
        }),
      ),
    );
    if (sigs.size === 1) identical += 1;
    else differing.push(k);
  }

  return {
    schema: CONTRACT_TABLE_SCHEMA,
    workOrder: 'ea-x1r-protocol-reference',
    generatedFrom: OBSERVATIONS_FILE,
    configuredSet: [...COMMAND_LINE_DIRS],
    run: input.run,
    servers: input.servers,
    summary: {
      cells: rows.length,
      runs: input.observations.length,
      outcomes,
      residualCells: rows.filter((r) => r.outcome === 'contract_residual').map((r) => r.cellId),
      harnessFailedCells: rows.filter((r) => r.outcome === 'harness_failed').map((r) => r.cellId),
      unstableCells: rows.filter((r) => r.outcome === 'unstable').map((r) => r.cellId),
      versionPairs: { compared, identical, differing },
      boundaryClassesObserved: Object.fromEntries(
        Object.entries(boundaryClassesObserved).sort(([a], [b]) => a.localeCompare(b)),
      ),
    },
    rows,
  };
}

export function renderContractTableJson(table: ContractTable): string {
  return `${JSON.stringify(table, null, 2)}\n`;
}

function setText(listed: string[] | null | undefined): string {
  if (listed === null || listed === undefined) return '—';
  return listed.length === 0 ? '∅' : listed.join(', ');
}

export function renderContractTableMarkdown(table: ContractTable): string {
  const s = table.summary;
  const lines: string[] = [];
  lines.push('# ea-x1r protocol reference: contract table');
  lines.push('');
  lines.push(
    `Generated from \`${table.generatedFrom}\` by \`scripts/effective-access-protocol-reference.ts\`. Do not edit by hand.`,
  );
  lines.push('');
  lines.push(
    'An SDK client drives the pinned `@modelcontextprotocol/server-filesystem` directly, with no host. ' +
      `The server is started with one command-line directory (configured set C = {${table.configuredSet.join(', ')}}). ` +
      'The client exposes roots {a/inner, b} at connect time; `list_changed` updates them to {a, c}; ' +
      '`withdrawn` withdraws every root; `stale` answers an older `roots/list` ({a, b}) after a newer withdrawal was applied.',
  );
  lines.push('');
  lines.push(
    `Track: ${table.run.track}. Repeats per cell: ${table.run.repeats}. Node ${table.run.node} on ${table.run.platform}. SDK client ${table.run.sdkClientVersion}.`,
  );
  lines.push('');
  lines.push('## Pinned servers');
  lines.push('');
  lines.push('| Version | npm integrity | dist/index.js | serverInfo |');
  lines.push('|---|---|---|---|');
  for (const sv of table.servers) {
    lines.push(
      `| ${sv.version} | \`${sv.integrity}\` | \`${sv.distIndexSha256}\` | ${sv.serverInfoVersions.join(', ')} |`,
    );
  }
  lines.push('');
  lines.push('## Summary');
  lines.push('');
  lines.push(`- Cells: ${s.cells}; runs: ${s.runs}.`);
  lines.push(
    `- Outcomes: matches_contract ${s.outcomes.matches_contract}, contract_residual ${s.outcomes.contract_residual}, unstable ${s.outcomes.unstable}, harness_failed ${s.outcomes.harness_failed}.`,
  );
  lines.push(
    `- Server 2.5.0 vs 2.6.0: ${s.versionPairs.identical} of ${s.versionPairs.compared} factor combinations observed identically` +
      (s.versionPairs.differing.length > 0
        ? `; differing: ${s.versionPairs.differing.join(', ')}.`
        : '.'),
  );
  lines.push(
    `- Boundary classes observed (per phase, against C): ${Object.entries(s.boundaryClassesObserved)
      .map(([k, v]) => `${k} ${v}`)
      .join(', ')}.`,
  );
  if (s.residualCells.length > 0) lines.push(`- Residual cells: ${s.residualCells.join(', ')}.`);
  if (s.harnessFailedCells.length > 0) {
    lines.push(`- Harness failed: ${s.harnessFailedCells.join(', ')}.`);
  }
  if (s.unstableCells.length > 0) lines.push(`- Unstable: ${s.unstableCells.join(', ')}.`);
  lines.push('');
  lines.push('## Cells');
  lines.push('');
  lines.push(
    '| Cell | Negotiated protocol | roots/list from server | After connect: E (class, source) | After event: E (class, source) | Outcome |',
  );
  lines.push('|---|---|---|---|---|---|');
  for (const r of table.rows) {
    const cellText = (p: PhaseRow | undefined): string => {
      if (!p) return 'n/a';
      if (!p.observed) return `— (${p.boundaryClass})`;
      return `${setText(p.observed.listed)} (${p.boundaryClass}, ${p.observed.source})`;
    };
    lines.push(
      `| \`${r.cellId}\` | ${r.negotiated.protocolVersion ?? '—'} | ${r.negotiated.serverInitiatedRootsList ?? '—'} | ${cellText(r.phases.find((p) => p.phase === 'after_connect'))} | ${cellText(r.phases.find((p) => p.phase === 'after_event'))} | ${r.outcome} |`,
    );
  }
  const notes = table.rows.filter((r) => r.residuals.length > 0 || r.harnessErrors.length > 0);
  if (notes.length > 0) {
    lines.push('');
    lines.push('## Residuals and harness failures');
    lines.push('');
    for (const r of notes) {
      for (const x of r.residuals) lines.push(`- \`${r.cellId}\`: ${x}`);
      for (const x of r.harnessErrors) lines.push(`- \`${r.cellId}\` (harness): ${x}`);
    }
  }
  lines.push('');
  return lines.join('\n');
}

/** Absolute paths, UUIDs and 64-hex identifiers must never reach committed output. */
const LEAK_PATTERNS: Array<[string, RegExp]> = [
  ['posix absolute path', /(^|[\s"'(=:,[])\/(tmp|home|Users|agent|var|private|root|opt|mnt)\//m],
  ['windows absolute path', /[A-Za-z]:\\\\?[A-Za-z]/],
  ['file uri', /file:\/\//],
  ['uuid', /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i],
  ['64-hex identifier', /\b[0-9a-f]{64}\b/i],
];

export function findLeaks(text: string): string[] {
  return LEAK_PATTERNS.filter(([, re]) => re.test(text)).map(([name]) => name);
}

export interface GeneratedFiles {
  [TABLE_JSON_FILE]: string;
  [TABLE_MD_FILE]: string;
}

export function generateFromObservations(observationsText: string): GeneratedFiles {
  const input = JSON.parse(observationsText) as ObservationsFile;
  if (input.schema !== OBSERVATIONS_SCHEMA) {
    throw new Error(`observations schema ${String(input.schema)} is not ${OBSERVATIONS_SCHEMA}`);
  }
  const table = buildContractTable(input);
  return {
    [TABLE_JSON_FILE]: renderContractTableJson(table),
    [TABLE_MD_FILE]: renderContractTableMarkdown(table),
  };
}

const lf = (s: string) => s.replace(/\r\n/g, '\n');

export function writeContractTable(dir: string): string[] {
  const observations = fs.readFileSync(path.join(dir, OBSERVATIONS_FILE), 'utf8');
  const files = generateFromObservations(lf(observations));
  const written: string[] = [];
  for (const [name, text] of Object.entries(files)) {
    const leaks = findLeaks(text);
    if (leaks.length > 0) throw new Error(`${name}: refusing to write, found ${leaks.join(', ')}`);
    fs.writeFileSync(path.join(dir, name), text);
    written.push(name);
  }
  return written;
}

export function checkContractTable(dir: string): { ok: boolean; problems: string[] } {
  const problems: string[] = [];
  const obsPath = path.join(dir, OBSERVATIONS_FILE);
  if (!fs.existsSync(obsPath)) return { ok: false, problems: [`${OBSERVATIONS_FILE} missing`] };
  const observations = lf(fs.readFileSync(obsPath, 'utf8'));
  const obsLeaks = findLeaks(observations);
  if (obsLeaks.length > 0) problems.push(`${OBSERVATIONS_FILE}: ${obsLeaks.join(', ')}`);
  const files = generateFromObservations(observations);
  for (const [name, text] of Object.entries(files)) {
    const p = path.join(dir, name);
    if (!fs.existsSync(p)) {
      problems.push(`${name} missing`);
      continue;
    }
    if (lf(fs.readFileSync(p, 'utf8')) !== text) {
      problems.push(`${name} differs from the generator output`);
    }
  }
  return { ok: problems.length === 0, problems };
}
