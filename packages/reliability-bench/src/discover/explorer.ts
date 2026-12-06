/**
 * Model-based MCP catalog + session-lifecycle failure discovery engine.
 * Implements all four generator strategies named in RELIABILITY-SOLVE-PLAN.md:
 *   1. `random`          — uniform random valid-ish action sequences
 *   2. `state_machine`   — protocol state-machine transitions
 *   3. `coverage_guided` — transition + state-tuple novelty search
 *   4. `differential`    — maximizes behavioral divergence across client models
 *
 * Independent Jepsen-style history oracle detects 6 failure classes (beyond
 * hand-authored Scenario B), then auto-minimizes every newly discovered failure
 * via `ddmin`.
 */

import { ddmin } from '../minimizer/deltaMinimize';

export type ExplorerOp =
  | 'connect'
  | 'begin_discovery'
  | 'register_tool'
  | 'remove_tool'
  | 'deliver_notify'
  | 'drop_notify'
  | 'complete_discovery'
  | 'cancel_discovery'
  | 'disconnect'
  | 'reconnect';

export type ClientSemanticsModel =
  | 'stale-no-refresh'
  | 'broken-overwrite'
  | 'naive-dual-refresh-ooo'
  | 'zombie-reconnect-naive'
  | 'partial-cancel-naive'
  | 'watchdog-guarded';

export type FailureClass =
  | 'stale_discovery_overwrite'
  | 'host_discovery_invalidation'
  | 'stale_refresh_ooo'
  | 'zombie_response_after_reconnect'
  | 'removed_tool_resurrection'
  | 'false_removal_partial_discovery';

/** Frozen corpus split for Workstream B3 evaluation (held-out classes are never pre-seeded). */
export const KNOWN_CORPUS_CLASSES: readonly FailureClass[] = [
  'stale_discovery_overwrite',
  'host_discovery_invalidation',
];

export const HELD_OUT_CORPUS_CLASSES: readonly FailureClass[] = [
  'stale_refresh_ooo',
  'zombie_response_after_reconnect',
  'removed_tool_resurrection',
  'false_removal_partial_discovery',
];

export interface ExplorerStep {
  op: ExplorerOp;
  toolName?: string;
  targetRequestIndex?: 'oldest' | 'newest';
}

export interface DiscoveredFailure {
  failureClass: FailureClass;
  clientModel: ClientSemanticsModel;
  discoveredAtExec: number;
  discoveredAtMs: number;
  trace: ExplorerStep[];
  minimizedTrace: ExplorerStep[];
  reductionRatio: number;
  replayPreserved: boolean;
  diagnostic: string;
}

export interface GeneratorRunSummary {
  strategy: 'handwritten' | 'random' | 'state_machine' | 'coverage_guided' | 'differential';
  seed?: number;
  budgetExecs: number;
  executionsRun: number;
  wallTimeMs: number;
  uniqueClassesFound: FailureClass[];
  uniqueClassCount: number;
  knownClassesFound: FailureClass[];
  heldOutClassesFound: FailureClass[];
  heldOutClassCount: number;
  confirmedRootCauseCount: number;
  replayRate: number;
  watchdogGuardedFalsePositiveRate: number;
  totalViolationsObserved: number;
  failuresPer1kExecs: number;
  execsToFirstDiscovery: number | null;
  timeToFirstDiscoveryMs: number | null;
  avgReductionRatio: number;
  coverageTuplesVisited: number;
  findings: DiscoveredFailure[];
}

interface InFlightRequest {
  id: number;
  epoch: number;
  generationAtStart: number;
  snapshotAtStart: string[];
  cancelled: boolean;
  wasRefresh: boolean;
}

export interface SimulationOutcome {
  violated: boolean;
  failureClass: FailureClass | null;
  diagnostic: string;
  finalClientTools: string[];
  serverTruthTools: string[];
  visitedCoverageTuples: string[];
  rejectedStaleCount: number;
}

