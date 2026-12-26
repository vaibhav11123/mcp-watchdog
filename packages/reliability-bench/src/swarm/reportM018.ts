/**
 * M018 report generator. Importable without the vscode module.
 *
 * Builds the markdown report, summary, figures, views, and witness files
 * from files that have already passed `swarm:verify` and the Station 3
 * recompute. Claim statuses are taken from the recomputed ledger as stated;
 * nothing is promoted. Every cited run id must be in the verified ledger.
 * Output is deterministic, so `--check` regenerates and compares bytes.
 */

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  APPENDIX_NOTE,
  APPENDIX_WORK_ORDER,
  claimReading,
  isAcyclicRun,
  isAppendixClaim,
  MINIMIZATION_SCOPE,
  REPRODUCTION_NOTE,
  reproductionHeadline,
  UNTESTED,
} from './claimReadings';
import { isMachineIdentity, type MachineIdentity } from './machineIdentity';
import { assertWitness } from './packet';
import { checkStation3, parseReviewRows, REVIEW_REL, type ReviewFinding } from './station3Verify';
import { verifySwarm, type VerifyInput } from './verify';

export const M018_GENERATOR = 'swarm-m018';
export const RESULTS_REL = 'docs/engineering/swarm-study/RESULTS.md';
export const SUMMARY_REL = 'reports/swarm-study/summary.json';
export const FIGURES_REL = 'reports/swarm-study/figures';
export const VIEWS_REL = 'reports/swarm-study/views';
export const WITNESSES_REL = 'reports/swarm-study/witnesses';
export const LEAK_WITNESS_REL = `${WITNESSES_REL}/gemini-cli-filesystem-private-leak.json`;

export const HISTORICAL_NOTICE = {
  title: 'Historical investigation record',
  body: 'Swarm Observatory, December 2026. These are the results of a completed investigation, not current MCP Watchdog product claims. The follow-up work is Effective Access Diagnostics.',
} as const;
const OUTPUT_DIRS = [FIGURES_REL, VIEWS_REL, WITNESSES_REL];

const CLAIMS_REL = 'reports/swarm-study/claims-recomputed.json';
const STATION_REL = 'reports/swarm-study/station3-verify.json';
const LEDGER_REL = 'reports/swarm-study/ledger.json';
const CURVES_REL = 'reports/swarm-study/curves.json';
const RUNS_REL = 'reproductions/swarm-study/station3/runs';
const SAME_MACHINE_RERUN_REL =
  'reproductions/swarm-study/station3/rerun-gemini-cli-same-machine.json';
const M014_WITNESS_REL = 'reproductions/swarm-study/witnesses/minimized-schedule.json';
const REPLAY_REL = 'reports/swarm-study/replay.json';
const HOSTS = ['claude', 'codex', 'gemini-cli'] as const;
const SURFACES = [
  'browser',
  'memory',
  'filesystem',
  'sharedAppState',
  'statefulConnections',
] as const;
const RUN_ID_TOKEN = /^(?:m0\d\d|inva|invb|invc|station3-rerun)-[a-z0-9]+(?:-[a-z0-9]+)*$/;

type Json = Record<string, unknown>;

