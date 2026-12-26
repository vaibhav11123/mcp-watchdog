/**
 * Outcome kinds, dependency-aware execution and fail-closed publication for
 * gate specs that set `dependencyAware`. Importable without the vscode module.
 *
 * A work order ends `completed` or with one of the five frozen outcome kinds.
 * It declares the specific outputs it consumes. It runs when they exist; an
 * input that is `unsupported` or `inconclusive` stops that branch with the same
 * kind, and independent branches continue. There is no blanket
 * every-predecessor rule. A claim is publishable only if every evidence link
 * behind it ended terminal and not `inconclusive`, its required evidence layers
 * are present, and every quality gate recomputes to `completed`.
 */

import fs from 'node:fs';
import path from 'node:path';

export const OUTCOME_KINDS = [
  'experiment_failed',
  'hypothesis_refuted',
  'inconclusive',
  'unsupported',
  'harness_failed',
] as const;

export type OutcomeKind = (typeof OUTCOME_KINDS)[number];

/** A valid run whose result is none of the five kinds (for example a confirmed prediction). */
export const BASELINE_OUTCOME = 'completed';

export type WorkOrderOutcome = OutcomeKind | typeof BASELINE_OUTCOME;

/** `missing`: the output, its artifact or its outcome is absent, so a consumer waits. */
export type OutputState = WorkOrderOutcome | 'missing';

export const DEFAULT_REPAIR_LIMIT = 2;

const CONSUMABLE: ReadonlySet<OutputState> = new Set([
  BASELINE_OUTCOME,
  'experiment_failed',
  'hypothesis_refuted',
]);
const STOPPING: ReadonlySet<OutputState> = new Set(['unsupported', 'inconclusive']);
const PUBLISHABLE: ReadonlySet<OutputState> = new Set([...CONSUMABLE, 'unsupported']);

export function isWorkOrderOutcome(value: unknown): value is WorkOrderOutcome {
  return (
    value === BASELINE_OUTCOME || (OUTCOME_KINDS as readonly unknown[]).includes(value as string)
  );
}

/** One output another work order can consume, such as one host's qualified child MCP config. */
export interface OutputDecl {
  producer: string;
  description?: string;
  /** Artifact holding the output record. Without it the output is the producer's own outcome. */
  path?: string;
  /** Selector of the record inside the artifact; `a.b[key=value].c` picks from lists. */
  field?: string;
  /** Field of the record holding its outcome; defaults to `outcome`. */
  outcomeField?: string;
  /** Maps artifact-specific values (such as `qualified`) to an outcome. */
  outcomeMap?: Record<string, string>;
  /** File predicates that make the output `completed`; `missing` otherwise. */
  availableWhen?: Array<{ name: string; kind: string } & Record<string, unknown>>;
}

export type ConsumeExpr = string | { anyOf: ConsumeExpr[] } | { allOf: ConsumeExpr[] };

/**
 * `onStop: "record"` keeps the branch running when the input stopped, for a
 * work order that documents the missing arm instead of depending on it.
 */
export type ConsumeEntry =
  | string
  | ({ output: string } & { onStop?: 'stop' | 'record' })
  | ({ anyOf: ConsumeExpr[] } & { onStop?: 'stop' | 'record' })
  | ({ allOf: ConsumeExpr[] } & { onStop?: 'stop' | 'record' });

/** Where a work order's generator records its outcome. */
export interface OutcomeSource {
  path: string;
  field?: string;
}

export interface PublicationGatePredicate {
  name: string;
  kind: 'publicationGate';
  /** Publish set: `{ claims: [{ id, statement, evidence: [{ output, layers? }] }] }`. */
  claims: string;
  qualityGates: string[];
}

export interface ResolvedOutput {
  output: string;
  producer: string;
  state: OutputState;
  reason?: string;
  evidenceLayers?: string[];
}

export interface ProducerResult {
  exitCode: 0 | 1 | 2;
  outcome?: WorkOrderOutcome;
  outcomeReason?: string;
}

export interface OutputContext {
  repoRoot: string;
  outputs: Record<string, OutputDecl>;
  evaluateGate(id: string): Promise<ProducerResult>;
  checkPredicates(
    predicates: NonNullable<OutputDecl['availableWhen']>,
  ): Promise<{ passed: boolean; reason?: string }>;
  memo: Map<string, Promise<ResolvedOutput>>;
}

export class OutcomeSpecError extends Error {}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const SEGMENT = /^([^[\]]+)(?:\[([^=\]]+)=([^\]]*)\])?$/;

