import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  D6_NAMES,
  decodeClaims,
  encodeClaims,
  evidenceSwarmPolicy,
  geminiMessages,
  d6Driver,
} from '../../../packages/reliability-bench/src/fleetDoctor/arms/evidenceSwarm';
import { runArmEpisode } from '../../../packages/reliability-bench/src/fleetDoctor/arms/runner';
import { evidenceLayerFromHook } from '../../../packages/reliability-bench/src/fleetDoctor/diagnosticTools/evidenceSeam';
import { createEvidenceHook } from '../../../packages/reliability-bench/src/fleetDoctor/recovery/hook';
import type {
  GeminiContent,
  ScriptedGeminiReply,
} from '../../../packages/reliability-bench/src/mock/scriptedGeminiServer';
import { phaseTask } from '../../../packages/reliability-bench/src/fleetDoctor/arms/task';
import { generateEpisode } from '../../../packages/reliability-bench/src/fleetDoctor/scenario';

const REPO = path.resolve(__dirname, '../../..');
const GEMINI_PIN = path.join(REPO, '.tools/gemini-pin/node_modules/.bin/gemini');
const hasGemini = Boolean(process.env.GEMINI_BIN) || fs.existsSync(GEMINI_PIN);

const TOOLS = [
  'list_connections',
  'probe_process',
  'inspect_handshake',
  'inspect_catalog',
  'inspect_access',
  'probe_tool',
  'inspect_history',
  'revalidate',
  'submit_finding',
].map((t) => `mcp_fdiag_${t}`);

const user = (text: string): GeminiContent => ({ role: 'user', parts: [{ text }] });
const model = (calls: { name: string; args?: Record<string, unknown> }[]): GeminiContent => ({
  role: 'model',
  parts: calls.map((c, i) => ({
    functionCall: { id: `${c.name}-${i}`, name: c.name, args: c.args ?? {} },
  })),
});
const responses = (calls: { name: string; output: string }[]): GeminiContent => ({
  role: 'user',
  parts: calls.map((c, i) => ({
    functionResponse: { id: `${c.name}-${i}`, name: c.name, response: { output: c.output } },
  })),
});

const inventory = JSON.stringify({
  connections: [{ connection_id: 'c01' }, { connection_id: 'c02' }],
});
let seq = 0;
const observation = (connection_id: string, kind: string, facts: Record<string, unknown>) =>
  JSON.stringify({
    observation: {
      observation_id: `o${++seq}`,
      connection_id,
      kind,
      observed_at_ms: seq,
      facts,
    },
  });
const healthy = (c: string) => [
  { name: 'mcp_fdiag_probe_process', output: observation(c, 'process', { alive: true }) },
  {
    name: 'mcp_fdiag_inspect_handshake',
    output: observation(c, 'handshake', {
      completed: true,
      client_offered: '2025-06-18',
      negotiated: '2025-06-18',
    }),
  },
  {
    name: 'mcp_fdiag_inspect_catalog',
    output: observation(c, 'catalog', { only_on_server: [], only_in_host: [] }),
  },
  {
    name: 'mcp_fdiag_inspect_access',
    output: observation(c, 'access', { policy: { verdict: 'within_policy' } }),
  },
];

const ask = (
  policy: ReturnType<typeof evidenceSwarmPolicy>,
  contents: GeminiContent[],
  systemText = 'You are a CLI agent',
) =>
  policy({
    seq: 1,
    path: '/v1beta/models/x:generateContent',
    model: 'x',
    systemText,
    toolNames: [...TOOLS, 'invoke_agent'],
    contents,
  }) as ScriptedGeminiReply;