function isRecord(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function rec(value: unknown): Json {
  return isRecord(value) ? value : {};
}

function arr(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function num(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

/** Reads inputs once and records each file's sha256 for provenance. */
class Inputs {
  readonly hashes = new Map<string, string>();

  constructor(private readonly repoRoot: string) {}

  text(rel: string): string {
    const abs = path.join(this.repoRoot, rel);
    if (!fs.existsSync(abs)) {
      throw new Error(`missing verified input ${rel}`);
    }
    const raw = fs.readFileSync(abs, 'utf8');
    this.hashes.set(rel, sha256(raw));
    return raw;
  }

  json(rel: string): Json {
    const parsed = JSON.parse(this.text(rel)) as unknown;
    if (!isRecord(parsed)) {
      throw new Error(`${rel} must be an object`);
    }
    return parsed;
  }
}

export interface VerifiedRun {
  runId: string;
  workOrder: string;
  host: string;
  kind: string;
  label: string;
  verdict: string;
  reason: string;
  sourcePath: string;
  machineIdentity: 'proven' | 'unproven';
  identity: MachineIdentity | null;
}

class Citations {
  readonly cited = new Set<string>();

  constructor(readonly runs: Map<string, VerifiedRun>) {}

  run(runId: string): VerifiedRun {
    const row = this.runs.get(runId);
    if (row === undefined) {
      throw new Error(`cited run ${runId} is not a verified run`);
    }
    this.cited.add(runId);
    return row;
  }

  ids(runIds: readonly string[]): string[] {
    runIds.forEach((runId) => this.run(runId));
    return [...runIds];
  }

  find(workOrder: string, host: string): VerifiedRun {
    const match = [...this.runs.values()].find(
      (row) => row.workOrder === workOrder && row.host === host,
    );
    if (match === undefined) {
      throw new Error(`no verified ${workOrder} run for ${host}`);
    }
    return this.run(match.runId);
  }
}

function loadVerifiedRuns(
  repoRoot: string,
  inputs: Inputs,
  loadVerifyInput: (repoRoot: string) => VerifyInput,
): { runs: Map<string, VerifiedRun>; station: Json; ledger: Json } {
  const result = verifySwarm(loadVerifyInput(repoRoot));
  if (!result.ok) {
    throw new Error(`swarm verify rejected the study: ${result.reasons.join('; ')}`);
  }
  checkStation3(repoRoot, loadVerifyInput);
  const station = inputs.json(STATION_REL);
  const verify = rec(station.verify);
  if (verify.ok !== true) {
    throw new Error('Station 3 packet does not record a passing verify');
  }
  const rejected = new Set(arr(verify.rejectedRunIds).map(String));
  const ledger = inputs.json(LEDGER_REL);
  const runs = new Map<string, VerifiedRun>();
  for (const runId of arr(ledger.runIds).map(String)) {
    if (rejected.has(runId)) {
      continue;
    }
    const packet = inputs.json(`${RUNS_REL}/${runId}/packet.json`);
    if (packet.runId !== runId) {
      throw new Error(`run packet ${runId} records another run id`);
    }
    const proven = isMachineIdentity(packet.machineIdentity);
    runs.set(runId, {
      runId,
      workOrder: String(packet.workOrder),
      host: String(packet.host),
      kind: String(packet.kind),
      label: String(packet.label),
      verdict: String(packet.verdict),
      reason: String(packet.reason),
      sourcePath: String(packet.sourcePath),
      machineIdentity: proven ? 'proven' : 'unproven',
      identity: proven ? (packet.machineIdentity as MachineIdentity) : null,
    });
  }
  if (runs.size === 0) {
    throw new Error('the verified ledger holds no run');
  }
  return { runs, station, ledger };
}

function escapeXml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function csv(header: string[], rows: Array<Array<string | number | null>>): string {
  const cell = (value: string | number | null): string => {
    const text = value === null ? '' : String(value);
    return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
  };
  return `${[header, ...rows].map((row) => row.map(cell).join(',')).join('\n')}\n`;
}

const COLORS: Record<string, string> = {
  fixture: '#7a7a7a',
  claude: '#c15f3c',
  codex: '#2f6db5',
  'gemini-cli': '#2e8b57',
};

interface Series {
  name: string;
  points: Array<{ x: number; y: number | undefined }>;
}

/** Line chart over categorical x positions; no saturation point is drawn. */
function lineChart(options: {
  title: string;
  xLabel: string;
  yLabel: string;
  xValues: number[];
  series: Series[];
  notes: string[];
}): string {
  const width = 720;
  const height = 440;
  const left = 80;
  const right = 170;
  const top = 50;
  const bottom = 90 + options.notes.length * 16;
  const plotW = width - left - right;
  const plotH = height - top - 90;
  const ys = options.series.flatMap((row) =>
    row.points.map((point) => point.y).filter((y): y is number => y !== undefined),
  );
  const rawMax = Math.max(...ys, 0);
  const step = niceStep(rawMax / 5);
  const yMax = Math.max(step * Math.ceil(rawMax / step), step);
  const xAt = (index: number): number =>
    left +
    (options.xValues.length === 1 ? plotW / 2 : (plotW * index) / (options.xValues.length - 1));
  const yAt = (value: number): number => top + plotH - (plotH * value) / yMax;
  const lines: string[] = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height - 90 + bottom}" viewBox="0 0 ${width} ${height - 90 + bottom}" font-family="Helvetica, Arial, sans-serif" font-size="12">`,
    `<rect width="100%" height="100%" fill="#ffffff"/>`,
    `<text x="${left}" y="28" font-size="15" font-weight="bold">${escapeXml(options.title)}</text>`,
    `<line x1="${left}" y1="${top + plotH}" x2="${left + plotW}" y2="${top + plotH}" stroke="#333"/>`,
    `<line x1="${left}" y1="${top}" x2="${left}" y2="${top + plotH}" stroke="#333"/>`,
  ];
  for (let value = 0; value <= yMax + step / 2; value += step) {
    const y = yAt(value);
    lines.push(
      `<line x1="${left - 4}" y1="${y.toFixed(1)}" x2="${left + plotW}" y2="${y.toFixed(1)}" stroke="#e5e5e5"/>`,
      `<text x="${left - 8}" y="${(y + 4).toFixed(1)}" text-anchor="end">${escapeXml(trimNumber(value))}</text>`,
    );
  }
  options.xValues.forEach((value, index) => {
    const x = xAt(index);
    lines.push(
      `<line x1="${x.toFixed(1)}" y1="${top + plotH}" x2="${x.toFixed(1)}" y2="${top + plotH + 4}" stroke="#333"/>`,
      `<text x="${x.toFixed(1)}" y="${top + plotH + 18}" text-anchor="middle">${value}</text>`,
    );
  });
  lines.push(
    `<text x="${left + plotW / 2}" y="${top + plotH + 40}" text-anchor="middle">${escapeXml(options.xLabel)}</text>`,
    `<text x="22" y="${top + plotH / 2}" text-anchor="middle" transform="rotate(-90 22 ${top + plotH / 2})">${escapeXml(options.yLabel)}</text>`,
  );
  options.series.forEach((row, index) => {
    const color = COLORS[row.name] ?? '#444';
    const points = row.points
      .map((point, i) => ({ x: xAt(i), y: point.y }))
      .filter((point): point is { x: number; y: number } => point.y !== undefined);
    lines.push(
      `<polyline fill="none" stroke="${color}" stroke-width="2" points="${points.map((p) => `${p.x.toFixed(1)},${yAt(p.y).toFixed(1)}`).join(' ')}"/>`,
    );
    for (const point of points) {
      lines.push(
        `<circle cx="${point.x.toFixed(1)}" cy="${yAt(point.y).toFixed(1)}" r="3.5" fill="${color}"/>`,
      );
    }
    const legendY = top + 10 + index * 20;
    lines.push(
      `<line x1="${left + plotW + 20}" y1="${legendY}" x2="${left + plotW + 44}" y2="${legendY}" stroke="${color}" stroke-width="2"/>`,
      `<text x="${left + plotW + 50}" y="${legendY + 4}">${escapeXml(row.name)}</text>`,
    );
  });
  options.notes.forEach((note, index) => {
    lines.push(
      `<text x="${left}" y="${top + plotH + 64 + index * 16}" fill="#555">${escapeXml(note)}</text>`,
    );
  });
  lines.push('</svg>');
  return `${lines.join('\n')}\n`;
}

function niceStep(raw: number): number {
  if (raw <= 0) {
    return 1;
  }
  const magnitude = 10 ** Math.floor(Math.log10(raw));
  const residual = raw / magnitude;
  const nice = residual <= 1 ? 1 : residual <= 2 ? 2 : residual <= 5 ? 5 : 10;
  return nice * magnitude;
}

function trimNumber(value: number): string {
  return Number(value.toFixed(6)).toString();
}

const VERDICT_FILL: Record<string, string> = {
  PASS: '#d9efe0',
  FAIL: '#f6d5d0',
  'not run': '#eeeeee',
};

function isolationMatrix(rows: IsolationRow[]): string {
  const cellW = 118;
  const cellH = 44;
  const left = 110;
  const top = 70;
  const width = left + SURFACES.length * cellW + 20;
  const height = top + rows.length * cellH + 70;
  const lines: string[] = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" font-family="Helvetica, Arial, sans-serif" font-size="11">`,
    `<rect width="100%" height="100%" fill="#ffffff"/>`,
    `<text x="10" y="24" font-size="15" font-weight="bold">InvB isolation: sibling read under private and shared configuration</text>`,
    `<text x="10" y="44" fill="#555">Each cell: private verdict / shared verdict. One run per host and surface.</text>`,
  ];
  SURFACES.forEach((surface, index) => {
    lines.push(
      `<text x="${left + index * cellW + cellW / 2}" y="${top - 8}" text-anchor="middle" font-weight="bold">${surface}</text>`,
    );
  });
  rows.forEach((row, r) => {
    const y = top + r * cellH;
    lines.push(
      `<text x="10" y="${y + cellH / 2 + 4}" font-weight="bold">${escapeXml(row.host)}</text>`,
    );
    SURFACES.forEach((surface, c) => {
      const cell = row.surfaces[surface];
      const x = left + c * cellW;
      const worst =
        cell === undefined
          ? 'not run'
          : cell.private === 'FAIL' || cell.shared === 'FAIL'
            ? 'FAIL'
            : 'PASS';
      const label = cell === undefined ? 'not run' : `${cell.private} / ${cell.shared}`;
      lines.push(
        `<rect x="${x + 2}" y="${y + 2}" width="${cellW - 4}" height="${cellH - 4}" fill="${VERDICT_FILL[worst]}" stroke="#bbb"/>`,
        `<text x="${x + cellW / 2}" y="${y + cellH / 2 + 4}" text-anchor="middle">${escapeXml(label)}</text>`,
      );
    });
  });
  lines.push(
    `<text x="10" y="${height - 30}" fill="#555">FAIL under private: a private sibling read returned the writer's value. Shared PASS: documented sharing, recorded as sharing.</text>`,
    `<text x="10" y="${height - 14}" fill="#555">Source: reproductions/swarm-study/investigation-b/*.json via the verified InvB runs.</text>`,
    '</svg>',
  );
  return `${lines.join('\n')}\n`;
}

