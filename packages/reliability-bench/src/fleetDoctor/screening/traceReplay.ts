/**
 * Tier 2: replay of recorded live traces. The input is the ea-x9 live
 * evidence archive (one redacted `UnitRaw` record per line: model exchanges
 * through the proxy with request bodies, timings and usage). Replay is
 * deterministic and makes no model call. It establishes:
 *
 * - the cost-model calibration: model-turn latency as a linear function of
 *   prompt and generated tokens (ordinary least squares), base prompt sizes
 *   for parent and child turns, thinking and visible output per turn, and
 *   the delay from a parent's delegating response to a child's first request;
 * - replay fidelity: the usage parsed from the exchanges must equal the
 *   recorded campaign totals;
 * - real-trace bounds on the factors that act on recorded traffic: the share
 *   of prompt bytes that is tool output (evidence compression acts only on
 *   that share), identical tool calls (dedup), and child base-prompt overhead
 *   (delegation);
 * - a critical-path profile of each recorded unit: model time in flight,
 *   idle time (pacing, host and tools) and child imbalance.
 *
 * Pure: no I/O, no `vscode`, no runtime dependency. The caller reads the archive.
 */

export interface TraceExchange {
  readonly unit: string;
  readonly conversation: string;
  readonly parent: boolean;
  readonly status: number;
  readonly start_ms: number;
  readonly end_ms: number;
  readonly prompt_tokens: number | null;
  readonly visible_tokens: number;
  readonly thought_tokens: number;
  readonly history_turns: number;
  readonly body_bytes: number;
  readonly tool_output_bytes: number;
  /** `name|args` of every function call in the request history. */
  readonly calls: readonly string[];
  readonly model_turns: number;
  readonly model_turns_without_call: number;
}

export interface TraceUnit {
  readonly id: string;
  readonly duration_ms: number;
  /** The proxy pacer's minimum interval between request starts (0 when unpaced). */
  readonly min_interval_ms: number;
  readonly exchanges: readonly TraceExchange[];
}

interface RawExchange {
  readonly status?: number;
  readonly startWallMs?: number;
  readonly endWallMs?: number;
  readonly requestBody?: {
    readonly contents?: readonly {
      readonly role?: string;
      readonly parts?: readonly Record<string, unknown>[];
    }[];
  } | null;
  readonly responseText?: string;
}

interface RawUnit {
  readonly cell?: { readonly arm?: string; readonly monitoring?: string };
  readonly rep?: number;
  readonly durationMs?: number;
  readonly route?: { readonly minIntervalMs?: number };
  readonly exchanges?: readonly RawExchange[];
}

function usageOf(responseText: string): Record<string, number> | null {
  let usage: Record<string, number> | null = null;
  for (const line of responseText.split('\n')) {
    if (!line.startsWith('data: ')) continue;
    try {
      const d = JSON.parse(line.slice(6)) as { usageMetadata?: Record<string, number> };
      if (d.usageMetadata) usage = d.usageMetadata;
    } catch {
      // Stream frames that are not JSON carry no usage.
    }
  }
  return usage;
}

