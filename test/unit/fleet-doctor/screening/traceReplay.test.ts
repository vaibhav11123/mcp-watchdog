import { describe, expect, it } from 'vitest';
import {
  ols2,
  parseUnit,
  replayTraces,
} from '../../../../packages/reliability-bench/src/fleetDoctor/screening';

const latency = (prompt: number, out: number) => 100 + 0.1 * prompt + 2 * out;

function exchange(
  start: number,
  contents: unknown[],
  prompt: number,
  visible: number,
  thought: number,
) {
  return {
    status: 200,
    startWallMs: start,
    endWallMs: start + latency(prompt, visible + thought),
    requestBody: { contents },
    responseText: `data: {"candidates":[]}\ndata: ${JSON.stringify({
      usageMetadata: {
        promptTokenCount: prompt,
        candidatesTokenCount: visible,
        thoughtsTokenCount: thought,
      },
    })}\n`,
  };
}

const call = { role: 'model', parts: [{ functionCall: { name: 'probe', args: { c: 'a' } } }] };
const result = {
  role: 'user',
  parts: [{ functionResponse: { name: 'probe', response: { ok: 1 } } }],
};
const parentTask = { role: 'user', parts: [{ text: '<session_context>fleet</session_context>' }] };
const childTask = { role: 'user', parts: [{ text: 'inspect connection a' }] };

const raw = {
  cell: { arm: 'swarm', monitoring: 'on' },
  rep: 1,
  durationMs: 20000,
  route: { minIntervalMs: 1000 },
  exchanges: [
    exchange(0, [parentTask], 1000, 10, 40),
    exchange(2000, [parentTask, call, result], 2000, 20, 100),
    exchange(5000, [childTask], 500, 5, 60),
    exchange(9000, [childTask, call, result, call, result], 3000, 30, 10),
    { status: 429, startWallMs: 9500, endWallMs: 9600, requestBody: { contents: [parentTask] } },
  ],
};

describe('tier 2 trace replay', () => {
  it('ols2 recovers exact coefficients', () => {
    const [b0, b1, b2] = ols2([1, 2, 3, 5], [2, 1, 4, 3], [7, 6, 13, 13]);
    expect(b0).toBeCloseTo(2);
    expect(b1).toBeCloseTo(1);
    expect(b2).toBeCloseTo(2);
  });

  it('parses roles, usage, calls and tool output from a recorded unit', () => {
    const u = parseUnit(raw);
    expect(u.id).toBe('swarm/on#1');
    expect(u.exchanges).toHaveLength(5);
    expect(u.exchanges.map((e) => e.parent)).toEqual([true, true, false, false, true]);
    expect(u.exchanges[1]).toMatchObject({
      prompt_tokens: 2000,
      visible_tokens: 20,
      thought_tokens: 100,
    });
    expect(u.exchanges[4].prompt_tokens).toBeNull();
    expect(u.exchanges[3].calls).toEqual(['probe|{"c":"a"}', 'probe|{"c":"a"}']);
    expect(u.exchanges[3].tool_output_bytes).toBeGreaterThan(0);
  });

  it('fits the turn model, counts duplicates and adjusts spawn delay for pacing', () => {
    const r = replayTraces([parseUnit(raw)]);
    expect(r.fidelity).toEqual({
      requests_with_usage: 4,
      prompt_tokens: 6500,
      visible_tokens: 65,
      thought_tokens: 210,
    });
    expect(r.calibration.turn.fixed_ms).toBeCloseTo(100);
    expect(r.calibration.turn.per_prompt_token_ms).toBeCloseTo(0.1);
    expect(r.calibration.turn.per_output_token_ms).toBeCloseTo(2);
    expect(r.calibration.base_prompt_tokens).toEqual({ parent: 1000, child: 500 });
    expect(r.calibration.child_spawn_raw_ms).toBe(2460);
    expect(r.calibration.child_spawn_ms).toBe(2000);
    expect(r.bounds.duplicate_calls_within_conversation).toBe(1);
    expect(r.bounds.duplicate_calls_within_unit).toBe(2);
    expect(r.bounds.child_base_prompt_share).toBeCloseTo(500 / 6500);
    expect(r.profiles[0].children).toBe(1);
    expect(r.profile_summary.idle_share).toBeGreaterThan(0);
  });
});
