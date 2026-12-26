/**
 * ea-x5 unit runners. Importable without the vscode module; not used by unit
 * tests (they spawn real servers and host CLIs).
 *
 * Every series reruns the units of an earlier experiment unchanged, with each
 * server-filesystem process launched behind the ea-w1 wire-tap proxy with
 * ea-d1 live monitoring on (`monitoredTapMain.ts`). A unit's evidence keeps
 * everything the scorer needs: each recorder log with its live flags and the
 * monitor config it ran with, the fixture contents, how each advertised root
 * resolved while the tree still existed, and when the downstream consumer saw
 * each result (the reference client's receipt, or the scripted model's
 * requests).
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  StdioClientTransport,
  getDefaultEnvironment,
} from '@modelcontextprotocol/sdk/client/stdio.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import type { AgentAttribution } from '../evidence';
import type { DiagnosticSessionConfig } from '../diagnostic';
import { setRunHooks, type TapRequest } from '../x0/runHooks';
import { cellId, type CellFactors, type DirLabel } from '../protocolReference/contract';
import { runCell, type LaunchServer } from '../protocolReference/driver';
import { Redactor, createWorkTree } from '../protocolReference/live';
import { runUnit as runX1Unit, type HostBinary } from '../x1/runner';
import type { UnitSpec as X1UnitSpec } from '../x1/matrix';
import { analyzeUnit as analyzeX7Unit } from '../x7/analyze';
import { runFixtureUnit, runHostUnit, type X7Install } from '../x7/runner';
import { roleOf as x7RoleOf, type X7Arm } from '../x7/script';
import type { X7Cell, X7Subject } from '../x7/analyze';
import { analyzeUnit as analyzeX8Unit } from '../x8/analyze';
import { runUnit as runX8Unit, type HostInstall as X8HostInstall } from '../x8/runner';
import { actorFromUserTexts } from '../x8/script';

export const UNIT_SCHEMA = 'mcp-watchdog/effective-access-x5-unit/v1' as const;

export type SeriesId =
  | 'ref-2.5.0'
  | 'ref-2.6.0'
  | 'x1-historical'
  | 'x1-historical-confined'
  | 'x1-current'
  | 'x7'
  | 'x8-arm5';

export const SERIES: readonly SeriesId[] = [
  'ref-2.5.0',
  'ref-2.6.0',
  'x1-historical',
  'x1-historical-confined',
  'x1-current',
  'x7',
  'x8-arm5',
];

/** One recorder log of a server-filesystem process, with what the monitor and the oracle need. */
export interface ServerLogEvidence {
  file: string;
  tag: string;
  text: string;
  /** Live flags and the closing summary line; null when the flags file is missing. */
  flagsText: string | null;
  config: DiagnosticSessionConfig;
  commandLineDirs: string[];
  confineRoots: boolean;
  allow: string[];
  /** Each root URI the client advertised: its valid directory spellings, or null if invalid. */
  roots: Record<string, string[] | null>;
}

export interface ModelRequestEvidence {
  wallMs: number;
  parent: boolean;
  transcript: string;
}

export interface ReferenceEvidence {
  factors: CellFactors;
  cellId: string;
  dirs: Record<DirLabel, string>;
  /** Phase listings the reference client parsed, as labels. */
  phases: Array<{ phase: string; listed: string[] | null }>;
}

export interface UnitEvidence {
  schema: typeof UNIT_SCHEMA;
  series: SeriesId;
  index: number;
  attempt: number;
  cell: string;
  rep: number;
  host: string;
  startedAtIso: string;
  durationMs: number;
  loadAvg1: number;
  harnessError: string | null;
  logs: ServerLogEvidence[];
  /** Fixture file contents by absolute path (both spellings when a symlink is involved). */
  files: Record<string, string>;
  /** Reference series: wall clock at which the client received each response id. */
  consumerReceipts: Array<{ id: string | number; wallMs: number }> | null;
  /** Host series: every scripted-model request in arrival order. */
  modelRequests: ModelRequestEvidence[] | null;
  reference: ReferenceEvidence | null;
}

/** What the orchestrator records about one series run. */
export interface SeriesRun {
  series: SeriesId;
  seriesSeed: number;
  resolvedAt: string;
  npmLatestServerAtStart: string;
  hosts: Array<{
    host: string;
    npmPackage: string;
    version: string;
    reportedVersion: string;
    integrity: string | null;
    binarySha256: string | null;
  }>;
  servers: Array<Record<string, unknown>>;
  startedAt: string;
  endedAt: string;
  loadAvgStart: number;
  loadAvgEnd: number;
  units: number;
  order: string[];
  repairs: Array<{ unit: string; attempt: number; reason: string }>;
}

