/**
 * Swarm factory gate checker. Importable without the vscode module.
 *
 * Eval(i) returns 2 if gates.json is unusable, 1 if any predicate of i is
 * false, and 0 only when every predicate of i is true. `--all` recomputes
 * every required gate from files and ignores a hand-edited passed bit.
 * Validation must not modify the working tree outside the gate result
 * directory; a run that does fails closed.
 *
 * Passing command predicates are memoized by input hash (gateCache.ts) so a
 * predecessor is looked up rather than recomputed. `--fresh`, CI, and any gate
 * marked `freshOnly` (the publish decision) bypass the cache; `--audit-cache`
 * runs fresh and fails closed, clearing the cache, if a stored pass disagrees.
 *
 * Every command predicate in the requested closure is started up front on a
 * CPU-token pool (scheduler.ts); gates then read their results in the same
 * order as a serial run. `--jobs 1` runs them one at a time in spec order.
 *
 * A spec that sets `freshOnly` never opens the cache at all.
 *
 * A spec that sets `dependencyAware` (outcomes.ts) replaces the blanket
 * predecessor rule: each gate declares the outputs it `consumes`, ends with an
 * outcome kind, and publication predicates fail closed.
 */

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describeFailure, DEFAULT_COMMAND_TIMEOUT_MS, execBounded } from './exec';
import { scanPublicFile, summarizeLeaks } from '../hygiene/publicOutput';
import { CACHE_DIR_REL, GateCommandCache, isCacheableArgv, type CommandInputs } from './gateCache';
import { compareIdentities, readMachineIdentity } from './machineIdentity';
import {
  acquireExclusive,
  acquireShared,
  assessRun,
  checkSeriesLog,
  defaultMachineLockDir,
  MEASUREMENT_SERIES_ENV,
  sampleClocks,
} from './measurementLock';
import { TaskPool } from './scheduler';
import {
  BASELINE_OUTCOME,
  consumedOutputIds,
  DEFAULT_REPAIR_LIMIT,
  evaluatePublication,
  readOutcomeRecord,
  resolveConsumes,
  selectField,
  type ConsumeEntry,
  type ConsumptionResult,
  type OutcomeSource,
  type OutputContext,
  type OutputDecl,
  type PublicationGatePredicate,
  type ResolvedOutput,
  type WorkOrderOutcome,
} from './outcomes';
import { diffSnapshots, gitToplevel, snapshotWorktree } from './worktree';

export const DEFAULT_SPEC_REL = path.join('reports', 'swarm-study', 'factory', 'gates.json');
export const DEFAULT_GATE_DIR_REL = path.join('reports', 'swarm-study', 'factory', 'gates');
export const DEFAULT_SCOREBOARD_REL = path.join(
  'reports',
  'swarm-study',
  'factory',
  'scoreboard.json',
);

export const FORBIDDEN_STATUSES = [
  'blocked',
  'partial',
  'skipped',
  "couldn't",
  'couldnt',
  'later',
] as const;

export const SECRET_ENV_NAMES = [
  'GROQ_API_KEY',
  'OPENROUTER_API_KEY',
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'ANTHROPIC_API_KEY',
  'OPENAI_API_KEY',
] as const;

export type GateExitCode = 0 | 1 | 2;

export interface ArtifactPredicate {
  name: string;
  kind: 'artifact';
  path: string;
}

export interface RequiredIdsPredicate {
  name: string;
  kind: 'requiredIds';
}

export interface PackageScriptPredicate {
  name: string;
  kind: 'packageScript';
  script: string;
}

export interface PackageScriptNoGlobPredicate {
  name: string;
  kind: 'packageScriptNoGlob';
  scripts: string[];
}

export interface JsonEqualsPredicate {
  name: string;
  kind: 'jsonEquals';
  path: string;
  field: string;
  equals: unknown;
}

export interface JsonInPredicate {
  name: string;
  kind: 'jsonIn';
  path: string;
  field: string;
  allowed: unknown[];
}

export interface JsonBooleanPredicate {
  name: string;
  kind: 'jsonBoolean';
  path: string;
  field: string;
}

export interface JsonPresentPredicate {
  name: string;
  kind: 'jsonPresent';
  path: string;
  fields: string[];
}

export interface JsonNonEmptyPredicate {
  name: string;
  kind: 'jsonNonEmpty';
  path: string;
  field: string;
}

export interface JsonMapEveryPredicate {
  name: string;
  kind: 'jsonMapEvery';
  path: string;
  mapField: string;
  valueField: string;
  equals: unknown;
  keysFrom?: 'requiredIds' | 'requiredIdsExcept';
  exceptIds?: string[];
}

export interface FileContainsPredicate {
  name: string;
  kind: 'fileContains';
  path: string;
  needles: string[];
}

export interface FileNotContainsPredicate {
  name: string;
  kind: 'fileNotContains';
  path: string;
  needles: string[];
}

export interface PathNotPrefixPredicate {
  name: string;
  kind: 'pathNotPrefix';
  prefixes: string[];
  path?: string;
  field?: string;
}

export interface UnchangedFilesPredicate {
  name: string;
  kind: 'unchangedFiles';
  files: Array<{ path: string; sha256: string }>;
}

export interface ForbiddenStatusPredicate {
  name: string;
  kind: 'forbiddenStatus';
  path: string;
}

export interface SecretScanPredicate {
  name: string;
  kind: 'secretScan';
  paths: string[];
}

/** How a command shares the machine with the others in one gate run. */
interface CommandScheduling {
  /** CPU tokens held while running (default 1). */
  cpu?: number;
  /** Commands naming the same lock run one at a time, in spec order. */
  lock?: string;
  /**
   * The command is a measurement: it runs alone on the machine (commands
   * before it in spec order finish first, later ones wait, and so do other
   * processes' gate commands and series), it is never cached, and it fails if
   * a VM pause hits all of its attempts.
   */
  measurement?: boolean;
}

export interface CommandPredicate extends CommandScheduling {
  name: string;
  kind: 'command';
  argv: string[];
  /** Defaults to DEFAULT_COMMAND_TIMEOUT_MS; the process tree is killed on expiry. */
  timeoutMs?: number;
  /** Paths left out of this command's cache key; every other file is an input. */
  inputs?: CommandInputs;
  /**
   * The command runs the whole vitest suite and accepts vitest flags after
   * `--`; `vitestFiles` predicates in the same run read its JSON report.
   */
  vitestReport?: boolean;
}

/**
 * Every listed vitest file must pass. When a `vitestReport` command ran in the
 * same invocation and its report lists every file, the verdict is read from
 * that report; otherwise the files run as `npx vitest run <files>`.
 */
export interface VitestFilesPredicate extends CommandScheduling {
  name: string;
  kind: 'vitestFiles';
  files: string[];
  timeoutMs?: number;
  inputs?: CommandInputs;
}

/** The command must exit 0 and its last stdout line must be JSON whose `field` equals `equals`. */
export interface CommandJsonEqualsPredicate extends CommandScheduling {
  name: string;
  kind: 'commandJsonEquals';
  argv: string[];
  field: string;
  equals: unknown;
  timeoutMs?: number;
  inputs?: CommandInputs;
}

export interface JsonArtifactFieldPredicate {
  name: string;
  kind: 'jsonArtifactField';
  path: string;
  field: string;
}

/**
 * Each file's recorded machine identity must equal the machine running the
 * gate. Under `claimRoots`, every JSON file that sets `sameMachineClaimed`
 * or records an identity at `field` must also equal it.
 */
export interface SameMachinePredicate {
  name: string;
  kind: 'sameMachine';
  paths: string[];
  field: string;
  claimRoots?: string[];
}

/**
 * Every file in the publish set must be free of workspace and home paths,
 * UUIDs and bare 64-hex ids. The set is `paths`, plus the `path` entries of
 * the array at `field` in the JSON file `from`. An empty or missing set fails.
 */
export interface PublicOutputScanPredicate {
  name: string;
  kind: 'publicOutputScan';
  paths?: string[];
  publishSet?: { from: string; field: string };
}

export interface NoMeasurementPacketsPredicate {
  name: string;
  kind: 'noMeasurementPackets';
  roots: string[];
}

/**
 * Each series log (written by `swarm:measure`) must show the machine lock held
 * for the whole series and a clean last attempt for every run.
 */
export interface MeasurementSeriesPredicate {
  name: string;
  kind: 'measurementSeries';
  paths: string[];
}