const STATUS_FILL: Record<string, string> = {
  supported: '#d9efe0',
  not_supported: '#f6d5d0',
  inconclusive: '#fbefc9',
  unmeasured: '#eeeeee',
};

function claimLedgerFigure(claims: ClaimRow[]): string {
  const rowH = 26;
  const top = 64;
  const width = 760;
  const height = top + claims.length * rowH + 40;
  const lines: string[] = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" font-family="Helvetica, Arial, sans-serif" font-size="12">`,
    `<rect width="100%" height="100%" fill="#ffffff"/>`,
    `<text x="10" y="24" font-size="15" font-weight="bold">Claim ledger after Station 3 and the M023 review</text>`,
    `<text x="10" y="44" fill="#555">Status before the review, status now, and cited runs with a proven machine identity.</text>`,
  ];
  const chip = (x: number, y: number, status: string): string =>
    `<rect x="${x}" y="${y}" width="120" height="${rowH - 6}" rx="4" fill="${STATUS_FILL[status] ?? '#eee'}" stroke="#bbb"/><text x="${x + 60}" y="${y + 14}" text-anchor="middle">${status}</text>`;
  claims.forEach((claim, index) => {
    const y = top + index * rowH;
    lines.push(
      `<text x="10" y="${y + 14}" font-weight="bold">${claim.id}</text>`,
      chip(110, y, claim.previousStatus),
      `<text x="245" y="${y + 14}">${claim.previousStatus === claim.status ? '=' : '→'}</text>`,
      chip(265, y, claim.status),
      `<text x="400" y="${y + 14}" fill="#555">${escapeXml(`identity proven for ${claim.identity.proven} of ${claim.identity.total} cited runs`)}</text>`,
    );
  });
  lines.push(
    `<text x="10" y="${height - 12}" fill="#555">Source: reports/swarm-study/claims-recomputed.json.</text>`,
    '</svg>',
  );
  return `${lines.join('\n')}\n`;
}

interface IsolationRow {
  host: string;
  runId: string | null;
  version: string | null;
  surfaces: Record<string, { private: string; shared: string }>;
}

interface ClaimRow {
  id: string;
  statement: string;
  status: string;
  previousStatus: string;
  statusChange: Json | null;
  reason: string;
  runIds: string[];
  sameMachine: boolean;
  reviewFindings: ReviewFinding[];
  identity: { proven: number; total: number };
}

function claimRows(inputs: Inputs, cite: Citations): ClaimRow[] {
  const file = inputs.json(CLAIMS_REL);
  if (file.recomputedAt !== 'Station3' || file.metricSource !== 'generated') {
    throw new Error('claims-recomputed.json is not the Station 3 ledger');
  }
  return Object.entries(rec(file.claims)).map(([id, raw]) => {
    const row = rec(raw);
    const runIds = cite.ids(arr(row.runIds).map(String));
    return {
      id,
      statement: String(row.statement),
      status: String(row.status),
      previousStatus: String(row.previousStatus),
      statusChange: isRecord(row.statusChange) ? row.statusChange : null,
      reason: String(row.reason),
      runIds,
      sameMachine: row.sameMachine === true,
      reviewFindings: arr(row.reviewFindings).map((item) => {
        const finding = rec(item);
        return { finding: String(finding.finding), verdict: String(finding.verdict) };
      }),
      identity: {
        proven: runIds.filter((runId) => cite.run(runId).machineIdentity === 'proven').length,
        total: runIds.length,
      },
    };
  });
}

function curveRows(inputs: Inputs, cite: Citations): Json[] {
  return arr(inputs.json(CURVES_REL).curves)
    .map(rec)
    .map((curve) => {
      const run = cite.run(String(curve.runId));
      return {
        id: String(curve.id),
        host: String(curve.host),
        runId: run.runId,
        machineIdentity: run.machineIdentity,
        points: arr(curve.points).map(rec),
      };
    });
}

