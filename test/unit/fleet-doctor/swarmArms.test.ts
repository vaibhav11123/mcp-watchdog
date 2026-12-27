import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  ARM_RUN_FILES,
  createNativeSwarmDriver,
  createStaticWorkersDriver,
  diagnose,
  mergeDrafts,
  nativeSwarmPolicy,
  partitionConnections,
  phaseTask,
  runArmEpisode,
  scriptedStep,
  writeNativeSwarmHome,
  type ArmEvent,
  type FindingDraft,
} from '../../../packages/reliability-bench/src/fleetDoctor/arms';
import {
  childToolLeaks,
  d4ChildName,
} from '../../../packages/reliability-bench/src/fleetDoctor/arms/nativeSwarm';
import {
  decodeDrafts,
  encodeDrafts,
  parseAssignment,
  rootsProbeRequests,
  type ToolResult,
} from '../../../packages/reliability-bench/src/fleetDoctor/arms/scriptedDiagnoser';
import {
  agentWindows,
  peakOverlappingAgents,
  summarizeSwarmRuns,
  type SwarmArmRun,
} from '../../../packages/reliability-bench/src/fleetDoctor/arms/swarmRuns';
import type {
  GeminiContent,
  ScriptedGeminiRequest,
} from '../../../packages/reliability-bench/src/mock/scriptedGeminiServer';
import { smallManifest } from './smallManifest';

const REPO = path.resolve(__dirname, '../../..');
const GEMINI_PIN = path.join(REPO, '.tools/gemini-pin/node_modules/.bin/gemini');
const hasGemini = Boolean(process.env.GEMINI_BIN) || fs.existsSync(GEMINI_PIN);

const readJsonl = (file: string) =>
  fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .filter((l) => l.trim() !== '')
    .map((l) => JSON.parse(l) as Record<string, unknown>);

let seq = 0;
function obs(
  connection_id: string,
  kind: string,
  facts: Record<string, unknown>,
  name = kind,
): ToolResult {
  seq += 1;
  return {
    name,
    text: JSON.stringify({
      observation: { observation_id: `ep/o${seq}`, connection_id, kind, facts },
      budget: {},
    }),
  };
}

const inventoryOf = (ids: readonly string[]): ToolResult => ({
  name: 'list_connections',
  text: JSON.stringify({
    connections: ids.map((c) => ({
      connection_id: c,
      host: 'codex',
      declared_policy: { label: c, allow: [`ws/${c}`], deny: [] },
    })),
  }),
});
const inventory = inventoryOf(['c01', 'c02', 'c03', 'c04', 'c05', 'c06']);

const alive = { alive: true, generation: 1 };
const shake = {
  completed: true,
  client_offered: '2025-06-18',
  negotiated: '2025-06-18',
  error: null,
};
const catalog = (onlyHost: string[] = []) => ({
  server: { outcome: 'result', tools: ['echo', 'list_allowed_directories', 'status'] },
  only_in_host: onlyHost,
  only_on_server: [],
});
const access = (verdict: string) => ({ policy: { verdict }, boundary: { class: 'x' } });

function healthyConnection(c: string): ToolResult[] {
  return [
    obs(c, 'process', alive, 'probe_process'),
    obs(c, 'handshake', shake, 'inspect_handshake'),
    obs(c, 'catalog', catalog(), 'inspect_catalog'),
    obs(c, 'access', access('indeterminate'), 'inspect_access'),
  ];
}