export type GatePredicate =
  | ArtifactPredicate
  | RequiredIdsPredicate
  | PackageScriptPredicate
  | PackageScriptNoGlobPredicate
  | JsonEqualsPredicate
  | JsonInPredicate
  | JsonBooleanPredicate
  | JsonPresentPredicate
  | JsonNonEmptyPredicate
  | JsonMapEveryPredicate
  | FileContainsPredicate
  | FileNotContainsPredicate
  | PathNotPrefixPredicate
  | UnchangedFilesPredicate
  | ForbiddenStatusPredicate
  | SecretScanPredicate
  | CommandPredicate
  | CommandJsonEqualsPredicate
  | VitestFilesPredicate
  | JsonArtifactFieldPredicate
  | SameMachinePredicate
  | PublicOutputScanPredicate
  | NoMeasurementPacketsPredicate
  | PublicationGatePredicate
  | MeasurementSeriesPredicate;

export interface GateSpecEntry {
  predecessors: string[];
  predicates: GatePredicate[];
  excludeFromAll?: boolean;
  /** Evaluating this gate, alone or as a predecessor, never reads the command cache. */
  freshOnly?: boolean;
  /** Outputs this work order needs; see outcomes.ts. */
  consumes?: ConsumeEntry[];
  /** Where the work order records its outcome; without it a passing gate is `completed`. */
  outcome?: OutcomeSource;
}

export interface GateSpec {
  version: number;
  requiredIds: string[];
  excludeFromAll: string[];
  forbiddenScoreboardStatuses: string[];
  scoreboardPath: string;
  gateDir: string;
  gates: Record<string, GateSpecEntry>;
  /** Gates declare `consumes` instead of predecessors and end with an outcome kind. */
  dependencyAware?: boolean;
  /** No gate in this spec reads or writes the command cache. */
  freshOnly?: boolean;
  outputs?: Record<string, OutputDecl>;
  /** Failed repairs after which a `harness_failed` branch stops. */
  repairLimit?: number;
}

export interface PredicateResult {
  name: string;
  passed: boolean;
  reason?: string;
  /** Set when a stored pass for the same input hash was reused instead of running. */
  cached?: true;
}

export interface GateEvalResult {
  id: string;
  passed: boolean;
  exitCode: GateExitCode;
  predicates: PredicateResult[];
  failingReasons: string[];
  outcome?: WorkOrderOutcome;
  outcomeReason?: string;
  consumed?: ResolvedOutput[];
  waitingOn?: string[];
  stoppedBy?: string[];
  recordedStops?: string[];
}

export interface SwarmGateOptions {
  repoRoot: string;
  specPath?: string;
  writeResults?: boolean;
  /** Cancels running commands (their whole process tree) and fails the gate. */
  signal?: AbortSignal;
  /** Command memo for this invocation; runSwarmGate opens it. */
  commandCache?: GateCommandCache;
  /** `use` reads and writes the memo; `fresh` only writes; `audit` also records disagreements. */
  cacheMode?: GateCacheMode;
  auditMismatches?: string[];
  /** Receives one summary line per invocation (swarm:gate prints it to stderr). */
  report?: (line: string) => void;
  /** Concurrent command slots (CPU tokens); defaults to the machine's parallelism. */
  jobs?: number;
  /** Results of commands already started by planCommands, keyed by predicate. */
  planned?: Map<GatePredicate, Promise<PredicateResult>>;
  /** Starts the held commands of a gate whose consumed inputs resolved to run. */
  release?: (gateId: string) => void;
  /** Machine lock shared with measurement series; runSwarmGate uses the default. */
  machineLockDir?: string;
}

type CommandLikePredicate = CommandPredicate | CommandJsonEqualsPredicate | VitestFilesPredicate;

function isCommandLike(predicate: GatePredicate): predicate is CommandLikePredicate {
  return (
    predicate.kind === 'command' ||
    predicate.kind === 'commandJsonEquals' ||
    predicate.kind === 'vitestFiles'
  );
}

function vitestArgv(files: string[]): string[] {
  return ['npx', 'vitest', 'run', ...files];
}

function commandArgv(predicate: CommandLikePredicate): string[] {
  return predicate.kind === 'vitestFiles' ? vitestArgv(predicate.files) : predicate.argv;
}

export type GateCacheMode = 'use' | 'fresh' | 'audit';

export class GateSpecError extends Error {}

function posixRel(rel: string): string {
  return rel.split(path.sep).join('/');
}

function resolveRepoPath(repoRoot: string, rel: string): string {
  return path.resolve(repoRoot, rel);
}

