import { describe, expect, it } from 'vitest';
import { agentDefinitionMarkdown } from '../../../packages/reliability-bench/src/effectiveAccess/x9/runner';
import {
  ScriptedGeminiServer,
  functionResponseText,
  type ScriptedGeminiExchange,
} from '../../../packages/reliability-bench/src/mock/scriptedGeminiServer';
import {
  FREE_LIVE_ROUTES,
  PROBE_TOOL,
  RESERVED_LIVE_MODELS,
  assertQualificationModel,
  delegationAgentOf,
  delegationPolicy,
  delegationVerdict,
  maxOverlap,
  parallelCallsPolicy,
  parallelVerdict,
  parseProbeLog,
  qualifyChildBody,
  qualifyChildName,
  type ProbeInterval,
} from '../../../packages/reliability-bench/src/swarm/qualifyGemini';

const interval = (agent: string, start_ms: number, end_ms: number): ProbeInterval => ({
  agent,
  label: agent,
  start_ms,
  end_ms,
});

describe('Gemini CLI swarm qualification (pure)', () => {
  it('never qualifies on the reserved model', () => {
    expect(() => assertQualificationModel('gemini-3.5-flash-lite')).toThrow(/reserved/);
    expect(() => assertQualificationModel('gemini-3.8-flash')).not.toThrow();
    for (const r of FREE_LIVE_ROUTES) {
      expect(r.status).toBe('pending_live');
      expect(RESERVED_LIVE_MODELS.some((m) => r.route.includes(m))).toBe(false);
    }
  });

  it('reads probe logs and measures overlap', () => {
    const log = [
      JSON.stringify({ agent: 'a', label: 'x', start_ms: 0, end_ms: 10 }),
      '',
      JSON.stringify({ agent: 'b', label: 'y', start_ms: 5, end_ms: 15 }),
    ].join('\n');
    const parsed = parseProbeLog(log);
    expect(parsed).toHaveLength(2);
    expect(maxOverlap(parsed)).toBe(2);
    expect(maxOverlap([interval('a', 0, 10), interval('b', 10, 20)])).toBe(1);
  });

  it('classifies parallel function-call execution', () => {
    const together = [interval('p', 0, 800), interval('p', 1, 801), interval('p', 2, 802)];
    const serial = [interval('p', 0, 800), interval('p', 800, 1600), interval('p', 1600, 2400)];
    expect(parallelVerdict(3, together, 3).verdict).toBe('concurrent');
    expect(parallelVerdict(3, serial, 3).verdict).toBe('sequential');
    expect(parallelVerdict(3, together.slice(0, 2), 2).verdict).toBe('not_executed');
  });

  it('scripts a parent that emits k probe calls in one turn', () => {
    const policy = parallelCallsPolicy(3);
    const first = policy({
      seq: 1,
      path: '',
      model: null,
      systemText: '',
      toolNames: [PROBE_TOOL],
      contents: [{ role: 'user', parts: [{ text: 'go' }] }],
    }) as { calls: { name: string }[] };
    expect(first.calls.map((c) => c.name)).toEqual([PROBE_TOOL, PROBE_TOOL, PROBE_TOOL]);
  });

  it('attributes children by their own body and requires isolated, returned, concurrent children', () => {
    const req = (systemText: string) => ({
      seq: 1,
      path: '',
      model: null,
      systemText,
      toolNames: [],
      contents: [],
    });
    expect(delegationAgentOf(req(`agents: ${qualifyChildName(1)}`), 2)).toBeNull();
    expect(delegationAgentOf(req(qualifyChildBody(1)), 2)).toBe(1);
    const parent = delegationPolicy(2)(req('parent')) as { calls: { name: string }[] };
    expect(parent.calls.map((c) => c.name)).toEqual(['invoke_agent', 'invoke_agent']);

    const names = [qualifyChildName(0), qualifyChildName(1)];
    const evidence = {
      children: 2,
      invokeAgentCalls: 2,
      requests: names.map((agent, i) => ({
        agent,
        tools: [`mcp_fdq${i + 1}_slow_probe`, 'complete_task'],
      })),
      intervals: [interval(names[0]!, 0, 800), interval(names[1]!, 5, 805)],
      results: names.map((n) => `Subagent '${n}' finished.\nTermination Reason: GOAL\nResult:\nok`),
    };
    const ok = delegationVerdict(evidence);
    expect(ok.verdict).toBe('native_concurrent');
    expect(ok.child_tools_isolated).toBe(true);
    expect(
      delegationVerdict({
        ...evidence,
        intervals: [interval(names[0]!, 0, 800), interval(names[1]!, 800, 1600)],
      }).verdict,
    ).toBe('native_serialized');
    expect(
      delegationVerdict({
        ...evidence,
        requests: [...evidence.requests, { agent: names[0]!, tools: ['run_shell_command'] }],
      }).verdict,
    ).toBe('not_delegated');
  });

  it('writes timeout_mins only when the definition sets it', () => {
    const def = {
      name: 'child-1',
      description: 'A child',
      model: 'm',
      tools: ['mcp_s1_*'],
      mcpServers: { s1: { command: 'node', args: ['a.js'] } },
      body: 'Body text.',
    };
    expect(agentDefinitionMarkdown({ ...def, timeoutMins: 60 })).toContain(
      'tools:\n  - "mcp_s1_*"\ntimeout_mins: 60\nmcp_servers:\n',
    );
    expect(agentDefinitionMarkdown(def)).toContain('tools:\n  - "mcp_s1_*"\nmcp_servers:\n');
  });

  it('writes agent definitions with per-server env, cwd and excluded tools', () => {
    const md = agentDefinitionMarkdown({
      name: 'child-1',
      description: 'A child',
      model: 'm',
      tools: ['mcp_s1_*'],
      mcpServers: {
        s1: {
          command: 'node',
          args: ['a.js'],
          env: { CONFIG: '/x.json' },
          cwd: '/w',
          excludeTools: ['submit_finding'],
        },
      },
      body: 'Body text.',
    });
    expect(md).toContain('  s1:\n    command: "node"\n    args:\n      - "a.js"\n');
    expect(md).toContain('    env:\n      CONFIG: "/x.json"\n    cwd: "/w"\n');
    expect(md).toContain('    exclude_tools:\n      - "submit_finding"\n    trust: true\n');
    const plain = agentDefinitionMarkdown({
      name: 'c',
      description: 'd',
      model: 'm',
      tools: [],
      mcpServers: { s: { command: 'n', args: [] } },
      body: 'b',
    });
    expect(plain).not.toMatch(/env:|cwd:|exclude_tools:/);
  });
});