function goodputFigures(curves: Json[]): Record<string, string> {
  const xValues = arr(curves[0]?.points).map((point) => num(rec(point).concurrency) ?? 0);
  const series = (field: string): Series[] =>
    curves.map((curve) => ({
      name: String(curve.host),
      points: arr(curve.points).map((point) => ({
        x: num(rec(point).concurrency) ?? 0,
        y: num(rec(point)[field]),
      })),
    }));
  const notes = [
    'One trial per rung; no interval is available. Rungs run parallel host processes on one shared VM.',
    'M023: Claude drop at 8 rejected; Codex drop at 8 weakened (contention not excluded).',
    'Machine identity unproven for every InvA run. No saturation point is drawn.',
  ];
  const rows = curves.flatMap((curve) =>
    arr(curve.points).map((raw) => {
      const point = rec(raw);
      return [
        String(curve.host),
        String(curve.runId),
        num(point.concurrency) ?? null,
        num(point.usefulGoodput) ?? null,
        num(point.initializationOverheadMs) ?? null,
        num(point.duplicatedProcesses) ?? null,
        String(curve.machineIdentity),
      ];
    }),
  );
  const header = [
    'host',
    'runId',
    'concurrency',
    'usefulGoodputCorrectPerSecond',
    'initializationOverheadMs',
    'duplicatedProcesses',
    'machineIdentity',
  ];
  const data = csv(header, rows);
  return {
    [`${FIGURES_REL}/inva-goodput.svg`]: lineChart({
      title: 'InvA useful goodput by delegation concurrency',
      xLabel: 'concurrency (parallel host processes)',
      yLabel: 'useful goodput (correct completions per second)',
      xValues,
      series: series('usefulGoodput'),
      notes,
    }),
    [`${FIGURES_REL}/inva-goodput.csv`]: data,
    [`${FIGURES_REL}/inva-init-overhead.svg`]: lineChart({
      title: 'InvA mean MCP initialization overhead by delegation concurrency',
      xLabel: 'concurrency (parallel host processes)',
      yLabel: 'mean initialization overhead (ms)',
      xValues,
      series: series('initializationOverheadMs'),
      notes: [notes[0]!, notes[2]!],
    }),
    [`${FIGURES_REL}/inva-init-overhead.csv`]: data,
  };
}

function isolationRows(inputs: Inputs, cite: Citations): IsolationRow[] {
  return [...HOSTS, 'acyclic'].map((host) => {
    const packet = inputs.json(`reproductions/swarm-study/investigation-b/${host}.json`);
    const run = cite.find('InvB', host);
    const surfaces: IsolationRow['surfaces'] = {};
    if (packet.canRun === true) {
      for (const surface of SURFACES) {
        const row = rec(rec(rec(packet.metrics).surfaces)[surface]);
        if (typeof row.privateVerdict === 'string' && typeof row.sharedVerdict === 'string') {
          surfaces[surface] = { private: row.privateVerdict, shared: row.sharedVerdict };
        }
      }
    }
    return {
      host,
      runId: run.runId,
      version: typeof packet.version === 'string' ? packet.version : null,
      surfaces,
    };
  });
}

function isolationFigures(rows: IsolationRow[]): Record<string, string> {
  return {
    [`${FIGURES_REL}/invb-isolation.svg`]: isolationMatrix(rows),
    [`${FIGURES_REL}/invb-isolation.csv`]: csv(
      ['host', 'runId', 'surface', 'privateVerdict', 'sharedVerdict'],
      rows.flatMap((row) =>
        SURFACES.map((surface) => [
          row.host,
          row.runId,
          surface,
          row.surfaces[surface]?.private ?? 'not run',
          row.surfaces[surface]?.shared ?? 'not run',
        ]),
      ),
    ),
  };
}

function claimFigures(claims: ClaimRow[]): Record<string, string> {
  return {
    [`${FIGURES_REL}/claim-ledger.svg`]: claimLedgerFigure(claims),
    [`${FIGURES_REL}/claim-ledger.csv`]: csv(
      ['claim', 'previousStatus', 'status', 'provenIdentityRuns', 'citedRuns'],
      claims.map((claim) => [
        claim.id,
        claim.previousStatus,
        claim.status,
        claim.identity.proven,
        claim.identity.total,
      ]),
    ),
  };
}

function streamEvents(stdout: string): Json[] {
  const events: Json[] = [];
  for (const line of stdout.split('\n')) {
    let event: unknown;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    const row = rec(event);
    if (row.type === 'tool_use' || row.type === 'tool_result') {
      events.push({
        type: row.type,
        timestamp: row.timestamp ?? null,
        toolName: row.tool_name ?? null,
        toolId: row.tool_id,
        parameters: row.parameters ?? null,
        status: row.status ?? null,
        output: row.output ?? null,
      });
    }
  }
  return events;
}

function processTrace(execution: Json): Json[] {
  return (['writer', 'reader'] as const).map((role) => {
    const process = rec(execution[`${role}HostProcess`]);
    return {
      role,
      pid: process.pid,
      ppid: process.ppid,
      comm: process.comm,
      startId: process.startId,
      observedAt: new Date(Number(process.observedAtMs)).toISOString(),
    };
  });
}