function readJsonFile(absPath: string): unknown {
  const raw = fs.readFileSync(absPath, 'utf8');
  return JSON.parse(raw) as unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function getField(value: unknown, field: string): unknown {
  let current: unknown = value;
  for (const part of field.split('.')) {
    if (!isRecord(current) || !(part in current)) {
      return undefined;
    }
    current = current[part];
  }
  return current;
}

function sha256File(absPath: string): string {
  return createHash('sha256').update(fs.readFileSync(absPath)).digest('hex');
}

function collectSecretValues(): string[] {
  const values: string[] = [];
  for (const name of SECRET_ENV_NAMES) {
    const value = process.env[name];
    if (typeof value === 'string' && value.length >= 8) {
      values.push(value);
    }
  }
  return values;
}

function fileContainsSecret(absPath: string, secrets: string[]): boolean {
  if (!fs.existsSync(absPath) || !fs.statSync(absPath).isFile()) {
    return false;
  }
  const text = fs.readFileSync(absPath, 'utf8');
  return secrets.some((secret) => text.includes(secret));
}

function walkFiles(absRoot: string, acc: string[]): void {
  if (!fs.existsSync(absRoot)) {
    return;
  }
  const stat = fs.statSync(absRoot);
  if (stat.isFile()) {
    acc.push(absRoot);
    return;
  }
  if (!stat.isDirectory()) {
    return;
  }
  for (const entry of fs.readdirSync(absRoot, { withFileTypes: true })) {
    walkFiles(path.join(absRoot, entry.name), acc);
  }
}

function statusLooksForbidden(status: unknown, forbidden: string[]): boolean {
  if (typeof status !== 'string') {
    return false;
  }
  const normalized = status.trim().toLowerCase();
  return forbidden.some((item) => normalized === item.toLowerCase());
}

function collectStatuses(value: unknown, acc: unknown[]): void {
  if (Array.isArray(value)) {
    for (const item of value) {
      collectStatuses(item, acc);
    }
    return;
  }
  if (!isRecord(value)) {
    return;
  }
  if ('status' in value) {
    acc.push(value.status);
  }
  for (const nested of Object.values(value)) {
    collectStatuses(nested, acc);
  }
}

export function loadGateSpec(repoRoot: string, specPath = DEFAULT_SPEC_REL): GateSpec {
  const abs = path.isAbsolute(specPath) ? specPath : resolveRepoPath(repoRoot, specPath);
  if (!fs.existsSync(abs)) {
    throw new GateSpecError(`gate spec missing: ${posixRel(specPath)}`);
  }
  let parsed: unknown;
  try {
    parsed = readJsonFile(abs);
  } catch {
    throw new GateSpecError('gate spec is not valid JSON');
  }
  if (!isRecord(parsed)) {
    throw new GateSpecError('gate spec must be an object');
  }
  if (
    !Array.isArray(parsed.requiredIds) ||
    parsed.requiredIds.some((id) => typeof id !== 'string')
  ) {
    throw new GateSpecError('gate spec requiredIds must be a string array');
  }
  if (!isRecord(parsed.gates)) {
    throw new GateSpecError('gate spec gates must be an object');
  }
  const requiredIds = parsed.requiredIds as string[];
  const dependencyAware = parsed.dependencyAware === true;
  const gates: Record<string, GateSpecEntry> = {};
  for (const [id, entry] of Object.entries(parsed.gates)) {
    if (!isRecord(entry) || !Array.isArray(entry.predicates)) {
      throw new GateSpecError(`gate ${id} is unusable`);
    }
    const predecessors = Array.isArray(entry.predecessors)
      ? entry.predecessors.filter((item): item is string => typeof item === 'string')
      : [];
    if (dependencyAware && predecessors.length > 0) {
      throw new GateSpecError(`gate ${id} uses the blanket predecessor rule; declare consumes`);
    }
    if (entry.consumes !== undefined && !Array.isArray(entry.consumes)) {
      throw new GateSpecError(`gate ${id} consumes must be a list`);
    }
    if (
      entry.outcome !== undefined &&
      !(isRecord(entry.outcome) && typeof entry.outcome.path === 'string')
    ) {
      throw new GateSpecError(`gate ${id} outcome must name a path`);
    }
    gates[id] = {
      predecessors,
      predicates: entry.predicates as GatePredicate[],
      excludeFromAll: entry.excludeFromAll === true,
      freshOnly: entry.freshOnly === true,
      ...(entry.consumes ? { consumes: entry.consumes as ConsumeEntry[] } : {}),
      ...(entry.outcome ? { outcome: entry.outcome as unknown as OutcomeSource } : {}),
    };
  }
  const outputs: Record<string, OutputDecl> = {};
  if (parsed.outputs !== undefined) {
    if (!isRecord(parsed.outputs)) {
      throw new GateSpecError('gate spec outputs must be an object');
    }
    for (const [name, decl] of Object.entries(parsed.outputs)) {
      if (!isRecord(decl) || typeof decl.producer !== 'string' || !(decl.producer in gates)) {
        throw new GateSpecError(`output ${name} names no declared producer gate`);
      }
      if (
        Array.isArray(decl.availableWhen) &&
        decl.availableWhen.some(
          (item) => isRecord(item) && isCommandLike(item as unknown as GatePredicate),
        )
      ) {
        throw new GateSpecError(`output ${name} availableWhen must be file predicates`);
      }
      outputs[name] = decl as unknown as OutputDecl;
    }
  }
  for (const [id, entry] of Object.entries(gates)) {
    let names: string[];
    try {
      names = consumedOutputIds(entry.consumes ?? []);
    } catch (err) {
      throw new GateSpecError(`gate ${id}: ${err instanceof Error ? err.message : 'bad consumes'}`);
    }
    const undeclared = names.filter((name) => !(name in outputs));
    if (undeclared.length > 0) {
      throw new GateSpecError(`gate ${id} consumes undeclared outputs: ${undeclared.join(', ')}`);
    }
  }
  const excludeFromAll = Array.isArray(parsed.excludeFromAll)
    ? parsed.excludeFromAll.filter((id): id is string => typeof id === 'string')
    : [];
  const forbiddenScoreboardStatuses = Array.isArray(parsed.forbiddenScoreboardStatuses)
    ? parsed.forbiddenScoreboardStatuses.filter((item): item is string => typeof item === 'string')
    : [...FORBIDDEN_STATUSES];
  return {
    version: typeof parsed.version === 'number' ? parsed.version : 1,
    requiredIds,
    excludeFromAll,
    forbiddenScoreboardStatuses,
    scoreboardPath:
      typeof parsed.scoreboardPath === 'string' ? parsed.scoreboardPath : DEFAULT_SCOREBOARD_REL,
    gateDir: typeof parsed.gateDir === 'string' ? parsed.gateDir : DEFAULT_GATE_DIR_REL,
    gates,
    ...(dependencyAware ? { dependencyAware } : {}),
    ...(parsed.freshOnly === true ? { freshOnly: true } : {}),
    ...(parsed.outputs !== undefined ? { outputs } : {}),
    ...(typeof parsed.repairLimit === 'number' ? { repairLimit: parsed.repairLimit } : {}),
  };
}

/** Gates whose result this gate reads: predecessors, producers of consumed outputs, quality gates. */
export function gateDependencies(spec: GateSpec, id: string): string[] {
  const entry = spec.gates[id];
  if (!entry) {
    return [];
  }
  const deps = [...entry.predecessors];
  for (const name of consumedOutputIds(entry.consumes ?? [])) {
    const producer = spec.outputs?.[name]?.producer;
    if (producer) {
      deps.push(producer);
    }
  }
  for (const predicate of entry.predicates) {
    if (predicate.kind === 'publicationGate' && Array.isArray(predicate.qualityGates)) {
      deps.push(...predicate.qualityGates);
    }
  }
  return [...new Set(deps)];
}

function specUsableForAll(spec: GateSpec): string | undefined {
  const missing = spec.requiredIds.filter((id) => !(id in spec.gates));
  if (missing.length > 0) {
    return `required ids missing from gates.json: ${missing.join(', ')}`;
  }
  return undefined;
}

function detectCycle(
  spec: GateSpec,
  id: string,
  stack: string[],
  acyclic: Set<string> = new Set(),
): boolean {
  if (stack.includes(id)) {
    return true;
  }
  if (!spec.gates[id] || acyclic.has(id)) {
    return false;
  }
  for (const pred of gateDependencies(spec, id)) {
    if (detectCycle(spec, pred, [...stack, id], acyclic)) {
      return true;
    }
  }
  acyclic.add(id);
  return false;
}

async function evaluatePredicate(
  spec: GateSpec,
  predicate: GatePredicate,
  repoRoot: string,
  signal?: AbortSignal,
  extraEnv?: Readonly<Record<string, string>>,
): Promise<PredicateResult> {
  const name = predicate.name;
  try {
    switch (predicate.kind) {
      case 'artifact': {
        const abs = resolveRepoPath(repoRoot, predicate.path);
        if (!fs.existsSync(abs)) {
          return { name, passed: false, reason: `missing artifact: ${predicate.path}` };
        }
        return { name, passed: true };
      }
      case 'requiredIds': {
        const missing = spec.requiredIds.filter((id) => !(id in spec.gates));
        const extra = Object.keys(spec.gates).filter((id) => !spec.requiredIds.includes(id));
        if (missing.length > 0 || extra.length > 0) {
          return {
            name,
            passed: false,
            reason: `gates.json ids differ from required set (missing: ${missing.join(', ') || 'none'}; extra: ${extra.join(', ') || 'none'})`,
          };
        }
        return { name, passed: true };
      }
      case 'packageScript': {
        const pkgPath = resolveRepoPath(repoRoot, 'package.json');
        if (!fs.existsSync(pkgPath)) {
          return { name, passed: false, reason: 'package.json missing' };
        }
        const pkg = readJsonFile(pkgPath);
        const script =
          isRecord(pkg) && isRecord(pkg.scripts) ? pkg.scripts[predicate.script] : undefined;
        if (typeof script !== 'string' || script.length === 0) {
          return { name, passed: false, reason: `package.json missing script ${predicate.script}` };
        }
        return { name, passed: true };
      }
      case 'packageScriptNoGlob': {
        const pkgPath = resolveRepoPath(repoRoot, 'package.json');
        if (!fs.existsSync(pkgPath)) {
          return { name, passed: false, reason: 'package.json missing' };
        }
        const pkg = readJsonFile(pkgPath);
        const scripts = isRecord(pkg) && isRecord(pkg.scripts) ? pkg.scripts : undefined;
        if (!scripts) {
          return { name, passed: false, reason: 'package.json missing scripts' };
        }
        const globbed = predicate.scripts.filter((scriptName) => {
          const script = scripts[scriptName];
          return typeof script !== 'string' || /[*?[\]]/.test(script);
        });
        if (globbed.length > 0) {
          return {
            name,
            passed: false,
            reason: `swarm script uses a bash glob: ${globbed.join(', ')}`,
          };
        }
        return { name, passed: true };
      }
      case 'jsonEquals': {
        const abs = resolveRepoPath(repoRoot, predicate.path);
        if (!fs.existsSync(abs)) {
          return { name, passed: false, reason: `missing artifact: ${predicate.path}` };
        }
        const actual = getField(readJsonFile(abs), predicate.field);
        if (actual !== predicate.equals) {
          return {
            name,
            passed: false,
            reason: `${predicate.path} field ${predicate.field} is not the required value`,
          };
        }
        return { name, passed: true };
      }
      case 'jsonIn': {
        const abs = resolveRepoPath(repoRoot, predicate.path);
        if (!fs.existsSync(abs)) {
          return { name, passed: false, reason: `missing artifact: ${predicate.path}` };
        }
        const actual = getField(readJsonFile(abs), predicate.field);
        if (!predicate.allowed.some((item) => item === actual)) {
          return {
            name,
            passed: false,
            reason: `${predicate.path} field ${predicate.field} is not an allowed value`,
          };
        }
        return { name, passed: true };
      }
      case 'jsonBoolean': {
        const abs = resolveRepoPath(repoRoot, predicate.path);
        if (!fs.existsSync(abs)) {
          return { name, passed: false, reason: `missing artifact: ${predicate.path}` };
        }
        const actual = getField(readJsonFile(abs), predicate.field);
        if (typeof actual !== 'boolean') {
          return {
            name,
            passed: false,
            reason: `${predicate.path} field ${predicate.field} is not boolean`,
          };
        }
        return { name, passed: true };
      }
      case 'jsonPresent': {
        const abs = resolveRepoPath(repoRoot, predicate.path);
        if (!fs.existsSync(abs)) {
          return { name, passed: false, reason: `missing artifact: ${predicate.path}` };
        }
        const parsed = readJsonFile(abs);
        const missing = predicate.fields.filter((field) => getField(parsed, field) === undefined);
        if (missing.length > 0) {
          return {
            name,
            passed: false,
            reason: `${predicate.path} missing fields: ${missing.join(', ')}`,
          };
        }
        return { name, passed: true };
      }
      case 'jsonNonEmpty': {
        const abs = resolveRepoPath(repoRoot, predicate.path);
        if (!fs.existsSync(abs)) {
          return { name, passed: false, reason: `missing artifact: ${predicate.path}` };
        }
        const actual = getField(readJsonFile(abs), predicate.field);
        const empty =
          actual === undefined ||
          actual === null ||
          actual === '' ||
          (Array.isArray(actual) && actual.length === 0);
        if (empty) {
          return {
            name,
            passed: false,
            reason: `${predicate.path} field ${predicate.field} is empty`,
          };
        }
        return { name, passed: true };
      }
      case 'jsonMapEvery': {
        const abs = resolveRepoPath(repoRoot, predicate.path);
        if (!fs.existsSync(abs)) {
          return { name, passed: false, reason: `missing artifact: ${predicate.path}` };
        }
        const parsed = readJsonFile(abs);
        const map = getField(parsed, predicate.mapField);
        if (!isRecord(map)) {
          return {
            name,
            passed: false,
            reason: `${predicate.path} field ${predicate.mapField} is not an object`,
          };
        }
        let keys = Object.keys(map);
        if (predicate.keysFrom === 'requiredIds' || predicate.keysFrom === 'requiredIdsExcept') {
          const except = new Set(predicate.exceptIds ?? []);
          keys = spec.requiredIds.filter((id) => !except.has(id));
        }
        const failed = keys.filter((key) => {
          const row = map[key];
          if (!isRecord(row)) {
            return true;
          }
          return row[predicate.valueField] !== predicate.equals;
        });
        if (failed.length > 0) {
          return {
            name,
            passed: false,
            reason: `${predicate.path} ${predicate.mapField} failed for: ${failed.join(', ')}`,
          };
        }
        return { name, passed: true };
      }
      case 'fileContains': {
        const abs = resolveRepoPath(repoRoot, predicate.path);
        if (!fs.existsSync(abs)) {
          return { name, passed: false, reason: `missing artifact: ${predicate.path}` };
        }
        const text = fs.readFileSync(abs, 'utf8');
        const missing = predicate.needles.filter((needle) => !text.includes(needle));
        if (missing.length > 0) {
          return {
            name,
            passed: false,
            reason: `${predicate.path} missing required text`,
          };
        }
        return { name, passed: true };
      }
      case 'fileNotContains': {
        const abs = resolveRepoPath(repoRoot, predicate.path);
        if (!fs.existsSync(abs)) {
          return { name, passed: false, reason: `missing artifact: ${predicate.path}` };
        }
        const text = fs.readFileSync(abs, 'utf8');
        const hits = predicate.needles.filter((needle) => text.includes(needle));
        if (hits.length > 0) {
          return {
            name,
            passed: false,
            reason: `${predicate.path} contains forbidden text`,
          };
        }
        return { name, passed: true };
      }
      case 'pathNotPrefix': {
        let candidate = '';
        if (predicate.path && predicate.field) {
          const abs = resolveRepoPath(repoRoot, predicate.path);
          if (!fs.existsSync(abs)) {
            return { name, passed: false, reason: `missing artifact: ${predicate.path}` };
          }
          const value = getField(readJsonFile(abs), predicate.field);
          candidate = typeof value === 'string' ? value : '';
        } else {
          candidate = repoRoot;
        }
        const normalized = candidate.replace(/\\/g, '/');
        if (predicate.prefixes.some((prefix) => normalized.startsWith(prefix))) {
          return { name, passed: false, reason: 'path uses a forbidden prefix' };
        }
        return { name, passed: true };
      }
      case 'unchangedFiles': {
        for (const file of predicate.files) {
          const abs = resolveRepoPath(repoRoot, file.path);
          if (!fs.existsSync(abs)) {
            return { name, passed: false, reason: `missing artifact: ${file.path}` };
          }
          if (sha256File(abs) !== file.sha256) {
            return { name, passed: false, reason: `${file.path} changed` };
          }
        }
        return { name, passed: true };
      }
      case 'forbiddenStatus': {
        const abs = resolveRepoPath(repoRoot, predicate.path);
        if (!fs.existsSync(abs)) {
          return { name, passed: true };
        }
        const parsed = readJsonFile(abs);
        const statuses: unknown[] = [];
        collectStatuses(parsed, statuses);
        const hit = statuses.find((status) =>
          statusLooksForbidden(status, spec.forbiddenScoreboardStatuses),
        );
        if (hit !== undefined) {
          return { name, passed: false, reason: 'forbidden scoreboard status present' };
        }
        const text = fs.readFileSync(abs, 'utf8').toLowerCase();
        if (text.includes('found an error so continuing')) {
          return { name, passed: false, reason: 'forbidden continuation status present' };
        }
        return { name, passed: true };
      }
      case 'secretScan': {
        const secrets = collectSecretValues();
        if (secrets.length === 0) {
          return { name, passed: true };
        }
        for (const rel of predicate.paths) {
          const files: string[] = [];
          walkFiles(resolveRepoPath(repoRoot, rel), files);
          if (files.some((file) => fileContainsSecret(file, secrets))) {
            return { name, passed: false, reason: `secret value found in ${rel}` };
          }
        }
        return { name, passed: true };
      }
      case 'command': {
        if (!Array.isArray(predicate.argv) || predicate.argv.length === 0) {
          return { name, passed: false, reason: 'command argv is empty' };
        }
        const timeoutMs = predicate.timeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS;
        const result = await execBounded(predicate.argv, {
          cwd: repoRoot,
          extraEnv,
          timeoutMs,
          signal,
        });
        if (result.status !== 0 || result.timedOut || result.aborted) {
          return { name, passed: false, reason: describeFailure(result, timeoutMs) };
        }
        return { name, passed: true };
      }
      case 'vitestFiles': {
        if (!Array.isArray(predicate.files) || predicate.files.length === 0) {
          return { name, passed: false, reason: 'vitestFiles lists no files' };
        }
        const timeoutMs = predicate.timeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS;
        const argv = vitestArgv(predicate.files);
        const result = await execBounded(argv, { cwd: repoRoot, extraEnv, timeoutMs, signal });
        if (result.status !== 0 || result.timedOut || result.aborted) {
          return { name, passed: false, reason: describeFailure(result, timeoutMs) };
        }
        return { name, passed: true };
      }
      case 'commandJsonEquals': {
        if (!Array.isArray(predicate.argv) || predicate.argv.length === 0) {
          return { name, passed: false, reason: 'command argv is empty' };
        }
        const timeoutMs = predicate.timeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS;
        const result = await execBounded(predicate.argv, {
          cwd: repoRoot,
          extraEnv,
          timeoutMs,
          signal,
        });
        if (result.status !== 0 || result.timedOut || result.aborted) {
          return { name, passed: false, reason: describeFailure(result, timeoutMs) };
        }
        const last = result.stdout
          .split('\n')
          .filter((line) => line.trim().length > 0)
          .pop();
        let parsed: unknown;
        try {
          parsed = JSON.parse(last ?? '');
        } catch {
          return { name, passed: false, reason: 'command did not print a JSON result line' };
        }
        if (getField(parsed, predicate.field) !== predicate.equals) {
          return {
            name,
            passed: false,
            reason: `command output field ${predicate.field} is not the required value`,
          };
        }
        return { name, passed: true };
      }
      case 'jsonArtifactField': {
        const abs = resolveRepoPath(repoRoot, predicate.path);
        if (!fs.existsSync(abs)) {
          return { name, passed: false, reason: `missing artifact: ${predicate.path}` };
        }
        const value = getField(readJsonFile(abs), predicate.field);
        if (typeof value !== 'string' || value.length === 0) {
          return {
            name,
            passed: false,
            reason: `${predicate.path} field ${predicate.field} is not a path`,
          };
        }
        const target = path.isAbsolute(value) ? value : resolveRepoPath(repoRoot, value);
        if (!fs.existsSync(target)) {
          return { name, passed: false, reason: `missing artifact: ${value}` };
        }
        return { name, passed: true };
      }
      case 'sameMachine': {
        if (!Array.isArray(predicate.paths) || predicate.paths.length === 0) {
          return { name, passed: false, reason: 'sameMachine paths are empty' };
        }
        const live = readMachineIdentity();
        const targets = [...predicate.paths];
        for (const root of predicate.claimRoots ?? []) {
          const files: string[] = [];
          walkFiles(resolveRepoPath(repoRoot, root), files);
          for (const file of files.filter((item) => item.endsWith('.json')).sort()) {
            const value = readJsonFile(file);
            const recorded = getField(value, predicate.field);
            if (
              getField(value, 'sameMachineClaimed') === true ||
              (recorded !== undefined && recorded !== 'unproven')
            ) {
              targets.push(posixRel(path.relative(repoRoot, file)));
            }
          }
        }
        for (const rel of targets) {
          const abs = resolveRepoPath(repoRoot, rel);
          if (!fs.existsSync(abs)) {
            return { name, passed: false, reason: `missing artifact: ${rel}` };
          }
          const relation = compareIdentities(getField(readJsonFile(abs), predicate.field), live);
          if (relation !== 'same') {
            return {
              name,
              passed: false,
              reason: `${rel} ${predicate.field} is ${relation === 'different' ? 'a different machine' : 'unproven'}`,
            };
          }
        }
        return { name, passed: true };
      }
      case 'publicOutputScan': {
        const rels = [...(predicate.paths ?? [])];
        if (predicate.publishSet) {
          const abs = resolveRepoPath(repoRoot, predicate.publishSet.from);
          if (!fs.existsSync(abs)) {
            return {
              name,
              passed: false,
              reason: `missing artifact: ${predicate.publishSet.from}`,
            };
          }
          const set = getField(readJsonFile(abs), predicate.publishSet.field);
          if (!Array.isArray(set)) {
            return {
              name,
              passed: false,
              reason: `${predicate.publishSet.from} field ${predicate.publishSet.field} is not a list`,
            };
          }
          for (const item of set) {
            const rel = typeof item === 'string' ? item : isRecord(item) ? item.path : undefined;
            if (typeof rel !== 'string' || rel.length === 0) {
              return { name, passed: false, reason: 'publish set entry has no path' };
            }
            rels.push(rel);
          }
        }
        if (rels.length === 0) {
          return { name, passed: false, reason: 'publish set is empty' };
        }
        const dirty: string[] = [];
        for (const rel of rels) {
          const files: string[] = [];
          const abs = resolveRepoPath(repoRoot, rel);
          if (!fs.existsSync(abs)) {
            return { name, passed: false, reason: `missing artifact: ${rel}` };
          }
          walkFiles(abs, files);
          for (const file of files.sort()) {
            const leaks = scanPublicFile(file);
            if (leaks.length > 0) {
              dirty.push(`${posixRel(path.relative(repoRoot, file))}: ${summarizeLeaks(leaks)}`);
            }
          }
        }
        if (dirty.length > 0) {
          const more = dirty.length > 5 ? `; and ${dirty.length - 5} more files` : '';
          return {
            name,
            passed: false,
            reason: `machine-identifying text in the publish set: ${dirty.slice(0, 5).join('; ')}${more}`,
          };
        }
        return { name, passed: true };
      }
      case 'noMeasurementPackets': {
        for (const rel of predicate.roots) {
          const abs = resolveRepoPath(repoRoot, rel);
          if (!fs.existsSync(abs)) {
            continue;
          }
          const files: string[] = [];
          walkFiles(abs, files);
          if (files.length > 0) {
            return { name, passed: false, reason: `measurement packet exists under ${rel}` };
          }
        }
        return { name, passed: true };
      }
      case 'measurementSeries': {
        if (!Array.isArray(predicate.paths) || predicate.paths.length === 0) {
          return { name, passed: false, reason: 'measurementSeries paths are empty' };
        }
        for (const rel of predicate.paths) {
          const abs = resolveRepoPath(repoRoot, rel);
          if (!fs.existsSync(abs)) {
            return { name, passed: false, reason: `series log missing: ${rel}` };
          }
          const reasons = checkSeriesLog(fs.readFileSync(abs, 'utf8'));
          if (reasons.length > 0) {
            return { name, passed: false, reason: `${rel}: ${reasons.join('; ')}` };
          }
        }
        return { name, passed: true };
      }
      default: {
        return { name, passed: false, reason: 'unknown predicate kind' };
      }
    }
  } catch {
    return { name, passed: false, reason: `${name} could not be evaluated` };
  }
}

interface VitestReport {
  testResults?: Array<{ name?: unknown; status?: unknown }>;
}

function readVitestReport(file: string): VitestReport | undefined {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as VitestReport;
  } catch {
    return undefined;
  }
}