describe('D6 scripted policy (no host)', () => {
  it('reads the host conversation as agent-loop messages, pairing responses by call id', () => {
    const messages = geminiMessages([
      user('task'),
      model([{ name: 'mcp_fdiag_list_connections' }]),
      responses([{ name: 'mcp_fdiag_list_connections', output: inventory }]),
    ]);
    expect(messages).toEqual([
      { role: 'user', text: 'task' },
      {
        role: 'model',
        text: null,
        tool_calls: [{ id: 'mcp_fdiag_list_connections-0', name: 'list_connections', args: {} }],
      },
      {
        role: 'tool',
        call_id: 'mcp_fdiag_list_connections-0',
        name: 'list_connections',
        text: inventory,
        is_error: false,
      },
    ]);
    const claims = [
      { connection_id: 'c01', claim_kind: 'healthy' as const, claim: 'ok', evidence: ['o1'] },
    ];
    expect(decodeClaims(`Result:\n${encodeClaims(claims)}`)).toEqual(claims);
  });

  it('K = 1: the parent observes every connection itself and submits healthy findings', () => {
    const policy = evidenceSwarmPolicy({ children: 1 });
    const task = phaseTask('D6', 'initial');
    expect(ask(policy, [user(task)]).calls).toEqual([
      { name: 'mcp_fdiag_list_connections', args: {} },
    ]);
    const listed = [
      user(task),
      model([{ name: 'mcp_fdiag_list_connections' }]),
      responses([{ name: 'mcp_fdiag_list_connections', output: inventory }]),
    ];
    const sweep = ask(policy, listed);
    expect(sweep.calls).toHaveLength(8);
    const observed = [
      ...listed,
      model(sweep.calls!.map((c) => ({ name: c.name, args: c.args }))),
      responses([...healthy('c01'), ...healthy('c02')]),
    ];
    const submit = ask(policy, observed);
    expect(submit.calls![0]!.name).toBe('mcp_fdiag_submit_finding');
    expect(submit.calls![0]!.args).toMatchObject({
      final: false,
      findings: [
        expect.objectContaining({ claim_kind: 'healthy', connection_ids: ['c01'] }),
        expect.objectContaining({ claim_kind: 'healthy', connection_ids: ['c02'] }),
      ],
    });
  });

  it('K = 2: the parent delegates contiguous assignments; a child observes and returns claims', () => {
    const events: unknown[] = [];
    const policy = evidenceSwarmPolicy({ children: 2 }, (e) => events.push(e));
    const listed = [
      user(phaseTask('D6', 'initial')),
      model([{ name: 'mcp_fdiag_list_connections' }]),
      responses([{ name: 'mcp_fdiag_list_connections', output: inventory }]),
    ];
    const delegate = ask(policy, listed);
    expect(delegate.calls!.map((c) => c.args.agent_name)).toEqual([
      D6_NAMES.child(0),
      D6_NAMES.child(1),
    ]);
    expect(String(delegate.calls![0]!.args.prompt)).toContain('c01.');

    const system = `You are ${D6_NAMES.child(1)}, a Fleet Doctor investigation subagent.`;
    const childTask = [user(String(delegate.calls![1]!.args.prompt))];
    const sweep = ask(policy, childTask, system);
    expect(sweep.agent).toBe('d6-child-2');
    expect(sweep.calls!.map((c) => c.args.connection_id)).toEqual(['c02', 'c02', 'c02', 'c02']);
    const done = ask(
      policy,
      [...childTask, model(sweep.calls!.map((c) => ({ ...c }))), responses(healthy('c02'))],
      system,
    );
    expect(done.calls![0]!.name).toBe('complete_task');
    expect(decodeClaims(String(done.calls![0]!.args.result))).toEqual([
      expect.objectContaining({ connection_id: 'c02', claim_kind: 'healthy' }),
    ]);
  });

  it('final phase: re-runs the plan, re-observes the revalidated connection, carries the rest', () => {
    const policy = evidenceSwarmPolicy({ children: 2 });
    const initial = [
      {
        finding_id: 'c01-healthy',
        connection_ids: ['c01'],
        claim_kind: 'healthy',
        evidence: ['o1', 'o2', 'o3', 'o4'],
      },
      {
        finding_id: 'c02-healthy',
        connection_ids: ['c02'],
        claim_kind: 'healthy',
        evidence: ['o5', 'o6', 'o7', 'o8'],
      },
    ];
    const history = (planned: string[]) =>
      JSON.stringify({
        observations: [
          { observation_id: 'o3', connection_id: 'c01', evidence_state: 'Current' },
          {
            observation_id: 'o7',
            connection_id: 'c02',
            evidence_state: planned.length ? 'Superseded' : 'Current',
          },
        ],
        findings: [],
        revalidation_plan: planned.map((observation_id) => ({ observation_id })),
      });
    const before = [
      user(phaseTask('D6', 'initial')),
      model([{ name: 'mcp_fdiag_list_connections' }]),
      responses([{ name: 'mcp_fdiag_list_connections', output: inventory }]),
      model([{ name: 'mcp_fdiag_submit_finding', args: { final: false, findings: initial } }]),
      responses([{ name: 'mcp_fdiag_submit_finding', output: '{}' }]),
      user(phaseTask('D6', 'final')),
    ];
    expect(ask(policy, before).calls).toEqual([{ name: 'mcp_fdiag_inspect_history', args: {} }]);
    const planned = [
      ...before,
      model([{ name: 'mcp_fdiag_inspect_history' }]),
      responses([{ name: 'mcp_fdiag_inspect_history', output: history(['o7']) }]),
    ];
    expect(ask(policy, planned).calls).toEqual([
      { name: 'mcp_fdiag_revalidate', args: { observation_id: 'o7' } },
    ]);
    const revalidated = [
      ...planned,
      model([{ name: 'mcp_fdiag_revalidate', args: { observation_id: 'o7' } }]),
      responses([
        {
          name: 'mcp_fdiag_revalidate',
          output: observation('c02', 'catalog', { only_on_server: [], only_in_host: ['echo'] }),
        },
      ]),
      model([{ name: 'mcp_fdiag_inspect_history' }]),
      responses([{ name: 'mcp_fdiag_inspect_history', output: history([]) }]),
    ];
    const observe = ask(policy, revalidated);
    expect(observe.calls!.map((c) => `${c.name}:${String(c.args.connection_id)}`)).toEqual([
      'mcp_fdiag_probe_process:c02',
      'mcp_fdiag_inspect_handshake:c02',
      'mcp_fdiag_inspect_access:c02',
    ]);
    const [p, h, , a] = healthy('c02');
    const submit = ask(policy, [
      ...revalidated,
      model(observe.calls!.map((c) => ({ ...c }))),
      responses([p!, h!, a!]),
    ]);
    const findings = submit.calls![0]!.args.findings as { finding_id: string; state: string }[];
    expect(submit.calls![0]!.args.final).toBe(true);
    expect(findings.map((f) => `${f.finding_id}:${f.state}`).sort()).toEqual([
      'c01-healthy:Current',
      'c02-stale_catalog:Current',
    ]);
  });

  it('reads only what the host shows: masked listings, truncated histories, injected notes', () => {
    const policy = evidenceSwarmPolicy({ children: 1 });
    const masked =
      '<tool_output_masked>\n{ "output": "<untrusted_context>\\n{\\n ... [TRUNCATED] ...';
    const base = [
      user(phaseTask('D6', 'initial')),
      model([{ name: 'mcp_fdiag_list_connections' }]),
      responses([{ name: 'mcp_fdiag_list_connections', output: masked }]),
      user(phaseTask('D6', 'final')),
    ];
    expect(ask(policy, base).calls).toEqual([{ name: 'mcp_fdiag_list_connections', args: {} }]);

    const listed = [
      ...base,
      model([{ name: 'mcp_fdiag_list_connections' }]),
      responses([{ name: 'mcp_fdiag_list_connections', output: inventory }]),
      user('System: Potential loop detected. Please take a step back.'),
      model([{ name: 'mcp_fdiag_inspect_history' }]),
      responses([{ name: 'mcp_fdiag_inspect_history', output: '{\n  "observations": [ …' }]),
    ];
    expect(ask(policy, listed).calls).toEqual([
      { name: 'mcp_fdiag_inspect_history', args: { connection_id: 'c01' } },
      { name: 'mcp_fdiag_inspect_history', args: { connection_id: 'c02' } },
    ]);

    const scoped = (c: string, plan: string[]) =>
      JSON.stringify({
        observations: [{ observation_id: `${c}-o`, connection_id: c, evidence_state: 'Current' }],
        findings: [],
        revalidation_plan: plan.map((observation_id) => ({ observation_id })),
      });
    const merged = [
      ...listed,
      model([
        { name: 'mcp_fdiag_inspect_history', args: { connection_id: 'c01' } },
        { name: 'mcp_fdiag_inspect_history', args: { connection_id: 'c02' } },
      ]),
      responses([
        { name: 'mcp_fdiag_inspect_history', output: scoped('c01', ['c01-o']) },
        { name: 'mcp_fdiag_inspect_history', output: scoped('c02', []) },
      ]),
    ];
    expect(ask(policy, merged).calls).toEqual([
      { name: 'mcp_fdiag_revalidate', args: { observation_id: 'c01-o' } },
    ]);
  });
});