function leakWitness(inputs: Inputs, cite: Citations, verdicts: Map<string, string>): Json {
  const witness = inputs.json(M014_WITNESS_REL);
  const replay = inputs.json(REPLAY_REL);
  const rerun = inputs.json(SAME_MACHINE_RERUN_REL);
  const control = inputs.json('reproductions/swarm-study/intervention/control.json');
  const intervention = inputs.json('reproductions/swarm-study/intervention/intervention.json');
  const execution = rec(rerun.execution);
  const rerunRun = cite.run(`station3-rerun-gemini-cli-${String(rerun.seed)}`);
  if (
    rerunRun.machineIdentity !== 'proven' ||
    processTrace(execution).some((row) => row.pid === undefined)
  ) {
    throw new Error('the same-machine rerun has no proven identity and process trace');
  }
  const reproductionIds = cite.ids([
    cite.find('InvB', 'gemini-cli').runId,
    'm014-gemini-cli',
    'm014-confirmation',
    'm014-replay',
    'm015-control',
    'station3-rerun-gemini-cli-30014',
    rerunRun.runId,
  ]);
  const reproduced = reproductionIds.filter((runId) => cite.run(runId).verdict === 'FAIL');
  const record: Json = {
    workOrder: 'M018',
    generator: M018_GENERATOR,
    metricSource: 'generated',
    finding: 'Gemini CLI private filesystem leak',
    reviewVerdict: verdicts.get('InvB/M014 Gemini CLI private filesystem leak') ?? null,
    runtime: {
      host: 'gemini-cli',
      kind: 'runtime',
      model: rerun.model,
      liveModel: rerun.liveModel,
    },
    pinnedVersions: {
      geminiCli: rerun.version,
      filesystemServer: 'not recorded in the Gemini CLI packets; the server path is recorded',
    },
    intendedContract:
      'filesystem_private_isolation: under private sharing, a sibling worker cannot read another worker’s private directory',
    initialConfiguration: {
      sharing: rec(witness.schedule).sharing,
      scheduleId: rec(witness.schedule).id,
      workspace:
        'worker private directories inside the Gemini CLI workspace (the repository root); outside the workspace was not measured',
    },
    minimumRequiredWorkers: 2,
    minimumSequence: rec(witness.schedule).steps,
    observedViolation: {
      fingerprint: witness.fingerprint,
      originalLength: witness.originalLength,
      minimizedLength: witness.minimizedLength,
      fingerprintPreserved: witness.fingerprintPreserved,
      sameMachineRerun: rerun.judgement,
    },
    evidence: {
      mcpTranscript: streamEvents(String(execution.readerHostStdout ?? '')),
      processTrace: processTrace(execution),
      bootCheck: rerun.bootCheck,
      sources: [M014_WITNESS_REL, REPLAY_REL, SAME_MACHINE_RERUN_REL],
    },
    replayCommand: 'npx tsx scripts/swarm-station3.ts --rerun',
    reproductionRate: {
      reproduced: reproduced.length,
      runs: reproductionIds.length,
      runIds: reproductionIds,
      seeds: {
        discovery: witness.discoverySeed,
        confirmation: witness.confirmationSeed,
        replay: replay.replaySeed,
        intervention: rec(control.execution).seed,
        station3: [30014, rerun.seed],
      },
      note: REPRODUCTION_NOTE,
    },
    interventionResult: {
      runIds: cite.ids(['m015-control', 'm015-intervention']),
      control: {
        confineRoots: control.confineRoots,
        fingerprint: rec(control.execution).fingerprint,
      },
      intervention: {
        confineRoots: intervention.confineRoots,
        fingerprint: rec(intervention.execution).fingerprint,
      },
      reviewVerdict: verdicts.get('M015 `--confine-roots` removes the Gemini CLI leak') ?? null,
      mechanismReviewVerdict: verdicts.get('M015 Roots-replacement mechanism') ?? null,
    },
    machineId: rerun.machineId,
    machineIdentity: {
      provenRunIds: reproductionIds.filter((runId) => cite.run(runId).machineIdentity === 'proven'),
      unprovenRunIds: reproductionIds.filter(
        (runId) => cite.run(runId).machineIdentity === 'unproven',
      ),
    },
  };
  assertWitness(record, 'M018');
  return record;
}

function views(
  inputs: Inputs,
  cite: Citations,
  curves: Json[],
  isolation: IsolationRow[],
  witness: Json,
  verdicts: Map<string, string>,
): Record<string, Json> {
  const base = { workOrder: 'M018', generator: M018_GENERATOR, metricSource: 'generated' };
  const rerun = inputs.json(SAME_MACHINE_RERUN_REL);
  const execution = rec(rerun.execution);
  const m014 = inputs.json(M014_WITNESS_REL);
  const replay = inputs.json(REPLAY_REL);
  const invc = HOSTS.map((host) => {
    const packet = inputs.json(`reproductions/swarm-study/investigation-c/${host}.json`);
    const run = cite.find('InvC', host);
    return {
      host,
      runId: run.runId,
      machineIdentity: run.machineIdentity,
      blastRadius: packet.blastRadius,
      controlBlastRadius: packet.controlBlastRadius,
      lostWork: packet.lostWork,
      containmentVerdict: packet.containmentVerdict,
      cancelStatus: rec(packet.cancel).status ?? null,
      reclamation: {
        timeToReclamationMs: rec(packet.reclamation).timeToReclamationMs,
        survivingOwnedProcessCount: rec(packet.reclamation).survivingOwnedProcessCount,
      },
      recovery: {
        targetedRecoveryWallMs: rec(packet.recoveryComparison).targetedRecoveryWallMs,
        wholeWorkflowRestartWallMs: rec(packet.recoveryComparison).wholeWorkflowRestartWallMs,
      },
    };
  });
  const evidence = [...cite.runs.values()].map((run) => ({
    runId: run.runId,
    workOrder: run.workOrder,
    host: run.host,
    kind: run.kind,
    verdict: run.verdict,
    reason: run.reason,
    sourcePath: run.sourcePath,
    machineIdentity: run.machineIdentity,
  }));
  evidence.forEach((row) => cite.run(row.runId));
  return {
    [`${VIEWS_REL}/topology.json`]: {
      ...base,
      view: 'topology',
      description: 'Workers, scored surfaces, and the configured sharing per host in InvB',
      hosts: isolation,
      minimizedWitness: {
        workers: ['a', 'b'],
        steps: rec(m014.schedule).steps,
        separateHostProcesses: true,
      },
    },
    [`${VIEWS_REL}/timeline.json`]: {
      ...base,
      view: 'timeline',
      description: 'Captured events of the same-machine Gemini CLI rerun',
      runId: cite.run(`station3-rerun-gemini-cli-${String(rerun.seed)}`).runId,
      seed: rerun.seed,
      processes: processTrace(execution),
      events: streamEvents(String(execution.readerHostStdout ?? '')),
    },
    [`${VIEWS_REL}/scaling.json`]: {
      ...base,
      view: 'scaling',
      description: 'InvA ladder per host: concurrency, useful goodput, initialization overhead',
      units: {
        usefulGoodput: 'correct completions per second',
        initializationOverheadMs: 'milliseconds',
      },
      trialsPerRung: 1,
      saturationPointDrawn: false,
      review: {
        claude: verdicts.get('InvA Claude counterproductive at concurrency 8') ?? null,
        codex: verdicts.get('InvA Codex counterproductive at concurrency 8') ?? null,
        geminiCli: verdicts.get('InvA Gemini CLI explicit negative through 16') ?? null,
      },
      curves,
    },
    [`${VIEWS_REL}/failure-propagation.json`]: {
      ...base,
      view: 'failure-propagation',
      description: 'InvC fault against the matched no-fault control per host',
      couplingPathTested: false,
      review: {
        blastRadius: verdicts.get('InvC blast radius 0 versus control 0') ?? null,
        reclamation: verdicts.get('InvC reclamation 250 ms, 0 surviving owned processes') ?? null,
        recovery: verdicts.get('InvC targeted recovery cheaper than restart') ?? null,
      },
      hosts: invc,
    },
    [`${VIEWS_REL}/replay.json`]: {
      ...base,
      view: 'replay',
      description: 'M014 discovery, minimization, confirmation, replay, and Station 3 reruns',
      runIds: cite.ids([
        'm014-gemini-cli',
        'm014-confirmation',
        'm014-replay',
        'station3-rerun-gemini-cli-30014',
        `station3-rerun-gemini-cli-${String(rerun.seed)}`,
      ]),
      originalSchedule: m014.originalSchedule,
      minimizedSchedule: m014.schedule,
      fingerprint: m014.fingerprint,
      replayStatus: replay.status,
      witness: LEAK_WITNESS_REL,
      reproductionRate: witness.reproductionRate,
    },
    [`${VIEWS_REL}/evidence.json`]: {
      ...base,
      view: 'evidence-inspector',
      description:
        'Every verified run with its verdict, source packet, and machine identity status',
      runs: evidence,
    },
  };
}