/**
 * The verdict for `predicate` from a whole-suite report, or undefined when the
 * report is missing, unreadable, or does not give every file a pass/fail
 * status (the files then run on their own).
 */
function vitestReportVerdict(
  report: VitestReport | undefined,
  repoRoot: string,
  predicate: VitestFilesPredicate,
): PredicateResult | undefined {
  if (!report || !Array.isArray(report.testResults)) {
    return undefined;
  }
  const roots = [path.resolve(repoRoot), fs.realpathSync.native(repoRoot)];
  const statuses = new Map<string, string>();
  for (const entry of report.testResults) {
    if (typeof entry.name !== 'string' || typeof entry.status !== 'string') {
      continue;
    }
    for (const root of roots) {
      const rel = path.relative(root, entry.name);
      if (!rel.startsWith('..') && !path.isAbsolute(rel)) {
        statuses.set(posixRel(rel), entry.status);
      }
    }
  }
  const failed: string[] = [];
  for (const file of predicate.files) {
    const status = statuses.get(posixRel(path.normalize(file)));
    if (status !== 'passed' && status !== 'failed') {
      return undefined;
    }
    if (status === 'failed') {
      failed.push(file);
    }
  }
  return failed.length === 0
    ? { name: predicate.name, passed: true }
    : {
        name: predicate.name,
        passed: false,
        reason: `vitest files failed in the suite run: ${failed.join(', ')}`,
      };
}