/** Reads `a.b[key=value].c`; `[key=value]` picks the first list item whose `key` equals `value`. */
export function selectField(value: unknown, selector: string | undefined): unknown {
  if (!selector) {
    return value;
  }
  let current: unknown = value;
  for (const part of selector.split('.')) {
    const match = SEGMENT.exec(part);
    if (!match || !isRecord(current) || !(match[1]! in current)) {
      return undefined;
    }
    current = current[match[1]!];
    if (match[2] !== undefined) {
      if (!Array.isArray(current)) {
        return undefined;
      }
      const [key, wanted] = [match[2], match[3]];
      current = current.find((item) => isRecord(item) && String(item[key]) === wanted);
    }
  }
  return current;
}

export interface OutcomeRecord {
  kind?: WorkOrderOutcome;
  reason?: string;
  repairs?: number;
  /** Set when the record is unusable; the gate then fails closed. */
  error?: string;
}

/**
 * Validates an outcome record: a bare kind or `{ kind, reason, evidence, repairs }`.
 * `inconclusive` needs a reason, `unsupported` its qualification evidence, and
 * `harness_failed` a repair count.
 */
export function readOutcomeRecord(value: unknown): OutcomeRecord {
  const record = typeof value === 'string' ? { kind: value } : value;
  if (!isRecord(record)) {
    return { error: 'no outcome recorded' };
  }
  const kind = record.kind;
  if (!isWorkOrderOutcome(kind)) {
    return { error: `outcome ${JSON.stringify(kind ?? null)} is not a recognised kind` };
  }
  const reason = typeof record.reason === 'string' ? record.reason.trim() : '';
  if (kind === 'inconclusive' && reason.length === 0) {
    return { error: 'inconclusive outcome has no reason' };
  }
  if (kind === 'unsupported') {
    const evidence = record.evidence;
    const present =
      (typeof evidence === 'string' && evidence.trim().length > 0) ||
      (Array.isArray(evidence) && evidence.length > 0);
    if (!present) {
      return { error: 'unsupported outcome has no qualification evidence' };
    }
  }
  if (kind === 'harness_failed') {
    const repairs = record.repairs;
    if (typeof repairs !== 'number' || !Number.isInteger(repairs) || repairs < 0) {
      return { error: 'harness_failed outcome has no repair count' };
    }
    return { kind, reason: reason || undefined, repairs };
  }
  return { kind, reason: reason || undefined };
}

function readArtifact(repoRoot: string, rel: string): unknown {
  const abs = path.resolve(repoRoot, rel);
  if (!fs.existsSync(abs)) {
    return undefined;
  }
  return JSON.parse(fs.readFileSync(abs, 'utf8')) as unknown;
}

function stringList(value: unknown): string[] | undefined {
  return Array.isArray(value) && value.every((item) => typeof item === 'string')
    ? (value as string[])
    : undefined;
}

async function computeOutput(id: string, ctx: OutputContext): Promise<ResolvedOutput> {
  const decl = ctx.outputs[id];
  if (!decl) {
    throw new OutcomeSpecError(`undeclared output: ${id}`);
  }
  const base = { output: id, producer: decl.producer };
  const producer = await ctx.evaluateGate(decl.producer);
  if (producer.exitCode === 2) {
    throw new OutcomeSpecError(`producer ${decl.producer} of ${id} is unusable`);
  }
  if (producer.exitCode !== 0) {
    return producer.outcome === 'harness_failed'
      ? { ...base, state: 'harness_failed', reason: `producer ${decl.producer} harness_failed` }
      : { ...base, state: 'missing', reason: `producer ${decl.producer} has not passed` };
  }
  const producerOutcome = producer.outcome ?? BASELINE_OUTCOME;
  if (STOPPING.has(producerOutcome)) {
    return {
      ...base,
      state: producerOutcome,
      reason: `producer ${decl.producer} ended ${producerOutcome}`,
    };
  }
  if (!decl.path) {
    return { ...base, state: producerOutcome };
  }
  let artifact: unknown;
  try {
    artifact = readArtifact(ctx.repoRoot, decl.path);
  } catch {
    return { ...base, state: 'missing', reason: `${decl.path} is not valid JSON` };
  }
  if (artifact === undefined) {
    return { ...base, state: 'missing', reason: `missing artifact: ${decl.path}` };
  }
  const record = selectField(artifact, decl.field);
  if (record === undefined) {
    return { ...base, state: 'missing', reason: `${decl.path} has no ${decl.field}` };
  }
  const evidenceLayers = isRecord(record) ? stringList(record.evidenceLayers) : undefined;
  if (decl.availableWhen) {
    const check = await ctx.checkPredicates(decl.availableWhen);
    return check.passed
      ? { ...base, state: BASELINE_OUTCOME, evidenceLayers }
      : { ...base, state: 'missing', reason: check.reason ?? `${id} is not available` };
  }
  const raw = selectField(record, decl.outcomeField ?? 'outcome');
  const mapped =
    typeof raw === 'string' && decl.outcomeMap && raw in decl.outcomeMap
      ? decl.outcomeMap[raw]
      : raw;
  const parsed = readOutcomeRecord(
    typeof mapped === 'string' && isRecord(record)
      ? { kind: mapped, reason: record.reason, evidence: record.evidence, repairs: record.repairs }
      : mapped,
  );
  if (!parsed.kind) {
    return { ...base, state: 'missing', reason: `${id}: ${parsed.error ?? 'no outcome'}` };
  }
  return { ...base, state: parsed.kind, reason: parsed.reason, evidenceLayers };
}

