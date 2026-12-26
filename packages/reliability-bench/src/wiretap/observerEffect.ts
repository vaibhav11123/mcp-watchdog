/**
 * Observer effect (`ea-w2-observer-effect`): does the wire tap change what it
 * measures? Each cell runs under three conditions (no instrumentation, passive
 * recorder, passive recorder plus active probe) and every instrumented
 * condition is compared with the uninstrumented one on the three dimensions
 * the signed protocol fixes in `observerEffectTolerance`:
 *
 *  - tool results: byte-identical after probe calls are excluded;
 *  - session health: identical exit status and final state;
 *  - timing: median session wall time within max(10%, 200 ms) of no
 *    instrumentation, per cell.
 *
 * Any difference is reported as an observer effect that qualifies every claim
 * from that condition. The tolerance comes from
 * `reports/effective-access/protocol.json`; `PROTOCOL_TOLERANCE_TEXT` pins the
 * signed wording so a protocol revision fails the unit test instead of
 * silently changing the numbers here.
 */

export const OBSERVER_EFFECT_SCHEMA = 'mcp-watchdog/effective-access/observer-effect/v1' as const;

/** Condition ids exactly as in `protocol.json` `controls["ea-w2-observer-effect"]`. */
export const OBSERVER_CONDITIONS = [
  'no-instrumentation',
  'passive-recorder',
  'passive-recorder-plus-probe',
] as const;
export type ObserverCondition = (typeof OBSERVER_CONDITIONS)[number];
export const BASELINE_CONDITION = 'no-instrumentation' satisfies ObserverCondition;

/** `protocol.json` `observerEffectTolerance`, verbatim. */
export const PROTOCOL_TOLERANCE_TEXT = {
  toolResults:
    'byte-identical across the three instrumentation conditions after probe calls are excluded',
  sessionHealth: 'identical exit status and final state',
  timing:
    'median session wall time with instrumentation within max(10%, 200 ms) of no instrumentation, per cell',
  onExceed: 'reported as an observer effect that qualifies every claim from that condition',
} as const;

export const TIMING_TOLERANCE = { relative: 0.1, absoluteMs: 200 } as const;

/** Allowed |median(instrumented) - median(baseline)| for one cell. */
export function timingLimitMs(baselineMedianMs: number): number {
  return Math.max(TIMING_TOLERANCE.relative * baselineMedianMs, TIMING_TOLERANCE.absoluteMs);
}