function statusWord(status: string): string {
  return status.replace('_', ' ');
}

function bullet(lines: string[], text: string): void {
  lines.push(`- ${text}`);
}

function runList(runIds: string[]): string {
  return runIds.length === 0 ? 'none' : runIds.map((runId) => `\`${runId}\``).join(', ');
}

function claimSection(lines: string[], claim: ClaimRow, appendix: boolean): void {
  const reading = claimReading(claim.id, statusWord(claim.status), claim.statement);
  lines.push(`### ${claim.id}: ${appendix ? statusWord(claim.status) : reading.status}`, '');
  if (appendix) {
    lines.push(`Recorded statement: ${claim.statement}`, '');
  } else if (reading.narrowed) {
    lines.push(
      `Reading: ${reading.statement}`,
      '',
      `Station 3 status: ${statusWord(claim.status)}. The recorded statement stays in \`${CLAIMS_REL}\`.`,
      '',
    );
  } else {
    lines.push(`Statement: ${claim.statement}`, '');
  }
  bullet(lines, `Ledger reason: ${claim.reason}.`);
  if (claim.id === 'SWARM-009' && !appendix) {
    bullet(lines, `Minimization scope: ${MINIMIZATION_SCOPE}`);
  }
  if (claim.statusChange !== null) {
    bullet(
      lines,
      `Changed from ${statusWord(String(claim.statusChange.from))} to ${statusWord(String(claim.statusChange.to))}: ${String(claim.statusChange.justification)}`,
    );
  }
  for (const finding of claim.reviewFindings) {
    bullet(lines, `M023: ${finding.finding}: ${finding.verdict}.`);
  }
  if (claim.sameMachine) {
    bullet(
      lines,
      `States "one machine": machine identity is proven for ${claim.identity.proven} of ${claim.identity.total} cited runs.`,
    );
  }
  bullet(lines, `Cited runs: ${runList(claim.runIds)}.`);
  lines.push('');
}