function stableArgs(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stableArgs).join(',')}]`;
  if (v !== null && typeof v === 'object') {
    return `{${Object.keys(v)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stableArgs((v as Record<string, unknown>)[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(v);
}

export function parseUnit(raw: RawUnit): TraceUnit {
  const id = `${raw.cell?.arm ?? 'unit'}/${raw.cell?.monitoring ?? '-'}#${raw.rep ?? 0}`;
  const exchanges: TraceExchange[] = [];
  for (const e of raw.exchanges ?? []) {
    const contents = e.requestBody?.contents ?? [];
    if (contents.length === 0) continue;
    const first = JSON.stringify(contents[0]);
    const usage = e.status === 200 ? usageOf(e.responseText ?? '') : null;
    const calls: string[] = [];
    let toolBytes = 0;
    let modelTurns = 0;
    let silent = 0;
    for (const m of contents) {
      if (m.role === 'model') {
        modelTurns += 1;
        if (!(m.parts ?? []).some((p) => p.functionCall !== undefined)) silent += 1;
      }
      for (const p of m.parts ?? []) {
        const fc = p.functionCall as { name?: string; args?: unknown } | undefined;
        if (m.role === 'model' && fc) calls.push(`${fc.name ?? ''}|${stableArgs(fc.args ?? {})}`);
        if (p.functionResponse !== undefined)
          toolBytes += JSON.stringify(p.functionResponse).length;
      }
    }
    exchanges.push({
      unit: id,
      conversation: first.slice(0, 300),
      parent: first.includes('<session_context>'),
      status: e.status ?? 0,
      start_ms: e.startWallMs ?? 0,
      end_ms: e.endWallMs ?? 0,
      prompt_tokens: usage?.promptTokenCount ?? null,
      visible_tokens: usage?.candidatesTokenCount ?? 0,
      thought_tokens: usage?.thoughtsTokenCount ?? 0,
      history_turns: contents.length,
      body_bytes: JSON.stringify(e.requestBody).length,
      tool_output_bytes: toolBytes,
      calls,
      model_turns: modelTurns,
      model_turns_without_call: silent,
    });
  }
  return {
    id,
    duration_ms: raw.durationMs ?? 0,
    min_interval_ms: raw.route?.minIntervalMs ?? 0,
    exchanges,
  };
}

function median(xs: readonly number[]): number {
  if (xs.length === 0) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[m] : (s[m - 1] + s[m]) / 2;
}

/** Ordinary least squares y = b0 + b1 x1 + b2 x2 by the normal equations. */
export function ols2(x1: readonly number[], x2: readonly number[], y: readonly number[]): number[] {
  const X = x1.map((v, i) => [1, v, x2[i]]);
  const A = [0, 1, 2].map((r) =>
    [0, 1, 2].map((c) => X.reduce((s, row) => s + row[r] * row[c], 0)),
  );
  const b = [0, 1, 2].map((r) => X.reduce((s, row, i) => s + row[r] * y[i], 0));
  // Gaussian elimination with partial pivoting.
  const M = A.map((row, i) => [...row, b[i]]);
  for (let col = 0; col < 3; col += 1) {
    let piv = col;
    for (let r = col + 1; r < 3; r += 1) if (Math.abs(M[r][col]) > Math.abs(M[piv][col])) piv = r;
    [M[col], M[piv]] = [M[piv], M[col]];
    for (let r = 0; r < 3; r += 1) {
      if (r === col || M[col][col] === 0) continue;
      const f = M[r][col] / M[col][col];
      for (let c = col; c < 4; c += 1) M[r][c] -= f * M[col][c];
    }
  }
  return [0, 1, 2].map((i) => (M[i][i] === 0 ? 0 : M[i][3] / M[i][i]));
}

export interface TraceCalibration {
  readonly exchanges_fitted: number;
  readonly turn: {
    readonly fixed_ms: number;
    readonly per_prompt_token_ms: number;
    readonly per_output_token_ms: number;
  };
  readonly residual_sd_ms: number;
  readonly latency_ms: { readonly median: number; readonly p90: number };
  readonly thought_tokens: number;
  readonly visible_tokens: number;
  readonly base_prompt_tokens: { readonly parent: number; readonly child: number };
  /** Raw: parent's delegating response to the child's first request, pacing included. */
  readonly child_spawn_raw_ms: number;
  /** Pacing-adjusted: measured from when the pacer would first have released the child's request. */
  readonly child_spawn_ms: number;
}

export interface TraceBounds {
  /** Share of request bytes that is tool output: the most evidence compression can act on. */
  readonly tool_output_share: number;
  readonly calls: number;
  readonly duplicate_calls_within_conversation: number;
  readonly duplicate_calls_within_unit: number;
  /** Share of prompt tokens spent on child first-turn base prompts. */
  readonly child_base_prompt_share: number;
  readonly model_turns_without_call: number;
  readonly model_turns: number;
}

export interface UnitProfile {
  readonly unit: string;
  readonly wall_ms: number;
  /** Time with at least one model request in flight. */
  readonly model_in_flight_ms: number;
  /** Wall time with no request in flight: pacing gaps, host and tool time. */
  readonly idle_ms: number;
  readonly parent_model_ms: number;
  /** Longest child's model time minus the mean child's. */
  readonly child_imbalance_ms: number;
  readonly children: number;
}

export interface TraceReplay {
  readonly units: number;
  readonly exchanges: number;
  readonly fidelity: {
    readonly requests_with_usage: number;
    readonly prompt_tokens: number;
    /** Visible output (candidates) only, as the proxy ledger counts it. */
    readonly visible_tokens: number;
    readonly thought_tokens: number;
  };
  readonly calibration: TraceCalibration;
  readonly bounds: TraceBounds;
  readonly profiles: readonly UnitProfile[];
  readonly profile_summary: {
    readonly model_in_flight_share: number;
    readonly idle_share: number;
    readonly child_imbalance_share: number;
  };
}

function unionMs(intervals: readonly [number, number][]): number {
  const s = [...intervals].sort((a, b) => a[0] - b[0]);
  let total = 0;
  let cur: [number, number] | null = null;
  for (const [a, b] of s) {
    if (!cur || a > cur[1]) {
      if (cur) total += cur[1] - cur[0];
      cur = [a, b];
    } else cur[1] = Math.max(cur[1], b);
  }
  if (cur) total += cur[1] - cur[0];
  return total;
}

export function replayTraces(units: readonly TraceUnit[]): TraceReplay {
  const all = units.flatMap((u) => u.exchanges);
  const fitted = all.filter((e) => e.status === 200 && e.prompt_tokens !== null);
  const y = fitted.map((e) => e.end_ms - e.start_ms);
  const x1 = fitted.map((e) => e.prompt_tokens!);
  const x2 = fitted.map((e) => e.visible_tokens + e.thought_tokens);
  const [b0, b1, b2] = ols2(x1, x2, y);
  const resid = y.map((v, i) => v - (b0 + b1 * x1[i] + b2 * x2[i]));
  const sd = Math.sqrt(resid.reduce((s, r) => s + r * r, 0) / Math.max(1, resid.length - 3));
  const sorted = [...y].sort((a, b) => a - b);

  const firstTurn = fitted.filter((e) => e.history_turns === 1);
  const spawn: number[] = [];
  const spawnRaw: number[] = [];
  const profiles: UnitProfile[] = [];
  let calls = 0;
  let dupConv = 0;
  let dupUnit = 0;
  let turns = 0;
  let turnsNoCall = 0;
  let childBase = 0;
  for (const u of units) {
    const byConv = new Map<string, TraceExchange[]>();
    for (const e of u.exchanges)
      byConv.set(e.conversation, [...(byConv.get(e.conversation) ?? []), e]);
    const parentEx = u.exchanges.filter((e) => e.parent);
    const unitCalls = new Map<string, number>();
    const childModel: number[] = [];
    for (const [, ex] of byConv) {
      const last = ex.reduce((a, b) => (b.history_turns >= a.history_turns ? b : a));
      const seen = new Map<string, number>();
      for (const k of last.calls) {
        seen.set(k, (seen.get(k) ?? 0) + 1);
        unitCalls.set(k, (unitCalls.get(k) ?? 0) + 1);
      }
      calls += last.calls.length;
      for (const v of seen.values()) dupConv += v - 1;
      turns += last.model_turns;
      turnsNoCall += last.model_turns_without_call;
      if (!ex[0].parent) {
        const firstEx = ex.reduce((a, b) => (b.start_ms < a.start_ms ? b : a));
        const before = parentEx.filter((p) => p.end_ms <= firstEx.start_ms);
        if (before.length > 0) {
          const parentEnd = Math.max(...before.map((p) => p.end_ms));
          const prevStart = Math.max(
            ...u.exchanges.filter((x) => x.start_ms < firstEx.start_ms).map((x) => x.start_ms),
          );
          const released = Math.max(parentEnd, prevStart + u.min_interval_ms);
          spawnRaw.push(firstEx.start_ms - parentEnd);
          spawn.push(Math.max(0, firstEx.start_ms - released));
        }
        const fe = ex.find((e) => e.history_turns === 1 && e.prompt_tokens !== null);
        if (fe) childBase += fe.prompt_tokens!;
        childModel.push(ex.reduce((s, e) => s + (e.end_ms - e.start_ms), 0));
      }
    }
    for (const v of unitCalls.values()) dupUnit += v - 1;
    const inFlight = unionMs(u.exchanges.map((e) => [e.start_ms, e.end_ms]));
    const meanChild = childModel.length
      ? childModel.reduce((a, b) => a + b, 0) / childModel.length
      : 0;
    profiles.push({
      unit: u.id,
      wall_ms: u.duration_ms,
      model_in_flight_ms: inFlight,
      idle_ms: Math.max(0, u.duration_ms - inFlight),
      parent_model_ms: parentEx.reduce((s, e) => s + (e.end_ms - e.start_ms), 0),
      child_imbalance_ms: childModel.length ? Math.max(...childModel) - meanChild : 0,
      children: childModel.length,
    });
  }
  const promptAll = fitted.reduce((s, e) => s + e.prompt_tokens!, 0);
  const wall = profiles.reduce((s, p) => s + p.wall_ms, 0);
  return {
    units: units.length,
    exchanges: all.length,
    fidelity: {
      requests_with_usage: fitted.length,
      prompt_tokens: promptAll,
      visible_tokens: fitted.reduce((s, e) => s + e.visible_tokens, 0),
      thought_tokens: fitted.reduce((s, e) => s + e.thought_tokens, 0),
    },
    calibration: {
      exchanges_fitted: fitted.length,
      turn: { fixed_ms: b0, per_prompt_token_ms: b1, per_output_token_ms: b2 },
      residual_sd_ms: sd,
      latency_ms: { median: median(y), p90: sorted[Math.floor(0.9 * (sorted.length - 1))] ?? 0 },
      thought_tokens: median(fitted.map((e) => e.thought_tokens)),
      visible_tokens: median(fitted.map((e) => e.visible_tokens)),
      base_prompt_tokens: {
        parent: median(firstTurn.filter((e) => e.parent).map((e) => e.prompt_tokens!)),
        child: median(firstTurn.filter((e) => !e.parent).map((e) => e.prompt_tokens!)),
      },
      child_spawn_raw_ms: median(spawnRaw),
      child_spawn_ms: median(spawn),
    },
    bounds: {
      tool_output_share:
        all.reduce((s, e) => s + e.tool_output_bytes, 0) /
        Math.max(
          1,
          all.reduce((s, e) => s + e.body_bytes, 0),
        ),
      calls,
      duplicate_calls_within_conversation: dupConv,
      duplicate_calls_within_unit: dupUnit,
      child_base_prompt_share: promptAll === 0 ? 0 : childBase / promptAll,
      model_turns_without_call: turnsNoCall,
      model_turns: turns,
    },
    profiles,
    profile_summary: {
      model_in_flight_share:
        wall === 0 ? 0 : profiles.reduce((s, p) => s + p.model_in_flight_ms, 0) / wall,
      idle_share: wall === 0 ? 0 : profiles.reduce((s, p) => s + p.idle_ms, 0) / wall,
      child_imbalance_share:
        wall === 0 ? 0 : profiles.reduce((s, p) => s + p.child_imbalance_ms, 0) / wall,
    },
  };
}
