/**
 * The calibrated cost model the screening scores candidates with. Model-turn
 * latency is linear in prompt and generated tokens, fitted on recorded live
 * exchanges (tier 2); tool latencies and evidence sizes come from the real
 * FD-05 controller and FD-07 tool server (real-process calibration). Pacing
 * queue delay is excluded: latencies are pacing-adjusted (OD-20).
 *
 * `DEFAULT_CALIBRATION` holds the values both calibrations produced on
 * 2026-12-27 (sources in `source`); the screening script recomputes them and
 * records which values it used.
 *
 * Pure: no I/O, no `vscode`, no runtime dependency.
 */

import type { TokenRates } from './compression';

export const CALL_KINDS = [
  'list_connections',
  'process',
  'handshake',
  'catalog',
  'probe',
  'access',
  'tool_call',
] as const;
export type CallKind = (typeof CALL_KINDS)[number];

export interface Calibration {
  readonly source: readonly string[];
  /** latency_ms = fixed + per_prompt_token * prompt + per_output_token * (thought + visible). */
  readonly turn: {
    readonly fixed_ms: number;
    readonly per_prompt_token_ms: number;
    readonly per_output_token_ms: number;
  };
  /** Median thinking tokens per turn. */
  readonly thought_tokens: number;
  /** System instruction, tool declarations and task, first turn. */
  readonly base_prompt_tokens: { readonly parent: number; readonly child: number };
  /** Visible output: per turn, per tool call issued, per finding written. */
  readonly output_tokens: {
    readonly per_turn: number;
    readonly per_call: number;
    readonly per_finding: number;
  };
  readonly evidence: TokenRates;
  /** list_connections result tokens per connection. */
  readonly inventory_tokens_per_connection: number;
  /** Task text a parent writes per child. */
  readonly delegation_tokens_per_child: number;
  /** From the parent's delegating response to the child's first request. */
  readonly child_spawn_ms: number;
  /** Median real tool-server latency per call kind. */
  readonly tool_ms: Readonly<Record<CallKind, number>>;
  /** Mean evidence tokens per call, full record and compact view: what a planner can predict. */
  readonly prior_evidence_tokens: { readonly full: number; readonly compact: number };
  /**
   * Mean real evidence tokens per kind (text the tool returns, compact view).
   * The cost model uses these instead of the simulator's own record sizes;
   * the simulator's `tool_call` kind is a boundary probe and uses `probe`.
   */
  readonly evidence_tokens_by_kind: Readonly<
    Partial<Record<CallKind, { readonly full: number; readonly compact: number }>>
  >;
}

export const DEFAULT_CALIBRATION: Calibration = {
  source: [
    'turn, thought, base prompt, spawn: 364 HTTP-200 exchanges of the 40 recorded ea-x9 live units (gemini-cli 0.74.1, gemini-3.5-flash-lite), archive sha256 e5ba825d4eb81be30e51d62ebf4513e0eb8b73dbe54b867e0e9737e1ead8f657',
    'tool_ms, inventory, evidence prior and sizes: FD-05 controller + FD-07 tool server, 1860 calls on the 14 FD-G02 development episodes',
    'child_spawn_ms: pacing-adjusted (OD-20); the raw median 8376 ms is free-tier pacer queueing',
    'output tokens per call and per finding, delegation text: estimates (not measured)',
    'evidence token rates: bytes/3.6 (the ea-x10 proxy pacing ratio), hex runs at 2 characters per token',
  ],
  turn: { fixed_ms: 12.8, per_prompt_token_ms: 0.1439, per_output_token_ms: 2.02 },
  thought_tokens: 404,
  base_prompt_tokens: { parent: 7169, child: 5433 },
  output_tokens: { per_turn: 20, per_call: 30, per_finding: 80 },
  evidence: { bytes_per_token: 3.6, hex_chars_per_token: 2 },
  inventory_tokens_per_connection: 61,
  delegation_tokens_per_child: 80,
  child_spawn_ms: 1,
  tool_ms: {
    list_connections: 0.02,
    process: 0.11,
    handshake: 0.09,
    catalog: 0.54,
    probe: 0.45,
    access: 0.43,
    tool_call: 0.45,
  },
  prior_evidence_tokens: { full: 380, compact: 186 },
  evidence_tokens_by_kind: {
    process: { full: 279, compact: 119 },
    handshake: { full: 275, compact: 112 },
    catalog: { full: 393, compact: 194 },
    access: { full: 705, compact: 415 },
    probe: { full: 224, compact: 80 },
  },
};

export interface TurnCost {
  readonly ms: number;
  readonly prompt_ms: number;
  readonly generation_ms: number;
  readonly prompt_tokens: number;
  readonly output_tokens: number;
}

export function turnCost(cal: Calibration, promptTokens: number, visibleOutput: number): TurnCost {
  const out = cal.thought_tokens + visibleOutput;
  const prompt_ms = cal.turn.per_prompt_token_ms * promptTokens;
  const generation_ms = cal.turn.fixed_ms + cal.turn.per_output_token_ms * out;
  return {
    ms: prompt_ms + generation_ms,
    prompt_ms,
    generation_ms,
    prompt_tokens: promptTokens,
    output_tokens: out,
  };
}

export interface ScheduledJob {
  readonly start: number;
  readonly end: number;
  readonly slot: number;
}

/**
 * Greedy list scheduling of independent jobs on `width` slots. `fifo` keeps
 * the given order; `lpt` dispatches the longest job first (critical-path
 * first for independent jobs). Returns the makespan and each job's interval,
 * in input order.
 */
export function listSchedule(
  durations: readonly number[],
  width: number,
  order: 'fifo' | 'lpt',
): { makespan: number; jobs: ScheduledJob[] } {
  const slots = Array.from({ length: Math.max(1, width) }, () => 0);
  const idx = durations.map((_, i) => i);
  if (order === 'lpt') idx.sort((a, b) => durations[b] - durations[a] || a - b);
  const jobs: ScheduledJob[] = new Array<ScheduledJob>(durations.length);
  for (const i of idx) {
    let s = 0;
    for (let k = 1; k < slots.length; k += 1) if (slots[k] < slots[s]) s = k;
    const start = slots[s];
    const end = start + durations[i];
    slots[s] = end;
    jobs[i] = { start, end, slot: s };
  }
  return { makespan: Math.max(0, ...slots), jobs };
}

/** Partitions items into `parts` groups: contiguous blocks, or longest-processing-time first. */
export function partition(
  weights: readonly number[],
  parts: number,
  order: 'fifo' | 'lpt',
): number[][] {
  const groups: number[][] = Array.from({ length: Math.max(1, parts) }, () => []);
  if (order === 'fifo') {
    const size = Math.ceil(weights.length / groups.length);
    weights.forEach((_, i) => groups[Math.min(groups.length - 1, Math.floor(i / size))].push(i));
    return groups;
  }
  const load = groups.map(() => 0);
  const idx = weights.map((_, i) => i).sort((a, b) => weights[b] - weights[a] || a - b);
  for (const i of idx) {
    let g = 0;
    for (let k = 1; k < groups.length; k += 1) if (load[k] < load[g]) g = k;
    groups[g].push(i);
    load[g] += weights[i];
  }
  for (const g of groups) g.sort((a, b) => a - b);
  return groups;
}