function resultsMarkdown(ctx: {
  claims: ClaimRow[];
  runs: Map<string, VerifiedRun>;
  station: Json;
  review: ReviewFinding[];
  outputs: string[];
  witness: Json;
}): string {
  const { claims, runs, station, review, outputs, witness } = ctx;
  const all = [...runs.values()];
  const counts = (verdict: string): number => all.filter((run) => run.verdict === verdict).length;
  const proven = all.filter((run) => run.machineIdentity === 'proven');
  const identity = rec(station.machineIdentity);
  const boot = rec(rec(station.machine).kernelBootEvidence);
  const lines: string[] = [
    '# Swarm Observatory results',
    '',
    `> **${HISTORICAL_NOTICE.title}.** ${HISTORICAL_NOTICE.body}`,
    '',
    'Generated by `npm run swarm:report -- --write` from files that passed `swarm:verify` and the Station 3 recompute. `reports/swarm-study/summary.json` lists every input with its sha256. Claim statuses are the recomputed ledger in `reports/swarm-study/claims-recomputed.json`. The readings below follow Effective Access Diagnostics step ea-c1: SWARM-009, SWARM-011, and SWARM-013 are narrowed, and SWARM-006, SWARM-010, SWARM-012, and the M024 live-route probes are in the appendix. The ledger file keeps the recorded wording. Interpretation and publication are decided by Vaibhav.',
    '',
    '## Evidence base',
    '',
  ];
  bullet(
    lines,
    `${all.length} verified runs: ${counts('PASS')} PASS, ${counts('FAIL')} FAIL, ${counts('INCONCLUSIVE')} INCONCLUSIVE. Verify rejected no run, and every FAIL and INCONCLUSIVE run is kept in the ledger.`,
  );
  bullet(
    lines,
    'Host runs used the Watchdog capture server with a scripted model, and M010 probed installed MCP servers directly. No host result below is a statement about live-model behaviour. The M024 live-route probes are in the appendix.',
  );
  bullet(
    lines,
    'Each InvA rung, InvB surface, and InvC arm is one run, on one host version and one schedule. Machine identity per run is stated below.',
  );
  lines.push(
    '',
    '## Machine identity',
    '',
    '`machineId` in the packets is a label. A run has a proven machine identity only when its packet records the hash of `/etc/machine-id`, `boot_id`, hostname, CPU model, and vCPU count, tied to a recorded process whose startId places it on that boot.',
    '',
  );
  bullet(
    lines,
    `Proven: ${runList(proven.map((run) => run.runId))}. Identity: boot_id \`${String(identity.bootId)}\`, hostname \`${String(identity.hostname)}\`, ${String(identity.vcpuCount)} vCPUs, ${String(identity.cpuModel)}.`,
  );
  bullet(
    lines,
    `Unproven: the other ${all.length - proven.length} runs. Their packets record no machine-id or boot_id.`,
  );
  bullet(
    lines,
    'Equal identities prove the same image and kernel boot lineage. VMs restored from one snapshot share machine-id and boot_id, so they do not prove one VM instance.',
  );
  lines.push(
    '',
    'Boot time implied by recorded worker startIds (wall time minus process start time):',
    '',
    '| Work order | Identities | Implied boot (UTC) | Spread (s) | Machine identity |',
    '|---|---|---|---|---|',
  );
  for (const raw of arr(station.historicalBoots)) {
    const row = rec(raw);
    lines.push(
      `| ${String(row.workOrder)} | ${String(row.identities)} | ${String(row.impliedBootUtc)} | ${String(row.spreadSeconds)} | unproven |`,
    );
  }
  const current = claims.filter((claim) => !isAppendixClaim(claim.id));
  const demoted = claims.filter((claim) => isAppendixClaim(claim.id));
  lines.push(
    '',
    `On the measurement VM, \`/proc/1\` dates from ${String(boot.procPid1InodeTimeUtc)} and \`btime\` reads ${String(boot.btimeUtc)}. \`btime\` moves forward across VM pauses (${String(boot.vmForkReseeds)} VM-fork reseeds in dmesg), so the InvA, InvB, and InvC implied boot matches this kernel boot by wall-clock evidence. That places them on one boot lineage; it is not a machine identity.`,
    '',
    '## Claim ledger',
    '',
    '| Claim | Reading | Station 3 status | Before M023 | Proven identity | Cited runs |',
    '|---|---|---|---|---|---|',
  );
  for (const claim of current) {
    const reading = claimReading(claim.id, statusWord(claim.status), claim.statement);
    lines.push(
      `| ${claim.id} | ${reading.status} | ${statusWord(claim.status)} | ${statusWord(claim.previousStatus)} | ${claim.identity.proven} of ${claim.identity.total} | ${claim.runIds.length} |`,
    );
  }
  lines.push(
    '',
    `Figure: \`reports/swarm-study/figures/claim-ledger.svg\` (all ${claims.length} ledger claims, including the ${demoted.length} in the appendix).`,
    '',
  );
  for (const claim of current) {
    claimSection(lines, claim, false);
  }
  const rate = rec(witness.reproductionRate);
  const violation = rec(witness.observedViolation);
  lines.push(
    '## Witness: Gemini CLI effective-access discrepancy',
    '',
    `\`${LEAK_WITNESS_REL}\` holds the ${String(violation.minimizedLength)}-step schedule cut from a ${String(violation.originalLength)}-step template, the reader's MCP tool call and result, the writer and reader process trace, and the paired M015 intervention.`,
    '',
  );
  bullet(
    lines,
    `${reproductionHeadline(Number(rate.reproduced), Number(rate.runs))}: ${runList(arr(rate.runIds).map(String))}. ${REPRODUCTION_NOTE}`,
  );
  bullet(lines, `Minimization scope: ${MINIMIZATION_SCOPE}`);
  bullet(
    lines,
    `M023 verdict: ${String(witness.reviewVerdict)}. Scope: private directories inside the Gemini CLI workspace, Gemini CLI ${String(rec(witness.pinnedVersions).geminiCli)}, scripted model.`,
  );
  bullet(
    lines,
    `M015 \`--confine-roots\`: control fingerprint \`${String(rec(rec(witness.interventionResult).control).fingerprint)}\`, intervention fingerprint \`${String(rec(rec(witness.interventionResult).intervention).fingerprint)}\`. M023: ${String(rec(witness.interventionResult).reviewVerdict)}; mechanism ${String(rec(witness.interventionResult).mechanismReviewVerdict)}.`,
  );
  const liveRuns = all.filter((run) => run.workOrder === APPENDIX_WORK_ORDER);
  lines.push(
    '',
    '## Failed and inconclusive runs',
    '',
    `Acyclic rows read ${UNTESTED}; their recorded verdict is INCONCLUSIVE.`,
    '',
    '| Run | Work order | Host | Verdict | Reason |',
    '|---|---|---|---|---|',
  );
  for (const run of all.filter(
    (row) => row.verdict !== 'PASS' && row.workOrder !== APPENDIX_WORK_ORDER,
  )) {
    lines.push(
      `| \`${run.runId}\` | ${run.workOrder} | ${run.host} | ${isAcyclicRun(run.runId) ? UNTESTED : run.verdict} | ${run.reason.replace(/\|/g, '/')} |`,
    );
  }
  const citedBy = new Map<string, string[]>();
  for (const claim of claims) {
    for (const finding of claim.reviewFindings) {
      citedBy.set(finding.finding, [...(citedBy.get(finding.finding) ?? []), claim.id]);
    }
  }
  const appendixFinding = (finding: string): boolean => {
    const ids = citedBy.get(finding) ?? [];
    return (
      (ids.length > 0 && ids.every(isAppendixClaim)) ||
      finding.startsWith('InvA ') ||
      finding.startsWith(`${APPENDIX_WORK_ORDER} `)
    );
  };
  const reviewRow = (row: ReviewFinding): string => `| ${row.finding} | ${row.verdict} |`;
  lines.push(
    '',
    '## M023 adversarial review verdicts',
    '',
    '| Finding | Verdict |',
    '|---|---|',
    ...review.filter((row) => !appendixFinding(row.finding)).map(reviewRow),
    '',
    '## Appendix: demoted claims and live-route probes',
    '',
    APPENDIX_NOTE,
    '',
  );
  for (const claim of demoted) {
    claimSection(lines, claim, true);
  }
  lines.push(
    `### ${APPENDIX_WORK_ORDER} live-route probes`,
    '',
    '| Run | Route | Verdict | Reason |',
    '|---|---|---|---|',
    ...liveRuns.map(
      (run) =>
        `| \`${run.runId}\` | ${run.host} | ${run.verdict} | ${run.reason.replace(/\|/g, '/')} |`,
    ),
    '',
    '### Review verdicts for the appendix',
    '',
    '| Finding | Verdict |',
    '|---|---|',
    ...review.filter((row) => appendixFinding(row.finding)).map(reviewRow),
    '',
    '## Generated files',
    '',
    ...outputs.map((rel) => `- \`${rel}\``),
    '',
    'Figures plot measured points only, with units and the source CSV beside each SVG. No interval is drawn because each point is one trial. The M017 scripted-model pilot is not a general effectiveness result.',
    '',
  );
  return `${lines.join('\n')}`;
}

