/**
 * Fleet-size ablation runner: one prepared schedule through one arm, with
 * the engine's own time separated from the simulator's.
 *
 * Arms cross graph maintenance (`incremental`: reverse-dependency closure;
 * `full`: every timeline and view after every input) with the revalidation
 * plan (`selective`: E3; `broad`: re-run every observation behind every
 * current-state finding, the restart baseline). Inputs are built before the
 * clock starts, and time inside the revalidator (the simulated tool server)
 * is subtracted, so the times are the engine's alone.
 *
 * Clocks are injected, so this stays pure: no I/O, no `vscode`, no runtime
 * dependency.
 */

import { responseDigest } from '../../evidence';
import type { Maintenance } from '../../evidenceGraph/graph';
import { RecoveryEngine, type Revalidator } from '../engine';
import type { RecoveryMode } from '../plan';
import { prepareSchedule, simulatorRevalidator, type PreparedSchedule } from './run';
import type { Schedule } from './schedule';
import { simulatorChecker } from './world';

export interface ScaleArm {
  readonly id: string;
  readonly maintenance: Maintenance;
  readonly plan: RecoveryMode;
}

export const SCALE_ARMS: readonly ScaleArm[] = [
  { id: 'incremental-selective', maintenance: 'incremental', plan: 'selective' },
  { id: 'incremental-broad', maintenance: 'incremental', plan: 'broad' },
  { id: 'full-selective', maintenance: 'full', plan: 'selective' },
  { id: 'full-broad', maintenance: 'full', plan: 'broad' },
];

export function scaleArm(id: string): ScaleArm {
  const arm = SCALE_ARMS.find((a) => a.id === id);
  if (!arm) throw new Error(`unknown arm ${id}; one of ${SCALE_ARMS.map((a) => a.id).join(', ')}`);
  return arm;
}

/** Wall clock in nanoseconds and process CPU (user + system) in microseconds. */
export interface Clocks {
  wallNs(): bigint;
  cpuUs(): number;
}

export interface Span {
  wall_ns: number;
  cpu_us: number;
}

export interface TimedRun {
  readonly seed: number;
  readonly connections: number;
  readonly arm: string;
  readonly inputs: number;
  readonly observations: number;
  readonly findings: number;
  readonly mutations: number;
  readonly localized: boolean;
  /** Engine time to ingest every input before B2. */
  readonly ingest: Span;
  /** Engine time from the B2 context to a recovered state (an empty plan), revalidator excluded. */
  readonly recovery: Span;
  /** Simulated tool-server time inside `revalidate`, excluded above. */
  readonly revalidator: Span;
  readonly revalidations: number;
  readonly rounds: number;
  readonly early_cutoffs: number;
  readonly unserved: number;
  readonly observations_recomputed: number;
  readonly findings_recomputed: number;
  readonly timeline_items: number;
  /** Digest of every finding's final state, verdict and resolved evidence digests; equal across arms. */
  readonly outcome: string;
}

function span(clocks: Clocks): () => Span {
  const w = clocks.wallNs();
  const c = clocks.cpuUs();
  return () => ({ wall_ns: Number(clocks.wallNs() - w), cpu_us: clocks.cpuUs() - c });
}

function minus(a: Span, b: Span): Span {
  return { wall_ns: a.wall_ns - b.wall_ns, cpu_us: a.cpu_us - b.cpu_us };
}

function timedRevalidator(inner: Revalidator, clocks: Clocks, total: Span): Revalidator {
  return {
    revalidate: (id) => {
      const end = span(clocks);
      const out = inner.revalidate(id);
      const s = end();
      total.wall_ns += s.wall_ns;
      total.cpu_us += s.cpu_us;
      return out;
    },
  };
}

function outcomeDigest(engine: RecoveryEngine): string {
  const g = engine.graph;
  const rows = g
    .findings()
    .map((f) => {
      const v = g.findingState(f.finding_id)!;
      const resolved = v.state === 'Current' || v.state === 'Contradicted';
      const digests = resolved
        ? v.evidence.map((id) => g.observation(id)?.response_digest ?? 'missing')
        : [];
      return [f.finding_id, v.state, v.verdict, ...digests].join('|');
    })
    .sort();
  return responseDigest(rows);
}

export interface TimedResult {
  readonly run: TimedRun;
  /** The engine at its recovered state, for retained-memory measurement. */
  readonly engine: RecoveryEngine;
}

export function runTimed(
  s: Schedule,
  arm: ScaleArm,
  clocks: Clocks,
  prepared: PreparedSchedule = prepareSchedule(s),
): TimedResult {
  const engine = new RecoveryEngine(arm.plan, {
    checker: simulatorChecker,
    maintenance: arm.maintenance,
  });
  const revalidatorTime: Span = { wall_ns: 0, cpu_us: 0 };
  const revalidator = timedRevalidator(simulatorRevalidator(prepared), clocks, revalidatorTime);

  const endIngest = span(clocks);
  for (const a of prepared.inputs) engine.ingest(a.input);
  const ingest = endIngest();

  const endRecovery = span(clocks);
  engine.ingest({ type: 'context', context: prepared.context });
  engine.recover(revalidator);
  const recovery = minus(endRecovery(), revalidatorTime);

  const stats = engine.graph.stats;
  return {
    engine,
    run: {
      seed: s.seed,
      connections: s.connections.length,
      arm: arm.id,
      inputs: prepared.inputs.length,
      observations: s.observations.length,
      findings: s.findings.length,
      mutations: s.mutations.length,
      localized: s.localized,
      ingest,
      recovery,
      revalidator: revalidatorTime,
      revalidations: engine.stats.revalidations,
      rounds: engine.stats.rounds,
      early_cutoffs: engine.stats.early_cutoffs,
      unserved: engine.stats.unserved,
      observations_recomputed: stats.observations_recomputed,
      findings_recomputed: stats.findings_recomputed,
      timeline_items: stats.timeline_items,
      outcome: outcomeDigest(engine),
    },
  };
}
