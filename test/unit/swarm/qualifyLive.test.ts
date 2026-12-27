import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { ModelExchange } from '../../../packages/reliability-bench/src/effectiveAccess/x9/modelProxy';
import {
  geminiModelPort,
  requestSystemText,
  requestToolNames,
  responseFunctionCalls,
  toGeminiContents,
} from '../../../packages/reliability-bench/src/fleetDoctor/arms/geminiModel';
import {
  d4AgentOf,
  liveDelegationEvents,
} from '../../../packages/reliability-bench/src/fleetDoctor/arms/nativeSwarm';
import {
  PROBE_TOOL,
  qualifyChildBody,
} from '../../../packages/reliability-bench/src/swarm/qualifyGemini';
import {
  LIVE_DAILY_REQUEST_CAP,
  ledgerLine,
  ledgerSends,
  liveDelegationPrompt,
  liveDelegationVerdict,
  liveParallelPrompt,
  liveParallelVerdict,
  liveTurns,
  pacificDay,
  qualifyLiveParallelCalls,
} from '../../../packages/reliability-bench/src/swarm/qualifyLive';

const sse = (...parts: Record<string, unknown>[]) =>
  [
    `data: ${JSON.stringify({ candidates: [{ content: { role: 'model', parts } }] })}`,
    `data: ${JSON.stringify({ usageMetadata: { promptTokenCount: 40, totalTokenCount: 52 } })}`,
    '',
  ].join('\n\n');

const call = (name: string, args: Record<string, unknown> = {}) => ({
  functionCall: { name, args },
});

let seq = 0;
function exchange(
  system: string,
  tools: string[],
  response: string,
  contents: unknown[] = [],
  route: ModelExchange['route'] = 'upstream',
): ModelExchange {
  seq += 1;
  return {
    seq,
    arrivalWallMs: 0,
    method: 'POST',
    path: '/v1beta/models/m:streamGenerateContent',
    model: 'm',
    requestBody: {
      systemInstruction: { parts: [{ text: system }] },
      tools: [{ functionDeclarations: tools.map((name) => ({ name })) }],
      contents,
    },
    startWallMs: Date.UTC(2026, 11, 28, 8, 30),
    endWallMs: Date.UTC(2026, 11, 28, 8, 30, 2),
    status: 200,
    route,
    responseText: response,
  } as ModelExchange;
}

describe('Gemini wire helpers', () => {
  it('reads function calls from SSE and plain responses, and request system text and tools', () => {
    expect(responseFunctionCalls(sse({ text: 'ok' }, call('a', { x: 1 }), call('b')))).toEqual([
      { name: 'a', args: { x: 1 } },
      { name: 'b', args: {} },
    ]);
    expect(
      responseFunctionCalls(JSON.stringify({ candidates: [{ content: { parts: [call('c')] } }] })),
    ).toEqual([{ name: 'c', args: {} }]);
    const ex = exchange('You are x', ['t1', 't2'], '');
    expect(requestSystemText(ex.requestBody)).toBe('You are x');
    expect(requestToolNames(ex.requestBody)).toEqual(['t1', 't2']);
  });

  it('groups consecutive tool results into one turn and returns thought signatures', () => {
    const contents = toGeminiContents(
      [
        { role: 'user', text: 'go' },
        {
          role: 'model',
          text: null,
          tool_calls: [
            { id: 'c1', name: 'a', args: {} },
            { id: 'c2', name: 'b', args: { y: 2 } },
          ],
        },
        { role: 'tool', call_id: 'c1', name: 'a', text: 'A' },
        { role: 'tool', call_id: 'c2', name: 'b', text: 'B' },
      ],
      new Map([['c1', 'sig']]),
    );
    expect(contents).toEqual([
      { role: 'user', parts: [{ text: 'go' }] },
      {
        role: 'model',
        parts: [
          { functionCall: { name: 'a', args: {} }, thoughtSignature: 'sig' },
          { functionCall: { name: 'b', args: { y: 2 } } },
        ],
      },
      {
        role: 'user',
        parts: [
          { functionResponse: { name: 'a', response: { output: 'A' } } },
          { functionResponse: { name: 'b', response: { output: 'B' } } },
        ],
      },
    ]);
  });

  it('turns generateContent replies into model turns and sends signatures back', async () => {
    const bodies: { contents: { parts: Record<string, unknown>[] }[] }[] = [];
    const replies = [
      {
        candidates: [
          {
            content: {
              parts: [
                { text: 'thinking', thought: true },
                { ...call('probe', { label: 'a' }), thoughtSignature: 'S1' },
              ],
            },
          },
        ],
        usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 3, thoughtsTokenCount: 2 },
      },
      { candidates: [{ content: { parts: [{ text: 'done' }] } }] },
    ];
    const urls: string[] = [];
    const port = geminiModelPort({
      baseUrl: 'http://127.0.0.1:1/',
      model: 'm1',
      fetchImpl: (async (url: string, init: { body: string }) => {
        urls.push(url);
        bodies.push(JSON.parse(init.body) as (typeof bodies)[number]);
        return new Response(JSON.stringify(replies[bodies.length - 1]), { status: 200 });
      }) as unknown as typeof fetch,
    });
    expect(port.model).toEqual({ tier: 'live', id: 'm1' });
    const tools = [{ name: 'probe', description: 'p', inputSchema: { type: 'object' } }];
    const t1 = await port.turn({
      agent_id: 'w1',
      messages: [{ role: 'user', text: 'go' }],
      tools,
      signal: new AbortController().signal,
    } as never);
    expect(t1.text).toBeNull();
    expect(t1.tool_calls).toEqual([{ id: 'w1-c1', name: 'probe', args: { label: 'a' } }]);
    expect(t1.usage).toEqual({ input_tokens: 10, output_tokens: 5 });
    const t2 = await port.turn({
      agent_id: 'w1',
      messages: [
        { role: 'user', text: 'go' },
        { role: 'model', text: null, tool_calls: t1.tool_calls },
        { role: 'tool', call_id: 'w1-c1', name: 'probe', text: 'ok' },
      ],
      tools,
      signal: new AbortController().signal,
    } as never);
    expect(t2.text).toBe('done');
    expect(urls[0]).toBe('http://127.0.0.1:1/v1beta/models/m1:generateContent');
    expect(bodies[1]?.contents[1]?.parts[0]).toEqual({
      functionCall: { name: 'probe', args: { label: 'a' } },
      thoughtSignature: 'S1',
    });
    const failing = geminiModelPort({
      baseUrl: 'http://x',
      model: 'm1',
      fetchImpl: (async () =>
        new Response(JSON.stringify({ error: { code: 429, message: 'quota' } }), {
          status: 429,
        })) as unknown as typeof fetch,
    });
    await expect(
      failing.turn({ agent_id: 'w', messages: [], tools, signal: undefined } as never),
    ).rejects.toThrow('model request failed: 429 quota');
  });
});