function commandKeyInput(
  predicate: CommandLikePredicate,
): Parameters<GateCommandCache['keyFor']>[0] {
  return {
    kind: predicate.kind,
    argv: commandArgv(predicate),
    timeoutMs: predicate.timeoutMs,
    field: predicate.kind === 'commandJsonEquals' ? predicate.field : undefined,
    equals: predicate.kind === 'commandJsonEquals' ? predicate.equals : undefined,
    inputs: predicate.inputs,
  };
}

interface CommandRun {
  /** Appended to a `vitestReport` command's argv (never part of its cache key). */
  extraArgs?: string[];
  /** The suite report a `vitestFiles` predicate may read its verdict from. */
  report?: () => VitestReport | undefined;
  onReportVerdict?: () => void;
  /** Added to the command's environment; a measurement passes its series lock token. */
  extraEnv?: Readonly<Record<string, string>>;
}

async function evaluateCommandPredicate(
  spec: GateSpec,
  gateId: string,
  predicate: CommandLikePredicate,
  options: SwarmGateOptions,
  run: CommandRun = {},
): Promise<PredicateResult> {
  const execute = async (): Promise<PredicateResult> => {
    if (predicate.kind === 'vitestFiles' && run.report) {
      const verdict = vitestReportVerdict(run.report(), options.repoRoot, predicate);
      if (verdict) {
        run.onReportVerdict?.();
        return verdict;
      }
    }
    const target =
      predicate.kind === 'command' && run.extraArgs
        ? { ...predicate, argv: [...predicate.argv, ...run.extraArgs] }
        : predicate;
    return evaluatePredicate(spec, target, options.repoRoot, options.signal, run.extraEnv);
  };
  const cache = options.commandCache;
  const argv = commandArgv(predicate);
  if (!cache || !Array.isArray(argv) || !isCacheableArgv(argv) || predicate.measurement) {
    if (cache) {
      cache.stats.volatile += 1;
    }
    return execute();
  }
  const mode = options.cacheMode ?? 'use';
  const key = cache.keyFor(commandKeyInput(predicate));
  const prior = cache.lookup(key);
  if (mode === 'use' && prior) {
    cache.stats.hits += 1;
    return { name: predicate.name, passed: true, cached: true };
  }
  const started = Date.now();
  const result = await execute();
  cache.stats.ran += 1;
  if (result.passed) {
    cache.store(key, argv, Date.now() - started);
  } else if (mode === 'audit' && prior) {
    options.auditMismatches?.push(`${gateId}/${predicate.name}`);
  }
  return result;
}