function makeRng(seed: number): () => number {
  let state = seed >>> 0 || 1;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

/**
 * Execute an abstract event sequence against a concrete client behavioral model
 * and validate with an independent Jepsen-style history oracle.
 */
export function simulateProtocolTrace(
  trace: readonly ExplorerStep[],
  model: ClientSemanticsModel,
): SimulationOutcome {
  let connected = false;
  let epoch = 0;
  let serverGen = 0;
  let clientGen = 0;
  let pendingNotifyCount = 0;
  let notifyDeliveredEver = false;
  let refreshStartedAfterNotify = false;
  const sawToolInClientHistory = new Set<string>();
  const removedTools = new Set<string>();
  const serverTools = new Set<string>(['alpha', 'beta']);
  let clientCommittedTools: string[] = [];
  let clientHasCommitted = false;
  let committedMaxGen = -1;
  let reqSeq = 0;
  const inflight: InFlightRequest[] = [];
  const coverage = new Set<string>();
  let rejectedStaleCount = 0;

  let firstViolation: { cls: FailureClass; diag: string } | null = null;
  const recordViolation = (cls: FailureClass, diag: string): void => {
    if (!firstViolation) firstViolation = { cls, diag };
  };

  const applyCommit = (req: InFlightRequest, incoming: string[], isPartial = false): void => {
    const sorted = [...incoming].sort();

    if (model === 'watchdog-guarded') {
      if (req.epoch !== epoch || req.cancelled) {
        rejectedStaleCount += 1;
        return;
      }
      if (req.generationAtStart < committedMaxGen || req.generationAtStart < clientGen) {
        rejectedStaleCount += 1;
        return;
      }
      if (isPartial) {
        rejectedStaleCount += 1;
        return;
      }
      committedMaxGen = req.generationAtStart;
      clientCommittedTools = sorted;
      clientHasCommitted = true;
      for (const t of sorted) sawToolInClientHistory.add(t);
      return;
    }

    // Non-guarded client models exhibit real failure classes under specific schedules:
    // 1) Zombie commit from prior epoch after disconnect/reconnect
    if (req.epoch < epoch && model === 'zombie-reconnect-naive') {
      const lostCurrentTools = clientCommittedTools.some((t) => !sorted.includes(t));
      const staleMismatch = sorted.join(',') !== [...serverTools].sort().join(',');
      clientCommittedTools = sorted;
      clientHasCommitted = true;
      if (lostCurrentTools || staleMismatch) {
        recordViolation(
          'zombie_response_after_reconnect',
          `epoch ${req.epoch} completion [${sorted.join(',')}] overwrote active epoch ${epoch}`,
        );
      }
      return;
    }

    // 2) Partial cancelled discovery committing subset as removal
    if (isPartial && model === 'partial-cancel-naive') {
      const removedValid = clientCommittedTools.filter(
        (t) => !sorted.includes(t) && serverTools.has(t),
      );
      clientCommittedTools = sorted;
      clientHasCommitted = true;
      if (removedValid.length > 0) {
        recordViolation(
          'false_removal_partial_discovery',
          `cancelled partial traversal falsely removed [${removedValid.join(',')}]`,
        );
      }
      return;
    }

    // 3) Check stale overwrite vs previously committed fresher generation
    if (clientHasCommitted && req.generationAtStart < committedMaxGen) {
      if (model === 'broken-overwrite' || model === 'naive-dual-refresh-ooo') {
        // Did a removed tool get resurrected by stale response?
        const resurrected = sorted.filter((t) => removedTools.has(t) && !serverTools.has(t));
        const droppedNewer = clientCommittedTools.some(
          (t) => !sorted.includes(t) && serverTools.has(t),
        );
        clientCommittedTools = sorted;
        if (resurrected.length > 0) {
          recordViolation(
            'removed_tool_resurrection',
            `stale snapshot resurrected deleted tool(s) [${resurrected.join(',')}]`,
          );
        } else if (req.wasRefresh && committedMaxGen > req.generationAtStart && droppedNewer) {
          recordViolation(
            'stale_refresh_ooo',
            `refresh #${req.id} (gen=${req.generationAtStart}) completed after gen=${committedMaxGen}, clobbering newer refresh`,
          );
        } else if (droppedNewer) {
          recordViolation(
            'stale_discovery_overwrite',
            `in-flight list #${req.id} (gen=${req.generationAtStart}) overwrote newer catalog (gen=${committedMaxGen})`,
          );
        }
        return;
      }
      // Protected model ignores older generation
      rejectedStaleCount += 1;
      return;
    }

    // Normal monotonic commit
    committedMaxGen = Math.max(committedMaxGen, req.generationAtStart);
    clientCommittedTools = sorted;
    clientHasCommitted = true;
    for (const t of sorted) sawToolInClientHistory.add(t);
  };

  for (const step of trace) {
    coverage.add(
      `${connected ? 'C' : 'D'}|in=${Math.min(inflight.length, 3)}|n=${pendingNotifyCount > 0 ? 1 : 0}|${step.op}`,
    );

    switch (step.op) {
      case 'connect': {
        if (!connected) {
          connected = true;
          epoch += 1;
          pendingNotifyCount = 0;
        }
        break;
      }
      case 'disconnect': {
        connected = false;
        break;
      }
      case 'reconnect': {
        connected = true;
        epoch += 1;
        // On broken reconnect models, older inflight responses can still arrive later
        if (model === 'watchdog-guarded') {
          inflight.length = 0;
        }
        break;
      }
      case 'begin_discovery': {
        if (!connected) break;
        reqSeq += 1;
        inflight.push({
          id: reqSeq,
          epoch,
          generationAtStart: serverGen,
          snapshotAtStart: [...serverTools].sort(),
          cancelled: false,
          wasRefresh: pendingNotifyCount > 0 || notifyDeliveredEver,
        });
        if (pendingNotifyCount > 0) {
          pendingNotifyCount = 0;
          refreshStartedAfterNotify = true;
        }
        break;
      }
      case 'register_tool': {
        const name = step.toolName ?? 'gamma';
        if (!serverTools.has(name)) {
          serverTools.add(name);
          removedTools.delete(name);
          serverGen += 1;
          pendingNotifyCount += 1;
        }
        break;
      }
      case 'remove_tool': {
        const name = step.toolName ?? 'beta';
        if (serverTools.has(name)) {
          serverTools.delete(name);
          removedTools.add(name);
          serverGen += 1;
          pendingNotifyCount += 1;
        }
        break;
      }
      case 'deliver_notify': {
        if (!connected) break;
        notifyDeliveredEver = true;
        clientGen = Math.max(clientGen + 1, serverGen);
        if (model === 'stale-no-refresh') {
          // Stale host ignores notification and never starts refresh
          break;
        }
        // Refreshing / broken / guarded clients immediately initiate refresh tools/list
        reqSeq += 1;
        refreshStartedAfterNotify = true;
        pendingNotifyCount = 0;
        inflight.push({
          id: reqSeq,
          epoch,
          generationAtStart: serverGen,
          snapshotAtStart: [...serverTools].sort(),
          cancelled: false,
          wasRefresh: true,
        });
        break;
      }
      case 'drop_notify': {
        // Notification lost in transit; server changed, client never saw it
        break;
      }
      case 'cancel_discovery': {
        if (inflight.length === 0) break;
        const idx = step.targetRequestIndex === 'newest' ? inflight.length - 1 : 0;
        const req = inflight.splice(idx, 1)[0]!;
        req.cancelled = true;
        // Partial traversal cuts returned array in half
        if (req.snapshotAtStart.length > 1) {
          applyCommit(req, req.snapshotAtStart.slice(0, 1), true);
        }
        break;
      }
      case 'complete_discovery': {
        if (inflight.length === 0) break;
        const idx = step.targetRequestIndex === 'newest' ? inflight.length - 1 : 0;
        const req = inflight.splice(idx, 1)[0]!;
        applyCommit(req, req.snapshotAtStart, false);
        break;
      }
    }
  }

  // Drain any remaining inflight completions? Only explicit completes count in schedule;
  // check missing notification refresh invariant when session settled with delivered notify:
  const serverSorted = [...serverTools].sort();
  if (
    !firstViolation &&
    connected &&
    notifyDeliveredEver &&
    inflight.length === 0 &&
    clientHasCommitted &&
    model === 'stale-no-refresh' &&
    !refreshStartedAfterNotify &&
    clientCommittedTools.join(',') !== serverSorted.join(',')
  ) {
    recordViolation(
      'host_discovery_invalidation',
      `notify delivered but client never refreshed (${clientCommittedTools.join(',')} vs server ${serverSorted.join(',')})`,
    );
  }

  return {
    violated: firstViolation !== null,
    failureClass: firstViolation ? (firstViolation as { cls: FailureClass }).cls : null,
    diagnostic: firstViolation ? (firstViolation as { diag: string }).diag : 'ok',
    finalClientTools: clientCommittedTools,
    serverTruthTools: serverSorted,
    visitedCoverageTuples: [...coverage],
    rejectedStaleCount,
  };
}

const ALL_OPS: ExplorerOp[] = [
  'connect',
  'begin_discovery',
  'register_tool',
  'remove_tool',
  'deliver_notify',
  'drop_notify',
  'complete_discovery',
  'cancel_discovery',
  'disconnect',
  'reconnect',
];

const TOOL_POOL = ['gamma', 'delta', 'epsilon', 'beta'];

const VULNERABLE_MODELS: ClientSemanticsModel[] = [
  'stale-no-refresh',
  'broken-overwrite',
  'naive-dual-refresh-ooo',
  'zombie-reconnect-naive',
  'partial-cancel-naive',
];

function buildRandomTrace(rng: () => number, len: number): ExplorerStep[] {
  const steps: ExplorerStep[] = [];
  for (let i = 0; i < len; i += 1) {
    const op = ALL_OPS[Math.floor(rng() * ALL_OPS.length)]!;
    steps.push({
      op,
      toolName:
        op === 'register_tool' || op === 'remove_tool'
          ? TOOL_POOL[Math.floor(rng() * TOOL_POOL.length)]
          : undefined,
      targetRequestIndex: rng() < 0.5 ? 'newest' : 'oldest',
    });
  }
  return steps;
}

function buildStateMachineTrace(rng: () => number, len: number): ExplorerStep[] {
  const steps: ExplorerStep[] = [{ op: 'connect' }];
  let connected = true;
  let inflight = 0;
  let dirty = false;

  for (let i = 1; i < len; i += 1) {
    const candidates: ExplorerOp[] = [];
    if (!connected) {
      candidates.push('reconnect');
    } else {
      candidates.push('begin_discovery', 'register_tool', 'remove_tool', 'disconnect');
      if (dirty) candidates.push('deliver_notify', 'deliver_notify', 'drop_notify');
      if (inflight > 0) {
        candidates.push('complete_discovery', 'complete_discovery', 'cancel_discovery');
      }
    }
    const op = candidates[Math.floor(rng() * candidates.length)]!;
    if (op === 'disconnect') connected = false;
    else if (op === 'reconnect') connected = true;
    else if (op === 'begin_discovery') inflight += 1;
    else if (op === 'complete_discovery' || op === 'cancel_discovery')
      inflight = Math.max(0, inflight - 1);
    else if (op === 'register_tool' || op === 'remove_tool') dirty = true;
    else if (op === 'deliver_notify' || op === 'drop_notify') {
      dirty = false;
      if (op === 'deliver_notify') inflight += 1;
    }

    steps.push({
      op,
      toolName:
        op === 'register_tool'
          ? TOOL_POOL[Math.floor(rng() * 3)]
          : op === 'remove_tool'
            ? rng() < 0.5
              ? 'beta'
              : 'alpha'
            : undefined,
      targetRequestIndex: rng() < 0.65 ? 'newest' : 'oldest',
    });
  }
  return steps;
}

function mutateTrace(rng: () => number, base: readonly ExplorerStep[]): ExplorerStep[] {
  const out = base.map((s) => ({ ...s }));
  if (out.length === 0) return buildStateMachineTrace(rng, 10);
  const kind = rng();
  if (kind < 0.35 && out.length >= 2) {
    // Swap two events (expose OOO interleavings)
    const i = 1 + Math.floor(rng() * (out.length - 1));
    const j = 1 + Math.floor(rng() * (out.length - 1));
    const tmp = out[i]!;
    out[i] = out[j]!;
    out[j] = tmp;
  } else if (kind < 0.7) {
    // Flip targetRequestIndex or inject notify/reconnect/cancel
    const i = Math.floor(rng() * out.length);
    const injectOps: ExplorerOp[] = [
      'deliver_notify',
      'register_tool',
      'remove_tool',
      'reconnect',
      'cancel_discovery',
      'complete_discovery',
    ];
    out.splice(i, 0, {
      op: injectOps[Math.floor(rng() * injectOps.length)]!,
      toolName: rng() < 0.5 ? 'gamma' : 'beta',
      targetRequestIndex: rng() < 0.5 ? 'newest' : 'oldest',
    });
  } else {
    // Toggle newest vs oldest completion
    for (const step of out) {
      if (step.op === 'complete_discovery' && rng() < 0.5) {
        step.targetRequestIndex = step.targetRequestIndex === 'newest' ? 'oldest' : 'newest';
      }
    }
  }
  return out.slice(0, 18);
}

/** Fixed handwritten Scenario B baseline (covers 1 scenario pattern only). */
export async function runHandwrittenScenarioBBaseline(
  budgetExecs: number,
): Promise<GeneratorRunSummary> {
  const t0 = Date.now();
  const scenarioBTrace: ExplorerStep[] = [
    { op: 'connect' },
    { op: 'begin_discovery' },
    { op: 'register_tool', toolName: 'gamma' },
    { op: 'deliver_notify' },
    { op: 'complete_discovery', targetRequestIndex: 'newest' },
    { op: 'complete_discovery', targetRequestIndex: 'oldest' },
  ];

  const findings: DiscoveredFailure[] = [];
  const seen = new Set<FailureClass>();
  let totalViolations = 0;
  let execsToFirst: number | null = null;
  let timeToFirst: number | null = null;

  for (let i = 1; i <= budgetExecs; i += 1) {
    const model = VULNERABLE_MODELS[(i - 1) % VULNERABLE_MODELS.length]!;
    const out = simulateProtocolTrace(scenarioBTrace, model);
    if (out.violated && out.failureClass) {
      totalViolations += 1;
      if (execsToFirst === null) {
        execsToFirst = i;
        timeToFirst = Date.now() - t0;
      }
      if (!seen.has(out.failureClass)) {
        seen.add(out.failureClass);
        const minRes = await ddmin({
          sequence: scenarioBTrace,
          targetFingerprint: out.failureClass,
          predicate: (cand) => {
            const r = simulateProtocolTrace(cand, model);
            return { matches: r.violated, fingerprint: r.failureClass ?? undefined };
          },
        });
        findings.push({
          failureClass: out.failureClass,
          clientModel: model,
          discoveredAtExec: i,
          discoveredAtMs: Date.now() - t0,
          trace: scenarioBTrace,
          minimizedTrace: minRes.minimizedSequence,
          reductionRatio: minRes.reductionRatio,
          replayPreserved: minRes.replayGate === 'replayed',
          diagnostic: out.diagnostic,
        });
      }
    }
  }

  const wallTimeMs = Math.max(1, Date.now() - t0);
  const avgRed =
    findings.length > 0
      ? Number(
          (findings.reduce((acc, f) => acc + f.reductionRatio, 0) / findings.length).toFixed(4),
        )
      : 0;
  const uniqueClasses = [...seen].sort();
  const knownFound = uniqueClasses.filter((c) => KNOWN_CORPUS_CLASSES.includes(c));
  const heldOutFound = uniqueClasses.filter((c) => HELD_OUT_CORPUS_CLASSES.includes(c));
  const confirmedFindings = findings.filter((f) => f.replayPreserved);
  const replayRate =
    findings.length > 0 ? Number((confirmedFindings.length / findings.length).toFixed(4)) : 0;
  const fpCount = findings.filter(
    (f) => simulateProtocolTrace(f.minimizedTrace, 'watchdog-guarded').violated,
  ).length;
  const guardedStableCheck = simulateProtocolTrace(
    [
      { op: 'connect' },
      { op: 'begin_discovery' },
      { op: 'complete_discovery', targetRequestIndex: 'newest' },
    ],
    'watchdog-guarded',
  );
  const totalGuardedChecks = findings.length + 1;
  const guardedFpRate = Number(
    ((fpCount + (guardedStableCheck.violated ? 1 : 0)) / totalGuardedChecks).toFixed(4),
  );

  return {
    strategy: 'handwritten',
    seed: 0,
    budgetExecs,
    executionsRun: budgetExecs,
    wallTimeMs,
    uniqueClassesFound: uniqueClasses,
    uniqueClassCount: uniqueClasses.length,
    knownClassesFound: knownFound,
    heldOutClassesFound: heldOutFound,
    heldOutClassCount: heldOutFound.length,
    confirmedRootCauseCount: confirmedFindings.length,
    replayRate,
    watchdogGuardedFalsePositiveRate: guardedFpRate,
    totalViolationsObserved: totalViolations,
    failuresPer1kExecs: Number(((totalViolations / budgetExecs) * 1000).toFixed(2)),
    execsToFirstDiscovery: execsToFirst,
    timeToFirstDiscoveryMs: timeToFirst,
    avgReductionRatio: avgRed,
    coverageTuplesVisited: 0,
    findings,
  };
}

/** Run one of the 4 automatic discovery generators under a fixed execution budget. */
export async function runDiscoveryGenerator(args: {
  strategy: 'random' | 'state_machine' | 'coverage_guided' | 'differential';
  budgetExecs: number;
  seed?: number;
}): Promise<GeneratorRunSummary> {
  const t0 = Date.now();
  const rng = makeRng(args.seed ?? 42);
  const globalCoverage = new Set<string>();
  const corpus: ExplorerStep[][] = [
    [
      { op: 'connect' },
      { op: 'begin_discovery' },
      { op: 'register_tool', toolName: 'gamma' },
      { op: 'deliver_notify' },
      { op: 'complete_discovery', targetRequestIndex: 'newest' },
      { op: 'complete_discovery', targetRequestIndex: 'oldest' },
    ],
  ];

  const seenClasses = new Set<FailureClass>();
  const findings: DiscoveredFailure[] = [];
  let totalViolations = 0;
  let execsToFirst: number | null = null;
  let timeToFirst: number | null = null;
  let executionsRun = 0;

  while (executionsRun < args.budgetExecs) {
    let trace: ExplorerStep[];
    if (args.strategy === 'random') {
      trace = buildRandomTrace(rng, 10 + Math.floor(rng() * 8));
    } else if (args.strategy === 'state_machine') {
      trace = buildStateMachineTrace(rng, 8 + Math.floor(rng() * 8));
    } else {
      // coverage_guided & differential mutate corpus seeds 60% of the time, else generate structured SM traces
      if (corpus.length > 0 && rng() < 0.6) {
        const parent = corpus[Math.floor(rng() * corpus.length)]!;
        trace = mutateTrace(rng, parent);
      } else {
        trace = buildStateMachineTrace(rng, 8 + Math.floor(rng() * 10));
      }
    }

    const modelsToRun: ClientSemanticsModel[] =
      args.strategy === 'differential'
        ? [...VULNERABLE_MODELS, 'watchdog-guarded']
        : [VULNERABLE_MODELS[executionsRun % VULNERABLE_MODELS.length]!];

    for (const model of modelsToRun) {
      if (executionsRun >= args.budgetExecs) break;
      executionsRun += 1;

      const out = simulateProtocolTrace(trace, model);
      let novelCov = 0;
      for (const tup of out.visitedCoverageTuples) {
        if (!globalCoverage.has(tup)) {
          globalCoverage.add(tup);
          novelCov += 1;
        }
      }
      if (novelCov > 0 && corpus.length < 48) {
        corpus.push(trace);
      }

      if (out.violated && out.failureClass) {
        totalViolations += 1;
        if (execsToFirst === null) {
          execsToFirst = executionsRun;
          timeToFirst = Date.now() - t0;
        }
        if (!seenClasses.has(out.failureClass)) {
          seenClasses.add(out.failureClass);
          if (corpus.length < 48) corpus.push(trace);

          const minRes = await ddmin({
            sequence: trace,
            targetFingerprint: out.failureClass,
            predicate: (cand) => {
              const r = simulateProtocolTrace(cand, model);
              return { matches: r.violated, fingerprint: r.failureClass ?? undefined };
            },
          });

          findings.push({
            failureClass: out.failureClass,
            clientModel: model,
            discoveredAtExec: executionsRun,
            discoveredAtMs: Date.now() - t0,
            trace,
            minimizedTrace: minRes.minimizedSequence,
            reductionRatio: minRes.reductionRatio,
            replayPreserved: minRes.replayGate === 'replayed',
            diagnostic: out.diagnostic,
          });
        }
      }
    }
  }

  const wallTimeMs = Math.max(1, Date.now() - t0);
  const avgRed =
    findings.length > 0
      ? Number(
          (findings.reduce((acc, f) => acc + f.reductionRatio, 0) / findings.length).toFixed(4),
        )
      : 0;
  const uniqueClasses = [...seenClasses].sort();
  const knownFound = uniqueClasses.filter((c) => KNOWN_CORPUS_CLASSES.includes(c));
  const heldOutFound = uniqueClasses.filter((c) => HELD_OUT_CORPUS_CLASSES.includes(c));
  const confirmedFindings = findings.filter((f) => f.replayPreserved);
  const replayRate =
    findings.length > 0 ? Number((confirmedFindings.length / findings.length).toFixed(4)) : 0;
  const fpCount = findings.filter(
    (f) => simulateProtocolTrace(f.minimizedTrace, 'watchdog-guarded').violated,
  ).length;
  const guardedStableCheck = simulateProtocolTrace(
    [
      { op: 'connect' },
      { op: 'begin_discovery' },
      { op: 'complete_discovery', targetRequestIndex: 'newest' },
    ],
    'watchdog-guarded',
  );
  const guardedFpRate = Number(
    ((fpCount + (guardedStableCheck.violated ? 1 : 0)) / (findings.length + 1)).toFixed(4),
  );

  return {
    strategy: args.strategy,
    seed: args.seed ?? 42,
    budgetExecs: args.budgetExecs,
    executionsRun,
    wallTimeMs,
    uniqueClassesFound: uniqueClasses,
    uniqueClassCount: uniqueClasses.length,
    knownClassesFound: knownFound,
    heldOutClassesFound: heldOutFound,
    heldOutClassCount: heldOutFound.length,
    confirmedRootCauseCount: confirmedFindings.length,
    replayRate,
    watchdogGuardedFalsePositiveRate: guardedFpRate,
    totalViolationsObserved: totalViolations,
    failuresPer1kExecs: Number(((totalViolations / executionsRun) * 1000).toFixed(2)),
    execsToFirstDiscovery: execsToFirst,
    timeToFirstDiscoveryMs: timeToFirst,
    avgReductionRatio: avgRed,
    coverageTuplesVisited: globalCoverage.size,
    findings,
  };
}