export function resolveOutput(id: string, ctx: OutputContext): Promise<ResolvedOutput> {
  const known = ctx.memo.get(id);
  if (known) {
    return known;
  }
  const pending = computeOutput(id, ctx);
  ctx.memo.set(id, pending);
  return pending;
}

interface ExprResult {
  state: 'ready' | 'wait' | 'stop';
  stopKind?: 'unsupported' | 'inconclusive';
  waiting: string[];
  stopped: string[];
}

function stopKindOf(states: OutputState[]): 'unsupported' | 'inconclusive' {
  return states.includes('inconclusive') ? 'inconclusive' : 'unsupported';
}

async function evaluateExpr(
  expr: ConsumeExpr,
  ctx: OutputContext,
  seen: ResolvedOutput[],
): Promise<ExprResult> {
  if (typeof expr === 'string') {
    const resolved = await resolveOutput(expr, ctx);
    seen.push(resolved);
    if (CONSUMABLE.has(resolved.state)) {
      return { state: 'ready', waiting: [], stopped: [] };
    }
    if (STOPPING.has(resolved.state)) {
      return {
        state: 'stop',
        stopKind: resolved.state as 'unsupported' | 'inconclusive',
        waiting: [],
        stopped: [expr],
      };
    }
    return { state: 'wait', waiting: [expr], stopped: [] };
  }
  const isAny = 'anyOf' in expr;
  const parts = isAny ? expr.anyOf : expr.allOf;
  if (!Array.isArray(parts) || parts.length === 0) {
    throw new OutcomeSpecError('anyOf/allOf needs at least one input');
  }
  const results: ExprResult[] = [];
  for (const part of parts) {
    results.push(await evaluateExpr(part, ctx, seen));
  }
  const waiting = results.flatMap((item) => item.waiting);
  const stopped = results.flatMap((item) => item.stopped);
  const stopKinds = results
    .filter((item) => item.state === 'stop')
    .map((item) => item.stopKind as OutputState);
  if (isAny) {
    if (results.some((item) => item.state === 'ready')) {
      return { state: 'ready', waiting: [], stopped };
    }
    if (waiting.length > 0) {
      return { state: 'wait', waiting, stopped };
    }
    return { state: 'stop', stopKind: stopKindOf(stopKinds), waiting, stopped };
  }
  if (stopKinds.length > 0) {
    return { state: 'stop', stopKind: stopKindOf(stopKinds), waiting, stopped };
  }
  if (waiting.length > 0) {
    return { state: 'wait', waiting, stopped };
  }
  return { state: 'ready', waiting: [], stopped: [] };
}

export interface ConsumptionResult {
  /** `run`: inputs exist; `wait`: an input is missing; `stop`: the branch records an input's stop. */
  decision: 'run' | 'wait' | 'stop';
  stopKind?: 'unsupported' | 'inconclusive';
  consumed: ResolvedOutput[];
  waitingOn: string[];
  stoppedBy: string[];
  /** Stopped inputs the branch runs past: unused `anyOf` alternatives and `onStop: "record"` entries. */
  recordedStops: string[];
}

function entryExpr(entry: ConsumeEntry): ConsumeExpr {
  if (typeof entry === 'string') {
    return entry;
  }
  if ('output' in entry) {
    return entry.output;
  }
  return 'anyOf' in entry ? { anyOf: entry.anyOf } : { allOf: entry.allOf };
}