describe('scripted Gemini server', () => {
  it('answers generateContent with the policy reply, concurrently, and logs each exchange', async () => {
    const seen: ScriptedGeminiExchange[] = [];
    // Each slow request waits in the policy until both have arrived; a server that
    // serialised requests would only get past the barrier through the safety release.
    let inPolicy = 0;
    let peakInPolicy = 0;
    let bothArrived!: () => void;
    const barrier = new Promise<void>((resolve) => (bothArrived = resolve));
    const server = new ScriptedGeminiServer(
      async (req) => {
        if (req.toolNames.includes('slow')) {
          inPolicy += 1;
          peakInPolicy = Math.max(peakInPolicy, inPolicy);
          if (inPolicy === 2) bothArrived();
          await Promise.race([barrier, new Promise((r) => setTimeout(r, 2_000))]);
          inPolicy -= 1;
        }
        return req.toolNames.length > 0
          ? { agent: 'a', calls: [{ name: req.toolNames[0]!, args: { x: 1 } }] }
          : { agent: 'b', text: 'hello' };
      },
      (ex) => seen.push(ex),
    );
    const base = await server.start();
    try {
      const post = (tools: string[], stream: boolean) =>
        fetch(
          `${base}/v1beta/models/m1:${stream ? 'streamGenerateContent?alt=sse' : 'generateContent'}`,
          {
            method: 'POST',
            body: JSON.stringify({
              systemInstruction: { parts: [{ text: 'sys' }] },
              tools: [{ functionDeclarations: tools.map((name) => ({ name })) }],
              contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
            }),
          },
        ).then((r) => r.text());
      const [a, b] = await Promise.all([post(['slow'], true), post(['slow'], false)]);
      expect(peakInPolicy).toBe(2);
      expect(a.startsWith('data: ')).toBe(true);
      expect(JSON.parse(b).candidates[0].content.parts[0].functionCall).toEqual({
        name: 'slow',
        args: { x: 1 },
      });
      const c = JSON.parse(await post([], false));
      expect(c.candidates[0].content.parts[0].text).toBe('hello');
      expect(c.usageMetadata.promptTokenCount).toBeGreaterThan(0);
      expect(seen.map((e) => e.agent).sort()).toEqual(['a', 'a', 'b']);
      expect(server.exchanges()).toHaveLength(3);
      expect(server.policyFailures()).toEqual([]);
    } finally {
      await server.close();
    }
  });

  it('strips the host wrapper from function responses', () => {
    expect(
      functionResponseText({ output: '<untrusted_context>\n{"a":1}\n</untrusted_context>' }),
    ).toBe('{"a":1}');
    expect(functionResponseText({ error: 'boom' })).toBe('boom');
    expect(functionResponseText(null)).toBe('');
  });
});