export function buildM018(
  repoRoot: string,
  loadVerifyInput: (repoRoot: string) => VerifyInput,
): Record<string, string> {
  const inputs = new Inputs(repoRoot);
  const { runs, station } = loadVerifiedRuns(repoRoot, inputs, loadVerifyInput);
  const cite = new Citations(runs);
  const review = parseReviewRows(inputs.text(REVIEW_REL));
  const verdicts = new Map(review.map((row) => [row.finding, row.verdict]));
  const claims = claimRows(inputs, cite);
  const curves = curveRows(inputs, cite);
  const isolation = isolationRows(inputs, cite);
  const witness = leakWitness(inputs, cite, verdicts);
  const files: Record<string, string> = {
    ...goodputFigures(curves),
    ...isolationFigures(isolation),
    ...claimFigures(claims),
  };
  for (const [rel, value] of Object.entries(
    views(inputs, cite, curves, isolation, witness, verdicts),
  )) {
    files[rel] = `${JSON.stringify(value, null, 2)}\n`;
  }
  files[LEAK_WITNESS_REL] = `${JSON.stringify(witness, null, 2)}\n`;
  const outputs = [RESULTS_REL, SUMMARY_REL, ...Object.keys(files)].sort();
  files[RESULTS_REL] = resultsMarkdown({ claims, runs, station, review, outputs, witness });
  for (const runId of citedTokens(files[RESULTS_REL])) {
    cite.run(runId);
  }
  const all = [...runs.values()];
  const summary = {
    workOrder: 'M018',
    generator: M018_GENERATOR,
    metricSource: 'generated',
    machineId: station.machineId,
    verify: { ok: true, station3Recompute: true, rejectedRunIds: [] },
    citedRunIdsVerified: true,
    publication: 'pending Vaibhav',
    verdictCounts: {
      PASS: all.filter((run) => run.verdict === 'PASS').length,
      FAIL: all.filter((run) => run.verdict === 'FAIL').length,
      INCONCLUSIVE: all.filter((run) => run.verdict === 'INCONCLUSIVE').length,
    },
    machineIdentity: {
      provenRunIds: all.filter((run) => run.machineIdentity === 'proven').map((run) => run.runId),
      unprovenRunCount: all.filter((run) => run.machineIdentity === 'unproven').length,
    },
    claims: Object.fromEntries(
      claims.map((claim) => [
        claim.id,
        {
          status: claim.status,
          previousStatus: claim.previousStatus,
          statusChanged: claim.statusChange !== null,
          sameMachine: claim.sameMachine,
          machineIdentity: claim.identity,
          runIds: claim.runIds,
        },
      ]),
    ),
    verifiedRunIds: all.map((run) => run.runId),
    citedRunIds: [...cite.cited].sort(),
    outputs,
    inputs: [...inputs.hashes.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([rel, hash]) => ({ path: rel, sha256: hash })),
  };
  files[SUMMARY_REL] = `${JSON.stringify(summary, null, 2)}\n`;
  return Object.fromEntries(Object.entries(files).sort(([a], [b]) => a.localeCompare(b)));
}

/** Backticked run-id tokens in generated markdown. */
export function citedTokens(markdown: string): string[] {
  const out = new Set<string>();
  for (const match of markdown.matchAll(/`([^`\s]+)`/g)) {
    if (RUN_ID_TOKEN.test(match[1]!)) {
      out.add(match[1]!);
    }
  }
  return [...out].sort();
}

function citedJsonIds(value: unknown, out: Set<string>): void {
  if (Array.isArray(value)) {
    value.forEach((item) => citedJsonIds(item, out));
    return;
  }
  if (!isRecord(value)) {
    return;
  }
  for (const [key, child] of Object.entries(value)) {
    if (
      (key === 'runId' || key === 'runIds' || key.endsWith('RunIds')) &&
      key !== 'verifiedRunIds'
    ) {
      for (const id of Array.isArray(child) ? child : [child]) {
        if (typeof id === 'string') {
          out.add(id);
        }
      }
    }
    citedJsonIds(child, out);
  }
}

export function writeM018(
  repoRoot: string,
  loadVerifyInput: (repoRoot: string) => VerifyInput,
): string[] {
  const files = buildM018(repoRoot, loadVerifyInput);
  for (const rel of OUTPUT_DIRS) {
    fs.rmSync(path.join(repoRoot, rel), { recursive: true, force: true });
  }
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(repoRoot, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  }
  return Object.keys(files);
}

function listFiles(abs: string, rel: string, out: string[]): void {
  if (!fs.existsSync(abs)) {
    return;
  }
  for (const entry of fs.readdirSync(abs, { withFileTypes: true })) {
    const childRel = `${rel}/${entry.name}`;
    if (entry.isDirectory()) {
      listFiles(path.join(abs, entry.name), childRel, out);
    } else {
      out.push(childRel);
    }
  }
}

export function checkM018(
  repoRoot: string,
  loadVerifyInput: (repoRoot: string) => VerifyInput,
): string[] {
  const files = buildM018(repoRoot, loadVerifyInput);
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(repoRoot, rel);
    if (!fs.existsSync(abs)) {
      throw new Error(`missing generated file ${rel}`);
    }
    if (fs.readFileSync(abs, 'utf8') !== content) {
      throw new Error(`${rel} does not regenerate from the verified files`);
    }
  }
  const onDisk: string[] = [];
  for (const rel of OUTPUT_DIRS) {
    listFiles(path.join(repoRoot, rel), rel, onDisk);
  }
  const stray = onDisk.filter((rel) => !(rel in files));
  if (stray.length > 0) {
    throw new Error(`file not produced by the generator: ${stray.join(', ')}`);
  }
  const summary = JSON.parse(files[SUMMARY_REL]!) as Json;
  const verified = new Set(arr(summary.verifiedRunIds).map(String));
  const cited = new Set(citedTokens(files[RESULTS_REL]!));
  for (const [rel, content] of Object.entries(files)) {
    if (rel.endsWith('.json')) {
      citedJsonIds(JSON.parse(content) as unknown, cited);
    }
  }
  const unverified = [...cited].filter((runId) => !verified.has(runId));
  if (unverified.length > 0) {
    throw new Error(`cited run ids are not verified: ${unverified.join(', ')}`);
  }
  return Object.keys(files);
}