export async function resolveConsumes(
  entries: ConsumeEntry[],
  ctx: OutputContext,
): Promise<ConsumptionResult> {
  const consumed: ResolvedOutput[] = [];
  const waitingOn: string[] = [];
  const stoppedBy: string[] = [];
  const recordedStops: string[] = [];
  const stopKinds: OutputState[] = [];
  for (const entry of entries) {
    const result = await evaluateExpr(entryExpr(entry), ctx, consumed);
    const record = typeof entry !== 'string' && entry.onStop === 'record';
    if (result.state === 'wait') {
      waitingOn.push(...result.waiting);
    } else if (result.state === 'stop') {
      if (record) {
        recordedStops.push(...result.stopped);
      } else {
        stoppedBy.push(...result.stopped);
        stopKinds.push(result.stopKind!);
      }
    } else {
      recordedStops.push(...result.stopped);
    }
  }
  const unique = (items: string[]) => [...new Set(items)];
  const base = {
    consumed: consumed.filter(
      (item, index) => consumed.findIndex((other) => other.output === item.output) === index,
    ),
    waitingOn: unique(waitingOn),
    stoppedBy: unique(stoppedBy),
    recordedStops: unique(recordedStops),
  };
  if (stoppedBy.length > 0) {
    return { decision: 'stop', stopKind: stopKindOf(stopKinds), ...base };
  }
  if (waitingOn.length > 0) {
    return { decision: 'wait', ...base };
  }
  return { decision: 'run', ...base };
}

/** Every output id a consume entry names. */
export function consumedOutputIds(entries: ConsumeEntry[]): string[] {
  const ids: string[] = [];
  const walk = (expr: ConsumeExpr): void => {
    if (typeof expr === 'string') {
      ids.push(expr);
      return;
    }
    const parts = isRecord(expr) ? ('anyOf' in expr ? expr.anyOf : expr.allOf) : undefined;
    if (!Array.isArray(parts) || parts.length === 0) {
      throw new OutcomeSpecError('a consume entry needs an output, anyOf or allOf');
    }
    parts.forEach(walk);
  };
  entries.forEach((entry) => walk(entryExpr(entry)));
  return ids;
}

const MAX_LISTED = 5;

function listed(items: string[]): string {
  const more = items.length > MAX_LISTED ? `; and ${items.length - MAX_LISTED} more` : '';
  return `${items.slice(0, MAX_LISTED).join('; ')}${more}`;
}

/**
 * Fails closed: a missing or empty publish set, a claim with no evidence, an
 * evidence link that is not terminal or is `inconclusive`, a missing evidence
 * layer, or a quality gate that does not recompute to `completed`.
 */
export async function evaluatePublication(
  predicate: PublicationGatePredicate,
  ctx: OutputContext,
): Promise<{ name: string; passed: boolean; reason?: string }> {
  const name = predicate.name;
  if (!Array.isArray(predicate.qualityGates) || predicate.qualityGates.length === 0) {
    return { name, passed: false, reason: 'publication gate names no quality gates' };
  }
  let doc: unknown;
  try {
    doc = readArtifact(ctx.repoRoot, predicate.claims);
  } catch {
    return { name, passed: false, reason: `${predicate.claims} is not valid JSON` };
  }
  if (doc === undefined) {
    return { name, passed: false, reason: `missing artifact: ${predicate.claims}` };
  }
  const claims = isRecord(doc) ? doc.claims : undefined;
  if (!Array.isArray(claims) || claims.length === 0) {
    return { name, passed: false, reason: 'publish set is empty' };
  }
  const failures: string[] = [];
  for (const [index, claim] of claims.entries()) {
    const id = isRecord(claim) && typeof claim.id === 'string' ? claim.id : `claim ${index + 1}`;
    const evidence = isRecord(claim) ? claim.evidence : undefined;
    if (!Array.isArray(evidence) || evidence.length === 0) {
      failures.push(`${id}: no evidence links`);
      continue;
    }
    for (const link of evidence) {
      const output = isRecord(link) ? link.output : undefined;
      if (typeof output !== 'string' || !(output in ctx.outputs)) {
        failures.push(`${id}: evidence link names no declared output`);
        continue;
      }
      const resolved = await resolveOutput(output, ctx);
      if (!PUBLISHABLE.has(resolved.state)) {
        failures.push(`${id}: ${output} is ${resolved.state}`);
        continue;
      }
      const layers = isRecord(link) ? (stringList(link.layers) ?? []) : [];
      const absent = layers.filter((layer) => !(resolved.evidenceLayers ?? []).includes(layer));
      if (absent.length > 0) {
        failures.push(`${id}: ${output} is missing evidence layer ${absent.join(', ')}`);
      }
    }
  }
  for (const gate of predicate.qualityGates) {
    const result = await ctx.evaluateGate(gate);
    if (result.exitCode === 2) {
      throw new OutcomeSpecError(`quality gate ${gate} is unusable`);
    }
    if (result.exitCode !== 0 || (result.outcome ?? BASELINE_OUTCOME) !== BASELINE_OUTCOME) {
      failures.push(
        `quality gate ${gate} ${result.exitCode !== 0 ? 'did not pass' : `ended ${result.outcome}`}`,
      );
    }
  }
  if (failures.length > 0) {
    return { name, passed: false, reason: `publication fails closed: ${listed(failures)}` };
  }
  return { name, passed: true };
}