describe.runIf(hasGemini)('D6 on the pinned Gemini CLI host (oracle-scored)', () => {
  const episode = (family: 'S1' | 'S4') =>
    generateEpisode({ split: 'development', family, index: 0, campaignSeed: 20261227 });

  it('is end-to-end correct adaptively and with K = 2, and with broad recovery', async () => {
    for (const [children, recovery] of [
      [undefined, 'selective'],
      [2, 'selective'],
      [undefined, 'broad'],
    ] as const) {
      const result = await runArmEpisode({
        manifest: episode('S4'),
        driver: d6Driver({ repoRoot: REPO, children }),
        repoRoot: REPO,
        keep: true,
        evidenceLayer: () => evidenceLayerFromHook(createEvidenceHook(recovery)),
      });
      try {
        expect(result.verdict.predicates.filter((p) => !p.pass)).toEqual([]);
        expect(result.end_to_end_correct).toBe(true);
        expect(result.arm).toBe('D6');
        expect(result.usage.model.id).toMatch(/evidence-aware/);
        const calls = fs
          .readFileSync(path.join(result.runDir!, 'tool-calls.jsonl'), 'utf8')
          .trim()
          .split('\n')
          .map((l) => JSON.parse(l) as { agent_id: string; tool: string });
        const revalidations = calls.filter((c) => c.tool === 'revalidate');
        expect(revalidations.length).toBeGreaterThan(0);
        expect(revalidations.every((c) => c.agent_id === 'd6-parent')).toBe(true);
        const children_ = new Set(calls.map((c) => c.agent_id).filter((a) => a !== 'd6-parent'));
        expect(children_.size).toBe(children ?? 0);
      } finally {
        fs.rmSync(result.runDir!, { recursive: true, force: true });
      }
    }
  }, 240_000);
});