function defaultJobs(): number {
  return typeof os.availableParallelism === 'function'
    ? os.availableParallelism()
    : os.cpus().length;
}

const MEASUREMENT_ATTEMPTS = 3;

/**
 * Runs a planned command under the machine lock: shared for ordinary commands,
 * exclusive for a measurement, which is also rerun when a VM pause hits it.
 */
async function onMachine(
  predicate: CommandLikePredicate,
  label: string,
  options: SwarmGateOptions,
  run: (extraEnv?: Readonly<Record<string, string>>) => Promise<PredicateResult>,
): Promise<PredicateResult> {
  const dir = options.machineLockDir;
  const lockOptions = {
    dir,
    label: `swarm:gate ${label}`,
    signal: options.signal,
    onWait: (message: string) => options.report?.(`swarm:gate ${label} ${message}`),
  };
  let release: (() => void) | undefined;
  let extraEnv: Record<string, string> | undefined;
  try {
    if (dir !== undefined && predicate.measurement) {
      const lock = await acquireExclusive(lockOptions);
      release = lock.release;
      extraEnv = { [MEASUREMENT_SERIES_ENV]: lock.owner.token };
    } else if (dir !== undefined) {
      release = (await acquireShared(lockOptions)).release;
    }
    if (!predicate.measurement) {
      return await run();
    }
    let reasons: string[] = [];
    for (let attempt = 1; attempt <= MEASUREMENT_ATTEMPTS; attempt += 1) {
      const before = await sampleClocks();
      const result = await run(extraEnv);
      const assessment = assessRun(before, await sampleClocks());
      if (!assessment.contaminated) {
        return result;
      }
      reasons = assessment.reasons;
    }
    return {
      name: predicate.name,
      passed: false,
      reason: `measurement contaminated on all ${MEASUREMENT_ATTEMPTS} attempts: ${reasons.join('; ')}`,
    };
  } catch (err) {
    return {
      name: predicate.name,
      passed: false,
      reason: err instanceof Error ? err.message : 'machine lock unavailable',
    };
  } finally {
    release?.();
  }
}

interface CommandPlan {
  results: Map<GatePredicate, Promise<PredicateResult>>;
  readonly jobs: number;
  reportVerdicts: number;
  /** Commands of gates whose consumed inputs never resolved to run. */
  held(): number;
  /** Queues the commands of a gate that `consumes` once its inputs resolve to run. */
  release(gateId: string): void;
  /** Waits for every started command, then removes the temporary report. */
  finish(): Promise<void>;
}

/**
 * Starts every command-like predicate of `roots` and the gates they depend on
 * (predecessors, producers of consumed outputs, quality gates) on a TaskPool,
 * in the order a serial evaluation would reach them. Commands of a gate that
 * `consumes` outputs are held until evaluateGate releases them, so a gate that
 * waits or stops on its inputs never runs its own commands.
 */
function planCommands(spec: GateSpec, roots: string[], options: SwarmGateOptions): CommandPlan {
  const order: Array<[string, CommandLikePredicate]> = [];
  const seen = new Set<string>();
  const gatedOnInputs = (id: string): boolean => (spec.gates[id]?.consumes?.length ?? 0) > 0;
  const visit = (id: string): void => {
    const entry = spec.gates[id];
    if (seen.has(id) || !entry || detectCycle(spec, id, [])) {
      return;
    }
    seen.add(id);
    for (const dep of gateDependencies(spec, id)) {
      visit(dep);
    }
    for (const predicate of entry.predicates) {
      if (isCommandLike(predicate)) {
        order.push([id, predicate]);
      }
    }
  };
  for (const root of roots) {
    visit(root);
  }

  const cache = options.commandCache;
  const reusable = (predicate: CommandLikePredicate): boolean =>
    (options.cacheMode ?? 'use') === 'use' &&
    cache !== undefined &&
    !predicate.measurement &&
    isCacheableArgv(commandArgv(predicate)) &&
    cache.lookup(cache.keyFor(commandKeyInput(predicate))) !== undefined;
  const producer = order.findIndex(
    ([gateId, predicate]) =>
      predicate.kind === 'command' &&
      predicate.vitestReport === true &&
      !reusable(predicate) &&
      !gatedOnInputs(gateId),
  );
  const reportDir =
    producer >= 0 ? fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-gate-vitest-')) : undefined;
  const reportFile = reportDir ? path.join(reportDir, 'report.json') : undefined;

  const pool = new TaskPool<PredicateResult>(options.jobs ?? defaultJobs());
  const waiting = new Map<string, Array<[CommandLikePredicate, number]>>();
  const plan: CommandPlan = {
    results: new Map(),
    jobs: pool.size,
    reportVerdicts: 0,
    held: () => [...waiting.values()].reduce((sum, list) => sum + list.length, 0),
    release: (gateId) => {
      const list = waiting.get(gateId);
      waiting.delete(gateId);
      for (const [predicate, index] of list ?? []) {
        start(gateId, predicate, index);
      }
    },
    finish: async () => {
      await Promise.allSettled(plan.results.values());
      if (reportDir) {
        fs.rmSync(reportDir, { recursive: true, force: true });
      }
    },
  };
  const start = (gateId: string, predicate: CommandLikePredicate, index: number): void => {
    const readsReport =
      reportFile !== undefined && predicate.kind === 'vitestFiles' && !reusable(predicate);
    const result = pool.add({
      id: `${index}:${gateId}/${predicate.name}`,
      cpu: predicate.cpu,
      lock: predicate.lock,
      exclusive: predicate.measurement === true,
      after: readsReport ? [`${producer}:${order[producer]![0]}/${order[producer]![1].name}`] : [],
      run: () =>
        onMachine(predicate, `${gateId}/${predicate.name}`, options, (extraEnv) =>
          evaluateCommandPredicate(spec, gateId, predicate, options, {
            extraEnv,
            extraArgs:
              index === producer
                ? ['--', '--reporter=default', '--reporter=json', `--outputFile.json=${reportFile}`]
                : undefined,
            report: readsReport ? () => readVitestReport(reportFile) : undefined,
            onReportVerdict: () => {
              plan.reportVerdicts += 1;
            },
          }),
        ),
    });
    result.catch(() => undefined);
    plan.results.set(predicate, result);
  };
  order.forEach(([gateId, predicate], index) => {
    if (gatedOnInputs(gateId)) {
      waiting.set(gateId, [...(waiting.get(gateId) ?? []), [predicate, index]]);
    } else {
      start(gateId, predicate, index);
    }
  });
  return plan;
}

function failResult(id: string, exitCode: GateExitCode, reason: string): GateEvalResult {
  return {
    id,
    passed: false,
    exitCode,
    predicates: [{ name: 'spec', passed: false, reason }],
    failingReasons: [reason],
  };
}

const inFlight = new WeakMap<Map<string, GateEvalResult>, Map<string, Promise<GateEvalResult>>>();

/**
 * Concurrent evaluations sharing `cache` share one evaluation per gate, so a
 * producer read by several consumers runs once.
 */
export function evaluateGate(
  id: string,
  options: SwarmGateOptions,
  spec?: GateSpec,
  cache: Map<string, GateEvalResult> = new Map(),
  stack: string[] = [],
): Promise<GateEvalResult> {
  const cached = cache.get(id);
  if (cached) {
    return Promise.resolve(cached);
  }
  if (stack.includes(id)) {
    return Promise.resolve(failResult(id, 2, `predecessor cycle involving ${id}`));
  }
  let running = inFlight.get(cache);
  if (!running) {
    running = new Map();
    inFlight.set(cache, running);
  }
  const pending = running.get(id);
  if (pending) {
    return pending;
  }
  const evaluation = evaluateGateOnce(id, options, spec, cache, stack);
  running.set(id, evaluation);
  return evaluation;
}