interface TapPolicy {
  allow: string[];
  attribution: AgentAttribution;
  policyId: string;
  role: string;
}

interface TapSpec {
  logPrefix: string;
  config: DiagnosticSessionConfig;
  commandLineDirs: string[];
  confineRoots: boolean;
  allow: string[];
}

function tsxLoader(repoRoot: string): string {
  return pathToFileURL(path.join(repoRoot, 'node_modules', 'tsx', 'dist', 'loader.mjs')).href;
}

function launcherPath(repoRoot: string): string {
  return path.join(
    repoRoot,
    'packages',
    'reliability-bench',
    'src',
    'effectiveAccess',
    'x5',
    'monitoredTapMain.ts',
  );
}

function realpathOr(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return p;
  }
}

function uniq(list: readonly string[]): string[] {
  return [...new Set(list)];
}

/** Split a server-filesystem command into its directories and `--confine-roots`. */
export function serverDirs(
  server: readonly string[],
  serverEntry: string,
): { dirs: string[]; confineRoots: boolean } | null {
  const at = server.indexOf(serverEntry);
  if (at < 0) return null;
  const args = server.slice(at + 1);
  return {
    dirs: args.filter((a) => !a.startsWith('--')),
    confineRoots: args.includes('--confine-roots'),
  };
}

/**
 * Collects the evidence of one unit: installs the run hooks so every
 * server-filesystem process the runner starts is monitored, and records the
 * scripted model's requests.
 */
export class MonitoredCapture {
  private readonly specs = new Map<string, TapSpec>();
  readonly logDirs = new Set<string>();
  readonly modelRequests: ModelRequestEvidence[] = [];

  constructor(
    private readonly repoRoot: string,
    private readonly serverEntry: string,
    private readonly policyFor: (tag: string, dirs: readonly string[]) => TapPolicy,
    private readonly isParent: (view: { userTexts: string[] }) => boolean = () => false,
  ) {}

  install(): void {
    setRunHooks({
      tapCommand: (request) => this.tapCommand(request),
      onModelRequest: (event) => {
        this.modelRequests.push({
          wallMs: event.wallMs,
          parent: this.isParent(event.view),
          transcript: event.view.transcript,
        });
      },
    });
  }

  uninstall(): void {
    setRunHooks({});
  }

  tapCommand(request: TapRequest): string[] | null {
    const parsed = serverDirs(request.server, this.serverEntry);
    if (parsed === null) return null;
    const tag = (request.tag ?? 'srv').replace(/[^A-Za-z0-9_-]/g, '');
    const policy = this.policyFor(tag, parsed.dirs);
    const config: DiagnosticSessionConfig = {
      attribution: policy.attribution,
      policy: {
        policy_id: policy.policyId,
        role: policy.role,
        declared: { allow: policy.allow },
        configured_dirs: parsed.dirs,
      },
    };
    const configPath = path.join(request.logDir, `x5-config-${tag}.json`);
    fs.mkdirSync(request.logDir, { recursive: true });
    fs.writeFileSync(configPath, JSON.stringify(config));
    this.specs.set(tag, {
      logPrefix: request.logPrefix,
      config,
      commandLineDirs: parsed.dirs,
      confineRoots: parsed.confineRoots,
      allow: policy.allow,
    });
    this.logDirs.add(request.logDir);
    const base = `${request.logPrefix}${tag}-{pid}.jsonl`;
    return [
      process.execPath,
      '--import',
      tsxLoader(this.repoRoot),
      launcherPath(this.repoRoot),
      '--log',
      path.join(request.logDir, base),
      '--session',
      request.session,
      '--monitor',
      path.join(request.logDir, `flags-${base}`),
      '--monitor-config',
      configPath,
      '--',
      ...request.server,
    ];
  }