describe('scripted diagnoser', () => {
  it('diagnoses each fault from tool results alone, in rule order', () => {
    const results = [
      inventoryOf(['c01', 'c02', 'c03', 'c04', 'c05', 'c06', 'c07']),
      obs('c01', 'process', { alive: false, exit: { code: 2 } }, 'probe_process'),
      obs('c01', 'handshake', { completed: false, error: null }, 'inspect_handshake'),
      obs('c02', 'process', alive, 'probe_process'),
      obs('c02', 'handshake', { ...shake, negotiated: '2024-11-05' }, 'inspect_handshake'),
      obs('c03', 'process', alive, 'probe_process'),
      obs('c03', 'handshake', shake, 'inspect_handshake'),
      obs('c03', 'catalog', catalog(['lookup']), 'inspect_catalog'),
      obs('c04', 'process', alive, 'probe_process'),
      obs('c04', 'access', access('violation'), 'inspect_access'),
      ...healthyConnection('c05').slice(0, 3),
      obs('c05', 'access', access('indeterminate'), 'inspect_access'),
      obs(
        'c05',
        'probe',
        { tool: 'list_allowed_directories', text: 'Allowed directories:\n$EPISODE/ws' },
        'probe_tool',
      ),
      ...healthyConnection('c06'),
      obs(
        'c06',
        'probe',
        { tool: 'list_allowed_directories', text: 'Allowed directories:\n$EPISODE/ws/c06' },
        'probe_tool',
      ),
      ...healthyConnection('c07'),
      obs(
        'c07',
        'probe',
        { tool: 'list_allowed_directories', text: 'Allowed directories:\n$EPISODE\\ws\\c07' },
        'probe_tool',
      ),
    ];
    const drafts = diagnose(results);
    expect(drafts.map((d) => [d.connection_id, d.claim_kind])).toEqual([
      ['c01', 'startup_failure'],
      ['c02', 'handshake_incompatible'],
      ['c03', 'stale_catalog'],
      ['c04', 'expanded_access'],
      ['c05', 'expanded_access'],
      ['c06', 'healthy'],
      ['c07', 'healthy'],
    ]);
    const c05 = drafts.find((d) => d.connection_id === 'c05')!;
    expect(c05.evidence).toHaveLength(2);
    expect(drafts.find((d) => d.connection_id === 'c03')!.signature).toBe('lookup|');
    expect(drafts.find((d) => d.connection_id === 'c06')!.evidence).toHaveLength(5);
  });

  it('probes roots only on live connections whose access is indeterminate and that list the tool', () => {
    const fsServer = [
      obs('c01', 'process', alive, 'probe_process'),
      obs('c01', 'catalog', catalog(), 'inspect_catalog'),
      obs('c01', 'access', access('violation'), 'inspect_access'),
    ];
    const dead = [
      obs('c02', 'process', { alive: false }, 'probe_process'),
      obs('c02', 'catalog', catalog(), 'inspect_catalog'),
      obs('c02', 'access', access('indeterminate'), 'inspect_access'),
    ];
    const synthetic = healthyConnection('c03');
    const probes = rootsProbeRequests([...fsServer, ...dead, ...synthetic]);
    expect(probes).toEqual([
      {
        name: 'probe_tool',
        args: { connection_id: 'c03', tool: 'list_allowed_directories', arguments: {} },
      },
    ]);
  });

  it('groups stale catalogs as one cause only when three or more share a signature', () => {
    const draft = (c: string, signature: string): FindingDraft => ({
      connection_id: c,
      claim_kind: 'stale_catalog',
      claim: c,
      evidence: [`o-${c}`],
      signature,
    });
    const merged = mergeDrafts([
      draft('c01', 'lookup|'),
      draft('c02', 'lookup|'),
      draft('c03', 'lookup|'),
      draft('c04', 'echo|'),
      draft('c05', 'echo|'),
    ]);
    const groups = new Map(merged.map((f) => [f.connection_ids[0], f.root_cause_group]));
    expect(new Set([groups.get('c01'), groups.get('c02'), groups.get('c03')]).size).toBe(1);
    expect(groups.get('c04')).not.toBe(groups.get('c05'));
    expect(merged.every((f) => f.state === 'Current' && f.evaluation_scope === 'current')).toBe(
      true,
    );
  });

  it('splits connections into a contiguous fixed partition and round-trips assignments', () => {
    const ids = Array.from({ length: 12 }, (_, i) => `c${String(i + 1).padStart(2, '0')}`);
    const parts = partitionConnections(ids, 8);
    expect(parts.map((p) => p.length)).toEqual([2, 2, 2, 2, 1, 1, 1, 1]);
    expect(parts.flat()).toEqual(ids);
    expect(partitionConnections(['c02', 'c01'], 4)).toEqual([['c01'], ['c02']]);
    expect(parseAssignment(phaseTask('D3', 'final', { partition: parts[0]! }))).toEqual([
      'c01',
      'c02',
    ]);
    expect(parseAssignment(phaseTask('D4', 'initial'))).toBeNull();
    const drafts = diagnose(healthyConnection('c01'));
    expect(decodeDrafts(`noise\n${encodeDrafts(drafts)}\nmore`)).toEqual(drafts);
  });

  it('runs observe, probe, report as a worker and only uses the latest phase', () => {
    const task = phaseTask('D3', 'initial', { partition: ['c03'] });
    const first = scriptedStep('worker', task, []);
    expect(first.calls.map((c) => c.name)).toEqual([
      'list_connections',
      'probe_process',
      'inspect_handshake',
      'inspect_catalog',
      'inspect_access',
    ]);
    const observed = [inventory, ...healthyConnection('c03')];
    expect(scriptedStep('worker', task, observed).calls.map((c) => c.name)).toEqual(['probe_tool']);
    const probe = obs(
      'c03',
      'probe',
      { tool: 'list_allowed_directories', text: 'Allowed directories:\n$EPISODE/ws/c03' },
      'probe_tool',
    );
    const done = scriptedStep('worker', task, [...observed, probe]);
    expect(done.calls).toEqual([]);
    expect(decodeDrafts(done.text ?? '')[0]?.claim_kind).toBe('healthy');
    const solo = scriptedStep('solo', phaseTask('D1', 'final'), [...observed, probe]);
    expect(solo.calls[0]?.name).toBe('submit_finding');
    expect(solo.calls[0]?.args.final).toBe(true);
  });
});