async function evaluateGateOnce(
  id: string,
  options: SwarmGateOptions,
  spec: GateSpec | undefined,
  cache: Map<string, GateEvalResult>,
  stack: string[],
): Promise<GateEvalResult> {
  let loaded: GateSpec;
  try {
    loaded = spec ?? loadGateSpec(options.repoRoot, options.specPath);
  } catch (err) {
    const reason = err instanceof Error ? err.message : 'gate spec unusable';
    return failResult(id, 2, reason);
  }
  if (!(id in loaded.gates)) {
    return failResult(id, 2, `unknown gate id: ${id}`);
  }
  if (detectCycle(loaded, id, [])) {
    return failResult(id, 2, `predecessor cycle involving ${id}`);
  }
  if (stack.includes(id)) {
    return failResult(id, 2, `predecessor cycle involving ${id}`);
  }

  const entry = loaded.gates[id]!;
  const predicates: PredicateResult[] = [];
  const ctx = outputContext(loaded, options, cache, [...stack, id]);

  for (const predId of entry.predecessors) {
    const pred = await evaluateGate(predId, options, loaded, cache, [...stack, id]);
    const passed = pred.exitCode === 0;
    predicates.push({
      name: `predecessor:${predId}`,
      passed,
      reason: passed ? undefined : `predecessor ${predId} did not recompute to exit 0`,
    });
  }

  let consumption: ConsumptionResult | undefined;
  if (entry.consumes) {
    try {
      consumption = await resolveConsumes(entry.consumes, ctx);
    } catch (err) {
      return failResult(id, 2, err instanceof Error ? err.message : `consumes of ${id} unusable`);
    }
    const consumed = {
      consumed: consumption.consumed,
      waitingOn: consumption.waitingOn,
      stoppedBy: consumption.stoppedBy,
      recordedStops: consumption.recordedStops,
    };
    if (consumption.decision !== 'run') {
      const stopped = consumption.decision === 'stop';
      const why = (name: string) =>
        consumption!.consumed.find((item) => item.output === name)?.reason ?? 'missing';
      const reason = stopped
        ? `input ${consumption.stoppedBy.join(', ')} ended ${consumption.stopKind}; branch stopped`
        : `waiting on ${consumption.waitingOn.map((name) => `${name} (${why(name)})`).join('; ')}`;
      const result: GateEvalResult = {
        id,
        passed: stopped,
        exitCode: stopped ? 0 : 1,
        predicates: [{ name: 'consumes', passed: stopped, reason: stopped ? undefined : reason }],
        failingReasons: stopped ? [] : [reason],
        ...(stopped ? { outcome: consumption.stopKind, outcomeReason: reason } : {}),
        ...consumed,
      };
      cache.set(id, result);
      return result;
    }
    if (entry.consumes.length > 0) {
      predicates.push({ name: 'consumes', passed: true });
      options.release?.(id);
    }
  }

  for (const predicate of entry.predicates) {
    if (predicate.kind === 'publicationGate') {
      try {
        predicates.push(await evaluatePublication(predicate, ctx));
      } catch (err) {
        return failResult(id, 2, err instanceof Error ? err.message : `${id} publication unusable`);
      }
      continue;
    }
    const planned = options.planned?.get(predicate);
    predicates.push(
      planned
        ? await planned
        : isCommandLike(predicate)
          ? await evaluateCommandPredicate(loaded, id, predicate, options)
          : await evaluatePredicate(loaded, predicate, options.repoRoot, options.signal),
    );
  }

  let outcome: WorkOrderOutcome | undefined;
  let outcomeReason: string | undefined;
  if (entry.outcome) {
    const recorded = readRecordedOutcome(options.repoRoot, entry.outcome);
    if (!recorded.kind) {
      predicates.push({ name: 'outcome', passed: false, reason: recorded.error });
    } else if (recorded.kind === 'harness_failed') {
      const limit = loaded.repairLimit ?? DEFAULT_REPAIR_LIMIT;
      const repairs = recorded.repairs ?? 0;
      outcome = 'harness_failed';
      outcomeReason =
        repairs >= limit
          ? `harness_failed after ${repairs} failed repairs; branch stopped`
          : `harness_failed (${repairs} of ${limit} repairs used); repair and rerun`;
      predicates.push({ name: 'outcome', passed: false, reason: outcomeReason });
    } else {
      outcome = recorded.kind;
      outcomeReason = recorded.reason;
      predicates.push({ name: 'outcome', passed: true });
    }
  } else if (loaded.dependencyAware || entry.consumes) {
    outcome = BASELINE_OUTCOME;
  }

  const scoreboardAbs = resolveRepoPath(options.repoRoot, loaded.scoreboardPath);
  if (fs.existsSync(scoreboardAbs)) {
    predicates.push(
      await evaluatePredicate(
        loaded,
        {
          name: 'forbidden_scoreboard_status',
          kind: 'forbiddenStatus',
          path: loaded.scoreboardPath,
        },
        options.repoRoot,
      ),
    );
  }

  const failingReasons = predicates
    .filter((item) => !item.passed)
    .map((item) => item.reason ?? item.name);
  const specFailure = predicates.some(
    (item) => !item.passed && (item.reason ?? '').includes('unusable'),
  );
  const exitCode: GateExitCode = failingReasons.length === 0 ? 0 : specFailure ? 2 : 1;
  const keepOutcome = exitCode === 0 || outcome === 'harness_failed';
  const result: GateEvalResult = {
    id,
    passed: exitCode === 0,
    exitCode,
    predicates,
    failingReasons,
    ...(outcome && keepOutcome ? { outcome } : {}),
    ...(outcomeReason && keepOutcome ? { outcomeReason } : {}),
    ...(consumption
      ? {
          consumed: consumption.consumed,
          waitingOn: consumption.waitingOn,
          stoppedBy: consumption.stoppedBy,
          recordedStops: consumption.recordedStops,
        }
      : {}),
  };
  cache.set(id, result);
  return result;
}

function readRecordedOutcome(
  repoRoot: string,
  source: OutcomeSource,
): ReturnType<typeof readOutcomeRecord> {
  const abs = resolveRepoPath(repoRoot, source.path);
  if (!fs.existsSync(abs)) {
    return { error: `missing artifact: ${source.path}` };
  }
  try {
    const value = selectField(readJsonFile(abs), source.field ?? 'outcome');
    const parsed = readOutcomeRecord(value);
    return parsed.error ? { error: `${source.path}: ${parsed.error}` } : parsed;
  } catch {
    return { error: `${source.path} is not valid JSON` };
  }
}

const outputMemos = new WeakMap<Map<string, GateEvalResult>, OutputContext['memo']>();

function outputContext(
  spec: GateSpec,
  options: SwarmGateOptions,
  cache: Map<string, GateEvalResult>,
  stack: string[],
): OutputContext {
  let memo = outputMemos.get(cache);
  if (!memo) {
    memo = new Map();
    outputMemos.set(cache, memo);
  }
  return {
    repoRoot: options.repoRoot,
    outputs: spec.outputs ?? {},
    memo,
    evaluateGate: (gate) => evaluateGate(gate, options, spec, cache, stack),
    checkPredicates: async (list) => {
      for (const predicate of list) {
        const result = await evaluatePredicate(
          spec,
          predicate as GatePredicate,
          options.repoRoot,
          options.signal,
        );
        if (!result.passed) {
          return result;
        }
      }
      return { passed: true };
    },
  };
}

export async function evaluateAll(
  options: SwarmGateOptions,
  loaded?: GateSpec,
): Promise<{
  exitCode: GateExitCode;
  results: GateEvalResult[];
  failingReasons: string[];
}> {
  let spec: GateSpec;
  try {
    spec = loaded ?? loadGateSpec(options.repoRoot, options.specPath);
  } catch (err) {
    const reason = err instanceof Error ? err.message : 'gate spec unusable';
    return { exitCode: 2, results: [], failingReasons: [reason] };
  }
  const unusable = specUsableForAll(spec);
  if (unusable) {
    return { exitCode: 2, results: [], failingReasons: [unusable] };
  }
  const cache = new Map<string, GateEvalResult>();
  const ids = spec.requiredIds.filter((id) => !spec.excludeFromAll.includes(id));
  const results: GateEvalResult[] = [];
  if (spec.dependencyAware) {
    // Independent branches resolve their inputs and release their commands concurrently.
    results.push(...(await Promise.all(ids.map((id) => evaluateGate(id, options, spec, cache)))));
  } else {
    for (const id of ids) {
      results.push(await evaluateGate(id, options, spec, cache));
    }
  }
  const failingReasons = results.flatMap((result) =>
    result.exitCode === 0 ? [] : [`${result.id}: ${result.failingReasons.join('; ')}`],
  );
  const exitCode: GateExitCode = results.every((result) => result.exitCode === 0)
    ? 0
    : results.some((result) => result.exitCode === 2)
      ? 2
      : 1;
  return { exitCode, results, failingReasons };
}