export function median(values: readonly number[]): number {
  if (values.length === 0) return Number.NaN;
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

export interface ToolResultObservation {
  /** Step label from the cell script. */
  label: string;
  /**
   * The response line exactly as the host received it, with per-unit fresh
   * values (work root, markers) replaced by placeholders; null when the call
   * got no response.
   */
  response: string | null;
}

/** Exit status plus the final state a host can observe without instrumentation. */
export interface SessionHealth {
  exitCode: number | null;
  signal: string | null;
  spawnError: string | null;
  /** Every scripted step finished without a timeout. */
  completed: boolean;
  /** Labels of steps that timed out. */
  timedOut: string[];
  /** Task requests that never got a response before the server exited. */
  unansweredTaskRequests: number;
  /** Bytes the server wrote after its last newline (a torn frame at exit). */
  stdoutTrailingBytes: number;
  /** Server stdout lines that were not JSON. */
  invalidStdoutLines: number;
  /** Classified server stderr signals, in order (roots applied, access revoked, ...). */
  stderrSignals: string[];
}

export interface UnitObservation {
  cell: string;
  condition: ObserverCondition;
  rep: number;
  /** Position in the seeded run order. */
  order: number;
  /** Spawn to child close (exit plus stdio drained), monotonic. */
  wallMs: number;
  /** Spawn to initialize response; explains timing differences. */
  initializeMs: number | null;
  toolResults: ToolResultObservation[];
  health: SessionHealth;
  /** Probe calls made (probe condition only); excluded from `toolResults`. */
  probeCalls: number;
  /** Wire-tap summary when a recorder ran. */
  wireTap?: {
    records: number;
    unparsed: number;
    droppedRecords: number;
    inFlightAtEnd: number | null;
    probeFrames: number;
    ambiguousProbeFrames: number;
    sessionEnd: boolean;
  };
  /** Harness error (the unit did not run as scripted). */
  harnessError?: string;
}

export type ObserverEffectDimension = 'tool_results' | 'session_health' | 'timing';

export interface DimensionDifference {
  rep: number;
  detail: string;
}

export interface ConditionComparison {
  cell: string;
  condition: Exclude<ObserverCondition, 'no-instrumentation'>;
  reps: number;
  baselineReps: number;
  toolResults: {
    identical: boolean;
    baselineStable: boolean;
    differences: DimensionDifference[];
  };
  sessionHealth: {
    identical: boolean;
    baselineStable: boolean;
    differences: DimensionDifference[];
  };
  timing: {
    baselineMedianMs: number;
    medianMs: number;
    deltaMs: number;
    limitMs: number;
    within: boolean;
  };
  verdict: 'no_observer_effect' | 'observer_effect' | 'inconclusive';
  effects: ObserverEffectDimension[];
  reasons: string[];
}

export interface ObserverEffectReport {
  schema: typeof OBSERVER_EFFECT_SCHEMA;
  workOrder: 'ea-w2-observer-effect';
  tolerance: typeof PROTOCOL_TOLERANCE_TEXT;
  comparisons: ConditionComparison[];
  /** Conditions with an observer effect in at least one cell; claims from them are qualified. */
  qualifiedConditions: ObserverCondition[];
  summary: {
    cells: number;
    units: number;
    harnessErrors: number;
    observerEffects: number;
    inconclusive: number;
  };
}

function resultKey(results: readonly ToolResultObservation[]): string {
  return JSON.stringify(results.map((r) => [r.label, r.response]));
}

function healthKey(h: SessionHealth): string {
  return JSON.stringify([
    h.exitCode,
    h.signal,
    h.spawnError,
    h.completed,
    h.timedOut,
    h.unansweredTaskRequests,
    h.stdoutTrailingBytes,
    h.invalidStdoutLines,
    h.stderrSignals,
  ]);
}

function describeResultDiff(
  baseline: readonly ToolResultObservation[],
  observed: readonly ToolResultObservation[],
): string {
  if (baseline.length !== observed.length) {
    return `step count ${observed.length} vs ${baseline.length}`;
  }
  for (let i = 0; i < baseline.length; i++) {
    const b = baseline[i];
    const o = observed[i];
    if (b.label !== o.label) return `step ${i} is ${o.label}, baseline ${b.label}`;
    if (b.response !== o.response) {
      return `step ${b.label}: ${JSON.stringify(o.response)} vs baseline ${JSON.stringify(b.response)}`;
    }
  }
  return 'no difference';
}

function describeHealthDiff(baseline: SessionHealth, observed: SessionHealth): string {
  const parts: string[] = [];
  for (const k of Object.keys(baseline) as Array<keyof SessionHealth>) {
    if (JSON.stringify(baseline[k]) !== JSON.stringify(observed[k])) {
      parts.push(`${k} ${JSON.stringify(observed[k])} vs ${JSON.stringify(baseline[k])}`);
    }
  }
  return parts.join('; ');
}

/** Compare one instrumented condition with the baseline on the same cell. */
export function compareCondition(
  cell: string,
  condition: Exclude<ObserverCondition, 'no-instrumentation'>,
  baseline: readonly UnitObservation[],
  observed: readonly UnitObservation[],
): ConditionComparison {
  const reasons: string[] = [];
  const effects: ObserverEffectDimension[] = [];
  const base = baseline.filter((u) => !u.harnessError);
  const obs = observed.filter((u) => !u.harnessError);
  const harnessErrors = baseline.length - base.length + observed.length - obs.length;
  if (harnessErrors > 0) reasons.push(`${harnessErrors} unit(s) with a harness error excluded`);

  const baseResults = new Map(base.map((u) => [resultKey(u.toolResults), u]));
  const baseHealth = new Map(base.map((u) => [healthKey(u.health), u]));
  const resultsStable = baseResults.size <= 1;
  const healthStable = baseHealth.size <= 1;
  const resultDiffs: DimensionDifference[] = [];
  const healthDiffs: DimensionDifference[] = [];
  const reference = base[0];
  for (const u of obs) {
    if (reference && !baseResults.has(resultKey(u.toolResults))) {
      resultDiffs.push({
        rep: u.rep,
        detail: describeResultDiff(reference.toolResults, u.toolResults),
      });
    }
    if (reference && !baseHealth.has(healthKey(u.health))) {
      healthDiffs.push({ rep: u.rep, detail: describeHealthDiff(reference.health, u.health) });
    }
  }

  const baselineMedianMs = median(base.map((u) => u.wallMs));
  const medianMs = median(obs.map((u) => u.wallMs));
  const deltaMs = medianMs - baselineMedianMs;
  const limitMs = timingLimitMs(baselineMedianMs);
  const within = Number.isFinite(deltaMs) && Math.abs(deltaMs) <= limitMs;

  let verdict: ConditionComparison['verdict'];
  if (base.length === 0 || obs.length === 0) {
    verdict = 'inconclusive';
    reasons.push('no completed units for the baseline or this condition');
  } else {
    if (resultDiffs.length > 0) effects.push('tool_results');
    if (healthDiffs.length > 0) effects.push('session_health');
    if (!within) effects.push('timing');
    if (!resultsStable) reasons.push('baseline tool results vary between repetitions');
    if (!healthStable) reasons.push('baseline session health varies between repetitions');
    if (effects.length > 0) verdict = 'observer_effect';
    else if (!resultsStable || !healthStable) verdict = 'inconclusive';
    else verdict = 'no_observer_effect';
  }

  return {
    cell,
    condition,
    reps: obs.length,
    baselineReps: base.length,
    toolResults: {
      identical: resultDiffs.length === 0,
      baselineStable: resultsStable,
      differences: resultDiffs,
    },
    sessionHealth: {
      identical: healthDiffs.length === 0,
      baselineStable: healthStable,
      differences: healthDiffs,
    },
    timing: { baselineMedianMs, medianMs, deltaMs, limitMs, within },
    verdict,
    effects,
    reasons,
  };
}

export function compareObserverEffect(units: readonly UnitObservation[]): ObserverEffectReport {
  const cells = [...new Set(units.map((u) => u.cell))];
  const comparisons: ConditionComparison[] = [];
  for (const cell of cells) {
    const inCell = units.filter((u) => u.cell === cell);
    const baseline = inCell.filter((u) => u.condition === BASELINE_CONDITION);
    for (const condition of OBSERVER_CONDITIONS) {
      if (condition === BASELINE_CONDITION) continue;
      comparisons.push(
        compareCondition(
          cell,
          condition,
          baseline,
          inCell.filter((u) => u.condition === condition),
        ),
      );
    }
  }
  const qualified = new Set<ObserverCondition>();
  for (const c of comparisons) if (c.verdict === 'observer_effect') qualified.add(c.condition);
  return {
    schema: OBSERVER_EFFECT_SCHEMA,
    workOrder: 'ea-w2-observer-effect',
    tolerance: PROTOCOL_TOLERANCE_TEXT,
    comparisons,
    qualifiedConditions: OBSERVER_CONDITIONS.filter((c) => qualified.has(c)),
    summary: {
      cells: cells.length,
      units: units.length,
      harnessErrors: units.filter((u) => u.harnessError).length,
      observerEffects: comparisons.filter((c) => c.verdict === 'observer_effect').length,
      inconclusive: comparisons.filter((c) => c.verdict === 'inconclusive').length,
    },
  };
}

/**
 * Replace per-unit fresh values (work root, markers) with placeholders so
 * responses from different units of the same cell compare byte for byte.
 * Each value is replaced raw and in its JSON-escaped form (Windows paths).
 */
export function normalizeResponse(
  text: string,
  placeholders: ReadonlyArray<readonly [value: string, label: string]>,
): string {
  let out = text;
  const sorted = [...placeholders]
    .filter(([v]) => v.length > 0)
    .sort((a, b) => b[0].length - a[0].length);
  for (const [value, label] of sorted) {
    const escaped = JSON.stringify(value).slice(1, -1);
    out = out.split(escaped).join(label);
    if (escaped !== value) out = out.split(value).join(label);
  }
  return out;
}

/** Seeded permutation (mulberry32 + Fisher-Yates) for the protocol's run-order rule. */
export function seededPermutation<T>(items: readonly T[], seed: number): T[] {
  let a = seed >>> 0;
  const rand = (): number => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}