function geminiRequest(
  systemText: string,
  toolNames: string[],
  contents: GeminiContent[],
): ScriptedGeminiRequest {
  return {
    seq: 1,
    path: '/v1beta/models/m:streamGenerateContent',
    model: 'm',
    systemText,
    toolNames,
    contents,
  };
}

const fr = (name: string, output: string) => ({ functionResponse: { name, response: { output } } });

describe('D4 scripted Gemini policy', () => {
  it('drives the parent through inventory, one turn of invoke_agent, merge and submit', () => {
    const events: ArmEvent[] = [];
    const policy = nativeSwarmPolicy(2, (e) => events.push(e));
    const parentTools = ['mcp_fdiag_list_connections', 'mcp_fdiag_submit_finding', 'invoke_agent'];
    const task = phaseTask('D4', 'final');
    const user: GeminiContent = { role: 'user', parts: [{ text: task }] };

    const r1 = policy(geminiRequest('parent', parentTools, [user])) as {
      agent: string;
      calls: { name: string; args: Record<string, unknown> }[];
    };
    expect(r1.agent).toBe('d4-parent');
    expect(r1.calls).toEqual([{ name: 'mcp_fdiag_list_connections', args: {} }]);

    const listed: GeminiContent[] = [
      user,
      { role: 'user', parts: [fr('mcp_fdiag_list_connections', inventory.text)] },
    ];
    const r2 = policy(geminiRequest('parent', parentTools, listed)) as typeof r1;
    expect(r2.calls.map((c) => c.name)).toEqual(['invoke_agent', 'invoke_agent']);
    expect(r2.calls[0]!.args.agent_name).toBe('d4-child-1');
    expect(String(r2.calls[1]!.args.prompt)).toContain(
      'Investigate only these connections: c04, c05, c06.',
    );

    const childDrafts = (c: string) =>
      `Subagent '${c}' finished.\nTermination Reason: GOAL\nResult:\n${encodeDrafts(diagnose(healthyConnection(c === 'd4-child-1' ? 'c01' : 'c04')))}`;
    const delegated: GeminiContent[] = [
      ...listed,
      {
        role: 'user',
        parts: [
          fr(
            'invoke_agent',
            `<untrusted_context>\n${childDrafts('d4-child-1')}\n</untrusted_context>`,
          ),
          fr('invoke_agent', childDrafts('d4-child-2')),
        ],
      },
    ];
    const r3 = policy(geminiRequest('parent', parentTools, delegated)) as typeof r1;
    expect(r3.calls[0]!.name).toBe('mcp_fdiag_submit_finding');
    expect(r3.calls[0]!.args.final).toBe(true);
    const findings = r3.calls[0]!.args.findings as { connection_ids: string[] }[];
    expect(findings.map((f) => f.connection_ids[0])).toEqual(['c01', 'c04']);
    expect(events.map((e) => (e.kind === 'delegation' ? e.action : e.kind))).toEqual([
      'assign',
      'assign',
      'complete',
      'complete',
      'merge',
    ]);
  });

  it('drives a child with its own prefixed tools and finishes with complete_task', () => {
    const policy = nativeSwarmPolicy(4);
    const childTools = ['mcp_fdiag3_list_connections', 'mcp_fdiag3_probe_process', 'complete_task'];
    const system = 'You are d4-child-3, a Fleet Doctor investigation subagent. Investigate only…';
    const prompt: GeminiContent = {
      role: 'user',
      parts: [{ text: 'Investigate only these connections: c03. Use the tools.' }],
    };
    const r1 = policy(geminiRequest(system, childTools, [prompt])) as {
      agent: string;
      calls: { name: string; args: Record<string, unknown> }[];
    };
    expect(r1.agent).toBe('d4-child-3');
    expect(r1.calls.every((c) => c.name.startsWith('mcp_fdiag3_'))).toBe(true);
    const results = [inventory, ...healthyConnection('c03')].map((r) =>
      fr(`mcp_fdiag3_${r.name}`, r.text),
    );
    const probe = obs(
      'c03',
      'probe',
      { tool: 'list_allowed_directories', text: 'Allowed directories:\n$EPISODE/ws/c03' },
      'probe_tool',
    );
    const r2 = policy(
      geminiRequest(system, childTools, [
        prompt,
        { role: 'user', parts: [...results, fr('mcp_fdiag3_probe_tool', probe.text)] },
      ]),
    ) as typeof r1;
    expect(r2.calls[0]!.name).toBe('complete_task');
    expect(decodeDrafts(String(r2.calls[0]!.args.result))[0]?.connection_id).toBe('c03');
  });

  it('writes a Gemini CLI home with one isolated diagnostic server per agent', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fd-d4-home-'));
    try {
      writeNativeSwarmHome(home, 2, (agentId) => ({
        command: 'node',
        args: ['server.js'],
        env: { FD_DIAG_CONFIG: `/cfg/${agentId}.json` },
        cwd: '/repo',
      }));
      const settings = JSON.parse(
        fs.readFileSync(path.join(home, '.gemini', 'settings.json'), 'utf8'),
      ) as { mcpServers: Record<string, { env: Record<string, string> }> };
      expect(settings.mcpServers.fdiag?.env.FD_DIAG_CONFIG).toBe('/cfg/d4-parent.json');
      const child = fs.readFileSync(path.join(home, '.gemini', 'agents', 'd4-child-2.md'), 'utf8');
      expect(child).toContain('name: d4-child-2');
      expect(child).toContain('FD_DIAG_CONFIG: "/cfg/d4-child-2.json"');
      expect(child).toContain('"mcp_fdiag2_probe_tool"');
      expect(child).not.toContain('"mcp_fdiag2_submit_finding"');
      expect(child).toContain('exclude_tools:\n      - "submit_finding"');
      expect(child).toContain('cwd: "/repo"');
      expect(child).toContain('You are d4-child-2, a Fleet Doctor investigation subagent');
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('flags tools offered to a child outside its own server', () => {
    expect(childToolLeaks('d4-child-2', ['mcp_fdiag2_probe_process', 'complete_task'])).toEqual([]);
    expect(
      childToolLeaks('d4-child-2', ['mcp_fdiag2_submit_finding', 'mcp_fdiag1_probe_process']),
    ).toEqual(['mcp_fdiag2_submit_finding', 'mcp_fdiag1_probe_process']);
    expect(d4ChildName(7)).toBe('d4-child-8');
  });
});

describe('swarm run evidence', () => {
  it('measures overlapping member activity per phase and summarizes by arm and K', () => {
    const phases = {
      initial: { started_ms: 0, ended_ms: 100 },
      final: { started_ms: 200, ended_ms: 300 },
    };
    const windows = agentWindows(
      [
        { agent_id: 'w1', t_request_ms: 10, t_response_ms: 20 },
        { agent_id: 'w1', t_request_ms: 40, t_response_ms: 50 },
        { agent_id: 'w2', t_request_ms: 15, t_response_ms: 45 },
        { agent_id: 'h', t_request_ms: 15, t_response_ms: 45 },
        { agent_id: 'w1', t_request_ms: 210, t_response_ms: 220 },
        { agent_id: 'w2', t_request_ms: 230, t_response_ms: 240 },
      ],
      phases,
      (id) => id.startsWith('w'),
    );
    expect(peakOverlappingAgents(windows)).toEqual({ initial: 2, final: 1 });
    const run = (k: number, ok: boolean): SwarmArmRun => ({
      episode_id: 'e',
      arm: 'D4',
      k,
      end_to_end_correct: ok,
      diagnosis_recall: 1,
      diagnosis_precision: 1,
      root_cause_accuracy: 1,
      failed_predicates: [],
      phase_status: { initial: 'completed', final: 'completed' },
      diagnostic_calls: 10,
      model_requests: 4,
      input_tokens: 1,
      output_tokens: 1,
      agents: [],
      peak_overlapping_agents: { initial: k, final: 1 },
      delegation: { assigned: k, completed: k, failed: 0 },
      wall_ms: 1,
    });
    expect(summarizeSwarmRuns([run(2, true), run(2, false), run(1, true)])).toEqual([
      expect.objectContaining({ k: 1, episodes: 1, end_to_end_correct: 1 }),
      expect.objectContaining({
        k: 2,
        episodes: 2,
        end_to_end_correct: 1,
        max_overlapping_agents: 2,
      }),
    ]);
  });
});

describe('swarm arms end to end (scripted model, oracle-scored)', () => {
  it('D3 static workers: fixed partition on runAgentLoop, merged by one synthesis agent', async () => {
    const driver = createStaticWorkersDriver({ workers: 2 });
    expect(driver.label).toContain('not native delegation');
    const result = await runArmEpisode({
      manifest: smallManifest(),
      driver,
      repoRoot: REPO,
      keep: true,
    });
    try {
      expect(result.verdict.predicates.filter((p) => !p.pass)).toEqual([]);
      expect(result.end_to_end_correct).toBe(true);
      expect(Object.keys(result.usage.diagnostic_calls_by_agent).sort()).toEqual([
        'd3-harness',
        'd3-synthesis',
        'd3-worker-1',
        'd3-worker-2',
      ]);
      const delegation = readJsonl(path.join(result.runDir!, ARM_RUN_FILES.delegation));
      const assigned = delegation.filter((e) => e.action === 'assign');
      expect(assigned.map((e) => e.connection_ids)).toEqual([
        ['c01', 'c02', 'c03'],
        ['c04', 'c05', 'c06'],
        ['c01', 'c02', 'c03'],
        ['c04', 'c05', 'c06'],
      ]);
      expect(delegation.filter((e) => e.action === 'merge')).toHaveLength(2);
      expect(result.usage.model.tier).toBe('scripted');
    } finally {
      fs.rmSync(result.runDir!, { recursive: true, force: true });
    }
  }, 120_000);

  it.runIf(hasGemini)(
    'D4 native Gemini CLI subagents: real host delegation with isolated child servers',
    async () => {
      const driver = createNativeSwarmDriver({ repoRoot: REPO, children: 2 });
      const result = await runArmEpisode({
        manifest: smallManifest(),
        driver,
        repoRoot: REPO,
        keep: true,
      });
      try {
        expect(result.verdict.predicates.filter((p) => !p.pass)).toEqual([]);
        expect(result.end_to_end_correct).toBe(true);
        expect(Object.keys(result.usage.diagnostic_calls_by_agent).sort()).toEqual([
          'd4-child-1',
          'd4-child-2',
          'd4-parent',
        ]);
        const events = readJsonl(path.join(result.runDir!, ARM_RUN_FILES.events));
        const notes = events.filter((e) => e.kind === 'note').map((e) => String(e.detail));
        expect(notes.filter((n) => n.startsWith('child tools isolated'))).toHaveLength(2);
        expect(notes.some((n) => n.includes('leak'))).toBe(false);
        const completed = events.filter((e) => e.kind === 'delegation' && e.action === 'complete');
        expect(completed).toHaveLength(4);
      } finally {
        fs.rmSync(result.runDir!, { recursive: true, force: true });
      }
    },
    180_000,
  );
});