export function writeGateResult(repoRoot: string, spec: GateSpec, result: GateEvalResult): string {
  const dir = resolveRepoPath(repoRoot, spec.gateDir);
  fs.mkdirSync(dir, { recursive: true });
  const outPath = path.join(dir, `${result.id}.json`);
  const payload = {
    id: result.id,
    passed: result.passed,
    exitCode: result.exitCode,
    ...(result.outcome ? { outcome: result.outcome } : {}),
    ...(result.outcomeReason ? { outcomeReason: result.outcomeReason } : {}),
    predicates: result.predicates.map((item) => item.name),
    predicateResults: result.predicates,
    failingReasons: result.failingReasons,
    ...(result.consumed
      ? {
          consumed: result.consumed,
          waitingOn: result.waitingOn ?? [],
          stoppedBy: result.stoppedBy ?? [],
          recordedStops: result.recordedStops ?? [],
        }
      : {}),
  };
  fs.writeFileSync(outPath, `${JSON.stringify(payload, null, 2)}\n`);
  return outPath;
}

function ciEnvironment(): boolean {
  const value = (process.env.CI ?? '').trim().toLowerCase();
  return value.length > 0 && value !== 'false' && value !== '0';
}

/** `roots` plus every gate they transitively depend on. */
export function gateClosure(spec: GateSpec, roots: string[]): string[] {
  const seen = new Set<string>();
  const stack = [...roots];
  while (stack.length > 0) {
    const gate = stack.pop()!;
    if (seen.has(gate)) {
      continue;
    }
    seen.add(gate);
    stack.push(...gateDependencies(spec, gate));
  }
  return [...seen];
}

export async function runSwarmGate(
  argv: string[],
  options: SwarmGateOptions,
): Promise<GateExitCode> {
  const repoRoot = options.repoRoot;
  let id: string | undefined;
  let all = false;
  let freshFlag = false;
  let audit = false;
  let jobs = options.jobs;
  let specPath = options.specPath;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--') {
      continue;
    }
    if (arg === '--spec' && argv[i + 1]) {
      specPath = argv[++i];
    } else if (arg === '--fresh') {
      freshFlag = true;
    } else if (arg === '--audit-cache') {
      audit = true;
    } else if (arg === '--all') {
      all = true;
    } else if (arg === '--id' && argv[i + 1]) {
      id = argv[++i];
    } else if (arg === '--jobs' && /^[1-9][0-9]*$/.test(argv[i + 1] ?? '')) {
      jobs = Number(argv[++i]);
    } else if (arg === '--help' || arg === '-h') {
      return 0;
    } else {
      return 2;
    }
  }
  if (all === Boolean(id)) {
    return 2;
  }

  let spec: GateSpec;
  try {
    spec = loadGateSpec(repoRoot, specPath);
  } catch {
    return 2;
  }

  const write = options.writeResults !== false;
  const untracked = [spec.gateDir, CACHE_DIR_REL];
  const top = gitToplevel(repoRoot);
  const before = snapshotWorktree(repoRoot, untracked, top);
  const hermeticReason = (): string | undefined => {
    if (!before) {
      return undefined;
    }
    const after = snapshotWorktree(repoRoot, untracked, top);
    const changed = after ? diffSnapshots(before, after) : ['<working tree unreadable>'];
    if (changed.length === 0) {
      return undefined;
    }
    const shown = changed.slice(0, 10).join(', ');
    const more = changed.length > 10 ? ` and ${changed.length - 10} more` : '';
    return `validation modified the working tree: ${shown}${more}`;
  };

  const roots = all
    ? spec.requiredIds.filter((gate) => !spec.excludeFromAll.includes(gate))
    : [id!];
  const freshOnly = gateClosure(spec, roots).filter((gate) => spec.gates[gate]?.freshOnly);
  const cacheMode: GateCacheMode = audit
    ? 'audit'
    : freshFlag || ciEnvironment() || freshOnly.length > 0
      ? 'fresh'
      : 'use';
  const commandCache = spec.freshOnly
    ? undefined
    : GateCommandCache.open(repoRoot, spec.gateDir, SECRET_ENV_NAMES, { top, snapshot: before });
  const auditMismatches: string[] = [];
  const evalOptions: SwarmGateOptions = {
    repoRoot,
    specPath,
    signal: options.signal,
    commandCache,
    cacheMode,
    auditMismatches,
    jobs,
    report: options.report,
    machineLockDir: options.machineLockDir ?? defaultMachineLockDir(),
  };
  const plan = planCommands(spec, roots, evalOptions);
  evalOptions.planned = plan.results;
  evalOptions.release = plan.release;
  const settle = async (): Promise<void> => {
    await plan.finish();
    const held = plan.held();
    options.report?.(
      `swarm:gate schedule: ${plan.jobs} jobs, ${plan.results.size} commands, ${plan.reportVerdicts} vitest verdicts read from the suite report` +
        (held > 0 ? `, ${held} held on unmet inputs` : ''),
    );
  };
  const cacheFailure = (): string | undefined => {
    if (spec.freshOnly) {
      options.report?.('swarm:gate cache off (spec freshOnly): every command ran fresh');
    } else if (commandCache) {
      const why =
        cacheMode === 'fresh' && freshOnly.length > 0
          ? ` (freshOnly: ${freshOnly.join(', ')})`
          : cacheMode === 'fresh' && !freshFlag
            ? ' (CI)'
            : '';
      const { hits, ran, stored, volatile } = commandCache.stats;
      options.report?.(
        `swarm:gate cache ${cacheMode}${why}: ${hits} reused, ${ran} ran, ${stored} stored, ${volatile} never cached`,
      );
    }
    if (auditMismatches.length === 0) {
      return undefined;
    }
    commandCache?.clear();
    return `cache audit: stored pass disagrees with a fresh run for ${auditMismatches.join(', ')}; cache cleared`;
  };

  if (all) {
    const evaluated = await evaluateAll(evalOptions, spec);
    await settle();
    const hermetic = hermeticReason();
    const audited = cacheFailure();
    const allPredicates: PredicateResult[] = evaluated.results.map((result) => ({
      name: result.id,
      passed: result.exitCode === 0,
      reason: result.failingReasons[0],
    }));
    let exitCode = evaluated.exitCode;
    const failingReasons = [...evaluated.failingReasons];
    if (hermetic) {
      allPredicates.push({ name: 'hermetic_validation', passed: false, reason: hermetic });
      failingReasons.push(hermetic);
      exitCode = exitCode === 2 ? 2 : 1;
    }
    if (audited) {
      allPredicates.push({ name: 'cache_audit', passed: false, reason: audited });
      failingReasons.push(audited);
      exitCode = exitCode === 2 ? 2 : 1;
    }
    if (write) {
      for (const result of evaluated.results) {
        writeGateResult(repoRoot, spec, result);
      }
      writeGateResult(repoRoot, spec, {
        id: 'all',
        passed: exitCode === 0,
        exitCode,
        predicates: allPredicates,
        failingReasons,
      });
    }
    return exitCode;
  }

  let result = await evaluateGate(id!, evalOptions, spec);
  await settle();
  const hermetic = hermeticReason();
  const audited = cacheFailure();
  for (const [name, reason] of [
    ['hermetic_validation', hermetic],
    ['cache_audit', audited],
  ] as const) {
    if (reason) {
      result = {
        ...result,
        passed: false,
        exitCode: result.exitCode === 2 ? 2 : 1,
        predicates: [...result.predicates, { name, passed: false, reason }],
        failingReasons: [...result.failingReasons, reason],
      };
    }
  }
  if (write && result.exitCode !== 2) {
    writeGateResult(repoRoot, spec, result);
  } else if (write && result.exitCode === 2 && id && spec.gates[id]) {
    writeGateResult(repoRoot, spec, result);
  }
  return result.exitCode;
}