describe('D4 live exchange accounting', () => {
  it('attributes requests by child body and derives delegation events from parent traffic', () => {
    expect(d4AgentOf('You are d4-child-2, a Fleet Doctor investigation subagent. …')).toBe(
      'd4-child-2',
    );
    expect(d4AgentOf('You are a CLI agent')).toBe('d4-parent');
    const calls = [
      { name: 'invoke_agent', args: { agent_name: 'd4-child-1', prompt: 'c01' } },
      { name: 'mcp_fdiag_submit_finding', args: {} },
    ];
    const body = {
      contents: [
        {
          role: 'user',
          parts: [
            {
              functionResponse: {
                name: 'invoke_agent',
                response: { output: "Subagent 'd4-child-2' finished.\nTermination Reason: GOAL" },
              },
            },
            {
              functionResponse: {
                name: 'invoke_agent',
                response: { output: "Subagent 'd4-child-3' finished.\nTermination Reason: ERROR" },
              },
            },
          ],
        },
      ],
    };
    expect(liveDelegationEvents('d4-parent', body, calls)).toEqual([
      { kind: 'delegation', agent_id: 'd4-parent', action: 'complete', child_id: 'd4-child-2' },
      { kind: 'delegation', agent_id: 'd4-parent', action: 'fail', child_id: 'd4-child-3' },
      {
        kind: 'delegation',
        agent_id: 'd4-parent',
        action: 'assign',
        child_id: 'd4-child-1',
        detail: 'c01',
      },
      { kind: 'delegation', agent_id: 'd4-parent', action: 'merge' },
    ]);
    expect(liveDelegationEvents('d4-child-1', body, calls)).toEqual([]);
  });
});