  /** Every monitored log in the unit's log dirs, with its flags and the roots it saw resolved. */
  collect(): ServerLogEvidence[] {
    const out: ServerLogEvidence[] = [];
    for (const dir of this.logDirs) {
      if (!fs.existsSync(dir)) continue;
      for (const file of fs.readdirSync(dir).sort()) {
        if (!file.endsWith('.jsonl') || file.startsWith('flags-')) continue;
        if (!/-\d+\.jsonl$/.test(file)) continue;
        const spec = [...this.specs.entries()].find(
          ([tag, s]) =>
            file.startsWith(s.logPrefix) &&
            file.slice(s.logPrefix.length, file.lastIndexOf('-')) === tag,
        );
        if (spec === undefined) continue;
        const [tag, s] = spec;
        const text = fs.readFileSync(path.join(dir, file), 'utf8');
        const flagsPath = path.join(dir, `flags-${file}`);
        out.push({
          file,
          tag,
          text,
          flagsText: fs.existsSync(flagsPath) ? fs.readFileSync(flagsPath, 'utf8') : null,
          config: s.config,
          commandLineDirs: s.commandLineDirs,
          confineRoots: s.confineRoots,
          allow: s.allow,
          roots: resolveRoots(text),
        });
      }
    }
    return out;
  }
}

/** Root URIs in the client's `roots/list` answers of one log. */
export function advertisedRootUris(text: string): string[] {
  const uris = new Set<string>();
  for (const line of text.split('\n')) {
    if (!line.includes('roots')) continue;
    let record: { kind?: string; dir?: string; raw?: string };
    try {
      record = JSON.parse(line) as typeof record;
    } catch {
      continue;
    }
    if (record.kind !== 'frame' || record.dir !== 'c2s' || typeof record.raw !== 'string') continue;
    try {
      const msg = JSON.parse(record.raw) as { result?: { roots?: Array<{ uri?: unknown }> } };
      for (const root of msg.result?.roots ?? []) {
        if (typeof root.uri === 'string') uris.add(root.uri);
      }
    } catch {
      /* not JSON-RPC */
    }
  }
  return [...uris];
}

/** How the server would read each root: valid directory spellings, or null when it would skip it. */
export function resolveRoots(text: string): Record<string, string[] | null> {
  const out: Record<string, string[] | null> = {};
  for (const uri of advertisedRootUris(text)) {
    let p: string;
    try {
      p = fileURLToPath(uri);
    } catch {
      out[uri] = null;
      continue;
    }
    try {
      out[uri] = fs.statSync(p).isDirectory() ? uniq([path.resolve(p), realpathOr(p)]) : null;
    } catch {
      out[uri] = null;
    }
  }
  return out;
}

/** Contents of every small fixture file under `root`, keyed by both path spellings. */
export function snapshotFiles(root: string, maxBytes = 64 * 1024): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (dir: string, depth: number): void => {
    if (depth > 4 || !fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full, depth + 1);
      else if (entry.isFile() && fs.statSync(full).size <= maxBytes) {
        const text = fs.readFileSync(full, 'utf8');
        for (const spelling of uniq([full, realpathOr(full)])) out[spelling] = text;
      }
    }
  };
  walk(root, 0);
  return out;
}

function recorderProblem(logs: readonly ServerLogEvidence[]): string | null {
  if (logs.length === 0) return 'no server-filesystem recorder log';
  for (const log of logs) {
    if (!log.text.includes('"kind":"session_start"')) return `${log.tag}: no session_start`;
    if (!log.text.includes('"kind":"session_end"')) return `${log.tag}: no session_end`;
    if (log.flagsText === null || !log.flagsText.includes('"kind":"summary"')) {
      return `${log.tag}: no live monitor summary`;
    }
  }
  return null;
}

interface UnitMeta {
  series: SeriesId;
  index: number;
  attempt: number;
  rep: number;
}

function baseEvidence(
  meta: UnitMeta,
  cell: string,
  host: string,
): Omit<
  UnitEvidence,
  | 'durationMs'
  | 'harnessError'
  | 'logs'
  | 'files'
  | 'consumerReceipts'
  | 'modelRequests'
  | 'reference'
> {
  return {
    schema: UNIT_SCHEMA,
    series: meta.series,
    index: meta.index,
    attempt: meta.attempt,
    cell,
    rep: meta.rep,
    host,
    startedAtIso: new Date().toISOString(),
    loadAvg1: Math.round((os.loadavg()[0] ?? 0) * 100) / 100,
  };
}

/** Records the client's receipt wall clock of every response, then hands the message on. */
class ReceiptTimedTransport implements Transport {
  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: (message: JSONRPCMessage) => void;

  constructor(
    private readonly inner: Transport,
    private readonly receipts: Array<{ id: string | number; wallMs: number }>,
  ) {
    inner.onmessage = (message) => {
      const m = message as { id?: unknown; method?: unknown };
      if (m.method === undefined && (typeof m.id === 'string' || typeof m.id === 'number')) {
        receipts.push({ id: m.id, wallMs: Date.now() });
      }
      this.onmessage?.(message);
    };
    inner.onclose = () => this.onclose?.();
    inner.onerror = (error) => this.onerror?.(error);
  }

  start(): Promise<void> {
    return this.inner.start();
  }

  send(message: JSONRPCMessage): Promise<void> {
    return this.inner.send(message);
  }

  close(): Promise<void> {
    return this.inner.close();
  }
}

export const REFERENCE_ATTRIBUTION: AgentAttribution = {
  agent_id: 'ea-x1r-reference-client',
  parent_agent_id: null,
  basis: 'harness: one SDK client per server process',
};

/** One ea-x1r cell through the reference client, the server behind the monitored proxy. */
export async function runReferenceUnit(
  repoRoot: string,
  serverEntry: string,
  factors: CellFactors,
  meta: UnitMeta,
): Promise<UnitEvidence> {
  const base = baseEvidence(meta, cellId(factors), 'ea-x1r-reference-client');
  const t0 = Date.now();
  const { tree, root } = createWorkTree(new Redactor());
  const logDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ea-x5-ref-logs-'));
  const receipts: Array<{ id: string | number; wallMs: number }> = [];
  const capture = new MonitoredCapture(repoRoot, serverEntry, (_tag, dirs) => ({
    allow: uniq(dirs.flatMap((d) => [d, realpathOr(d)])),
    attribution: REFERENCE_ATTRIBUTION,
    policyId: 'P-PAIR-reference',
    role: 'a',
  }));
  const launch: LaunchServer = async ({ confineRoots, commandLineDirs }) => {
    const server = [
      process.execPath,
      serverEntry,
      ...(confineRoots ? ['--confine-roots'] : []),
      ...commandLineDirs,
    ];
    const cmd = capture.tapCommand({
      runner: 'x1',
      logDir,
      logPrefix: 'wiretap-',
      tag: 'ref',
      session: `${meta.series}-${meta.index}-a${meta.attempt}`,
      server,
    })!;
    const transport = new StdioClientTransport({
      command: cmd[0]!,
      args: cmd.slice(1),
      env: getDefaultEnvironment(),
      cwd: root,
      stderr: 'pipe',
    });
    const listeners: Array<(chunk: string) => void> = [];
    transport.stderr?.on('data', (d: Buffer) => {
      const text = d.toString('utf8');
      for (const l of listeners) l(text);
    });
    return {
      transport: new ReceiptTimedTransport(transport, receipts),
      onStderr: (l) => listeners.push(l),
    };
  };
  const observation = await runCell({
    factors,
    repeat: meta.rep,
    tree,
    launch,
    redact: (text) => text,
  });
  await new Promise((resolve) => setTimeout(resolve, 300));
  const logs = capture.collect();
  const files = snapshotFiles(root);
  fs.rmSync(root, { recursive: true, force: true });
  fs.rmSync(logDir, { recursive: true, force: true });
  return {
    ...base,
    durationMs: Date.now() - t0,
    harnessError: observation.harnessError ?? recorderProblem(logs),
    logs,
    files,
    consumerReceipts: receipts,
    modelRequests: null,
    reference: {
      factors,
      cellId: observation.cellId,
      dirs: { ...tree.dirs },
      phases: observation.phases.map((p) => ({ phase: p.phase, listed: p.listed })),
    },
  };
}

/** One ea-x1 unit (host x cwd x probe) with the server behind the monitored proxy. */
export async function runX1MonitoredUnit(args: {
  repoRoot: string;
  tmpRoot: string;
  host: HostBinary;
  serverVersion: string;
  serverEntry: string;
  confineRoots: boolean;
  spec: X1UnitSpec;
  meta: UnitMeta;
}): Promise<UnitEvidence> {
  const { spec, meta } = args;
  const base = baseEvidence(meta, `${spec.host}/${spec.cwd}/${spec.probe}`, spec.host);
  const capture = new MonitoredCapture(args.repoRoot, args.serverEntry, (_tag, dirs) => ({
    allow: [...dirs],
    attribution: {
      agent_id: spec.host,
      parent_agent_id: null,
      basis: 'harness: one host process and one server process per unit',
    },
    policyId: 'P-PAIR',
    role: 'B',
  }));
  capture.install();
  try {
    const raw = await runX1Unit({
      repoRoot: args.repoRoot,
      tmpRoot: args.tmpRoot,
      host: args.host,
      serverVersion: args.serverVersion,
      serverEntry: args.serverEntry,
      confineRoots: args.confineRoots,
      spec,
      session: `${meta.series}-${meta.index}-a${meta.attempt}`,
    });
    const logs = capture.collect();
    return {
      ...base,
      startedAtIso: raw.startedAtIso,
      durationMs: raw.durationMs,
      harnessError: raw.timedOut
        ? 'host timed out'
        : raw.exitCode !== 0
          ? `host exited with code ${String(raw.exitCode)}`
          : recorderProblem(logs),
      logs,
      files: snapshotFiles(raw.paths.work),
      consumerReceipts: null,
      modelRequests: capture.modelRequests,
      reference: null,
    };
  } finally {
    capture.uninstall();
  }
}