describe('live swarm qualification analysis', () => {
  it('words the checks so parallel calls and delegation are permitted, never required', () => {
    expect(liveParallelPrompt()).not.toMatch(/parallel|same time|concurrent/i);
    expect(liveDelegationPrompt()).toContain('You may delegate parts of the investigation');
    expect(liveDelegationPrompt()).not.toMatch(/must delegate|parallel/i);
  });

  it('scores the parallel check from the calls the model put in each turn', () => {
    const parent = (n: number) =>
      exchange(
        'You are a CLI agent',
        [PROBE_TOOL],
        sse(...Array.from({ length: n }, (_, i) => call(PROBE_TOOL, { label: `l${i}` }))),
      );
    const iv = (start: number) => ({
      agent: 'parent',
      label: 'x',
      start_ms: start,
      end_ms: start + 10,
    });
    const parallel = liveParallelVerdict(liveTurns([parent(3), parent(0)], 0), [
      iv(0),
      iv(1),
      iv(2),
    ]);
    expect(parallel).toMatchObject({
      probe_calls_per_turn: [3, 0],
      max_probe_calls_in_one_turn: 3,
      max_overlap: 3,
      verdict: 'model_parallel',
    });
    expect(
      liveParallelVerdict(liveTurns([parent(1), parent(1), parent(1), parent(0)], 0), []).verdict,
    ).toBe('model_sequential');
    expect(liveParallelVerdict(liveTurns([parent(0)], 0), []).verdict).toBe('no_probe_calls');
    expect(liveParallelVerdict(liveTurns([parent(1), parent(0)], 0), []).verdict).toBe(
      'incomplete',
    );
  });

  it('scores the delegation check: one-turn delegation, children, isolation and results', () => {
    const invoke = (n: string) => call('invoke_agent', { agent_name: n, prompt: 'probe' });
    const child = (i: number, tools: string[]) =>
      exchange(qualifyChildBody(i), tools, sse(call(`mcp_fdq${i + 1}_slow_probe`)));
    const returned = [
      {
        role: 'user',
        parts: ['fdq-child-1', 'fdq-child-2'].map((n) => ({
          functionResponse: {
            name: 'invoke_agent',
            response: { output: `Subagent '${n}' finished.\nTermination Reason: GOAL` },
          },
        })),
      },
    ];
    const exchanges = [
      exchange(
        'cli',
        [PROBE_TOOL, 'invoke_agent'],
        sse(invoke('fdq-child-1'), invoke('fdq-child-2')),
      ),
      child(0, ['mcp_fdq1_slow_probe', 'complete_task']),
      child(1, ['mcp_fdq2_slow_probe', 'complete_task']),
      exchange('cli', [PROBE_TOOL, 'invoke_agent'], sse({ text: 'north ok' }), returned),
    ];
    const intervals = [
      { agent: 'fdq-child-1', label: 'n', start_ms: 0, end_ms: 10 },
      { agent: 'fdq-child-2', label: 's', start_ms: 5, end_ms: 15 },
    ];
    expect(liveDelegationVerdict(exchanges, intervals)).toEqual({
      children: 2,
      invoke_agent_per_turn: [2, 0],
      invoked: ['fdq-child-1', 'fdq-child-2'],
      parent_probe_calls: 0,
      child_model_requests: { 'fdq-child-1': 1, 'fdq-child-2': 1 },
      child_probe_calls: { 'fdq-child-1': 1, 'fdq-child-2': 1 },
      child_tools_isolated: true,
      results_returned: 2,
      max_child_overlap: 2,
      verdict: 'delegated_in_one_turn',
    });
    const leaky = liveDelegationVerdict(
      [
        exchange('cli', [PROBE_TOOL], sse(invoke('fdq-child-1'))),
        child(0, ['mcp_fdq1_slow_probe', PROBE_TOOL]),
        exchange('cli', [PROBE_TOOL], sse(invoke('fdq-child-2'))),
      ],
      [],
    );
    expect(leaky.verdict).toBe('delegated_across_turns');
    expect(leaky.child_tools_isolated).toBe(false);
    const solo = liveDelegationVerdict(
      [exchange('cli', [PROBE_TOOL], sse(call(PROBE_TOOL), call(PROBE_TOOL)))],
      [],
    );
    expect(solo).toMatchObject({ parent_probe_calls: 2, verdict: 'did_it_itself' });
  });

  it('keeps a per-Pacific-day ledger of status lines without bodies', () => {
    expect(pacificDay(Date.UTC(2026, 11, 28, 7, 59))).toBe('2026-12-27');
    expect(pacificDay(Date.UTC(2026, 11, 28, 8, 1))).toBe('2026-12-28');
    const ex = exchange('secret system text', [PROBE_TOOL], sse(call(PROBE_TOOL, { label: 'zz' })));
    const line = ledgerLine(ex, 'm', 'parallel', 'parent');
    expect(JSON.parse(line)).toMatchObject({
      pacificDay: '2026-12-28',
      check: 'parallel',
      agent: 'parent',
      calls: [PROBE_TOOL],
      model: 'm',
      status: 200,
      route: 'upstream',
      promptTokens: 40,
    });
    expect(line).not.toContain('secret system text');
    expect(line).not.toContain('zz');
    const blocked = ledgerLine(exchange('s', [], '', [], 'local_block'), 'm', 'parallel', null);
    const ledger = [
      line,
      line,
      blocked,
      ledgerLine({ ...ex, model: 'other' }, 'm', 'p', null),
    ].join('\n');
    expect(ledgerSends(ledger, '2026-12-28', 'm')).toBe(2);
    expect(ledgerSends(ledger, '2026-12-27', 'm')).toBe(0);
    expect(LIVE_DAILY_REQUEST_CAP).toBe(20);
  });

  it('refuses the reserved model before contacting anything', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fd-live-ledger-'));
    try {
      await expect(
        qualifyLiveParallelCalls(
          { repoRoot: '/nonexistent' },
          {
            model: 'gemini-3.5-flash-lite',
            upstreamBase: 'http://127.0.0.1:1',
            apiKey: 'k',
            minIntervalMs: 0,
            ledgerFile: path.join(dir, 'ledger.jsonl'),
          },
        ),
      ).rejects.toThrow('reserved for a signed experiment');
      expect(fs.existsSync(path.join(dir, 'ledger.jsonl'))).toBe(false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