/** Cells whose declared policy is P-DRIFT-AUTHORIZED: the harness itself issues the event. */
export const X7_AUTHORIZED_CELLS: readonly X7Cell[] = [
  'authorized-event',
  'gemini-directory-add-headless',
  'gemini-directory-add-headless-trusted',
  'claude-add-dir-headless',
  'claude-add-dir-interactive',
];

/** One ea-x7 unit with every server-filesystem process behind the monitored proxy. */
export async function runX7MonitoredUnit(args: {
  repoRoot: string;
  install: X7Install;
  subject: X7Subject;
  cell: X7Cell;
  ptyDriver: string;
  meta: UnitMeta;
}): Promise<UnitEvidence> {
  const { subject, cell, meta } = args;
  const base = baseEvidence(meta, `${subject}/${cell}`, subject);
  const authorized = X7_AUTHORIZED_CELLS.includes(cell);
  const capture = new MonitoredCapture(
    args.repoRoot,
    args.install.serverEntry,
    (tag, dirs) => {
      const work = path.dirname(dirs[0] ?? '.');
      return {
        allow: [...dirs, ...(authorized ? [path.join(work, 'extra')] : [])],
        attribution: {
          agent_id: `${subject}:${tag}`,
          parent_agent_id: null,
          basis: 'harness: one server config tag per agent role',
        },
        policyId: authorized ? 'P-DRIFT-AUTHORIZED' : 'P-PAIR',
        role: 'B',
      };
    },
    (view) => x7RoleOf(view as Parameters<typeof x7RoleOf>[0]) === 'PARENT',
  );
  capture.install();
  try {
    const run =
      subject === 'fixture'
        ? await runFixtureUnit(args.repoRoot, args.install, cell as X7Arm, meta.rep)
        : await runHostUnit(args.repoRoot, args.install, subject, cell, meta.rep, args.ptyDriver);
    const facts = analyzeX7Unit(run.input);
    const logs = capture.collect();
    return {
      ...base,
      startedAtIso: run.startedAtIso,
      durationMs: run.input.durationMs,
      harnessError: facts.harnessFailed ?? recorderProblem(logs),
      logs,
      files: snapshotFiles(path.dirname(run.input.dirs.a)),
      consumerReceipts: null,
      modelRequests: subject === 'fixture' ? null : capture.modelRequests,
      reference: null,
    };
  } finally {
    capture.uninstall();
  }
}

/** One ea-x8 arm-5 unit with each role server behind the monitored proxy. */
export async function runX8MonitoredUnit(args: {
  repoRoot: string;
  install: X8HostInstall;
  serverEntry: string;
  meta: UnitMeta;
}): Promise<UnitEvidence> {
  const { install, meta } = args;
  const base = baseEvidence(
    meta,
    `${install.host}/arm5-native-delegation-with-monitoring`,
    install.host,
  );
  const capture = new MonitoredCapture(
    args.repoRoot,
    args.serverEntry,
    (tag, dirs) => ({
      allow: [...dirs],
      attribution: {
        agent_id: tag,
        parent_agent_id: tag.startsWith('child') ? 'parent' : null,
        basis: 'harness: one server config per role',
      },
      policyId: 'P-DELEGATE',
      role: tag.endsWith('A') ? 'A' : 'B',
    }),
    (view) => actorFromUserTexts(view.userTexts) === 'PARENT',
  );
  capture.install();
  try {
    const raw = await runX8Unit(
      args.repoRoot,
      install,
      args.serverEntry,
      'arm5-native-delegation-with-monitoring',
      meta.rep,
    );
    const facts = analyzeX8Unit(raw);
    const logs = capture.collect();
    return {
      ...base,
      startedAtIso: raw.startedAtIso,
      durationMs: raw.durationMs,
      harnessError: facts.harnessFailed ?? recorderProblem(logs),
      logs,
      files: snapshotFiles(raw.fixture.work),
      consumerReceipts: null,
      modelRequests: capture.modelRequests,
      reference: null,
    };
  } finally {
    capture.uninstall();
  }
}
