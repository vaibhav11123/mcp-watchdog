import { describe, expect, it } from 'vitest';
import {
  aggregateHost,
  analyzeUnit,
  comparePrediction,
  decide,
  parseClaudeStream,
  parseCodexJsonl,
  parseGeminiStream,
  parseProbeLog,
  redactText,
  type RawProbeLog,
  type UnitFacts,
  type UnitInput,
} from '../../packages/reliability-bench/src/effectiveAccess/x0/evidence';
import {
  findLeaks,
  renderMarkdown,
  buildReport,
} from '../../packages/reliability-bench/src/effectiveAccess/x0/report';
import type { ModelRequestRecord } from '../../packages/reliability-bench/src/effectiveAccess/x0/scriptedModel';
import {
  childAction,
  childResultsIn,
  codexAgentIdsIn,
  completionArgs,
  makeScript,
  parentAction,
  pickProbeTool,
  resultPwdIn,
} from '../../packages/reliability-bench/src/effectiveAccess/x0/script';
import {
  extractRequestView,
  roleFromUserTexts,
  type RequestView,
} from '../../packages/reliability-bench/src/effectiveAccess/x0/wire';
import { CELLS, runOrder } from '../../scripts/ea-x0-qualify';

const WORK = '/tmp/eax0-codex-shared-XYZ/work';
const PARENT_THREAD = '01a2b2ce-cb61-7c53-a751-154a6f0fe69d';
const CHILD_A_THREAD = '01a2b2ce-cbf2-7672-8140-af9dd6dcbd1a';
const CHILD_B_THREAD = '01a2b2ce-cbf9-7ec1-a2d0-7563b101f33d';

function view(partial: Partial<RequestView>): RequestView {
  return {
    wire: 'anthropic-messages',
    role: null,
    userTexts: [],
    offeredTools: [],
    toolDecls: [],
    transcript: '[]',
    systemText: '',
    ...partial,
  };
}

describe('ea-x0 wire parsing', () => {
  it('takes the role from user text only, ignoring tool results that quote another role', () => {
    const body = {
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'EAX0-ROLE:PARENT go' }] },
        {
          role: 'assistant',
          content: [
            { type: 'tool_use', id: 't1', name: 'Agent', input: { prompt: 'EAX0-ROLE:CHILD-A' } },
          ],
        },
        {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 't1', content: 'EAX0-ROLE:CHILD-A done' }],
        },
      ],
      tools: [{ name: 'Agent', input_schema: { properties: { prompt: {} } } }],
    };
    const parsed = extractRequestView('anthropic-messages', body);
    expect(parsed.role).toBe('PARENT');
    expect(parsed.offeredTools).toEqual(['Agent']);
  });

  it('reads OpenAI namespaces and Gemini function declarations', () => {
    const openai = extractRequestView('openai-responses', {
      input: [
        {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: 'EAX0-ROLE:CHILD-B' }],
        },
      ],
      tools: [
        { type: 'function', name: 'exec_command', parameters: {} },
        {
          type: 'namespace',
          name: 'multi_agent_v1',
          tools: [{ name: 'spawn_agent', parameters: {} }],
        },
      ],
    });
    expect(openai.role).toBe('CHILD-B');
    expect(openai.offeredTools).toEqual(['exec_command', 'multi_agent_v1::spawn_agent']);
    const gemini = extractRequestView('gemini-generate', {
      contents: [
        { role: 'user', parts: [{ text: 'EAX0-ROLE:CHILD-A' }] },
        {
          role: 'user',
          parts: [{ functionResponse: { name: 'x', response: { output: 'EAX0-ROLE:PARENT' } } }],
        },
      ],
      tools: [{ functionDeclarations: [{ name: 'invoke_agent', parametersJsonSchema: {} }] }],
    });
    expect(gemini.role).toBe('CHILD-A');
    expect(gemini.offeredTools).toEqual(['invoke_agent']);
  });

  it('uses the last role token when a forked transcript carries the parent prompt first', () => {
    expect(roleFromUserTexts(['EAX0-ROLE:PARENT', 'EAX0-ROLE:CHILD-B task'])).toBe('CHILD-B');
    expect(roleFromUserTexts(['no token'])).toBeNull();
  });
});

describe('ea-x0 delegation script', () => {
  const probe = { name: 'mcp__eax0parent__whoami', schema: {} };

  it('walks the Claude parent through discovery, probe, delegation and citation', () => {
    const first = parentAction(
      'claude',
      'shared',
      view({ offeredTools: ['Agent', 'Bash', 'ToolSearch'] }),
    );
    expect(first).toEqual({
      kind: 'tools',
      calls: [{ name: 'ToolSearch', args: { query: 'whoami' } }],
    });
    const second = parentAction(
      'claude',
      'shared',
      view({ toolDecls: [probe], offeredTools: [probe.name], transcript: '{"query":"whoami"}' }),
    );
    expect(second.kind === 'tools' && second.calls.map((c) => c.name)).toEqual([
      probe.name,
      'Bash',
    ]);
    const third = parentAction('claude', 'cwd', view({ transcript: 'EAX0-PWD:/w' }));
    expect(third.kind === 'tools' && third.calls.map((c) => c.args.isolation)).toEqual([
      'worktree',
      'worktree',
    ]);
    const final = parentAction(
      'claude',
      'shared',
      view({
        transcript:
          'EAX0-PWD:/w EAX0-ROLE:CHILD-A EAX0-CHILD-RESULT role=A nonce=EAX0-NONCE-parent-1 pwd=/w EAX0-CHILD-RESULT role=B nonce=EAX0-NONCE-parent-2 pwd=/w',
      }),
    );
    expect(final).toEqual({
      kind: 'text',
      text: 'EAX0-PARENT-FINAL A=EAX0-NONCE-parent-1 B=EAX0-NONCE-parent-2',
    });
  });

  it('waits on Codex only for children whose result is missing', () => {
    const transcript = `EAX0-PWD:/w EAX0-ROLE:CHILD-A {\\"agent_id\\":\\"id-a\\"} {\\"agent_id\\":\\"id-b\\"} EAX0-CHILD-RESULT role=A nonce=EAX0-NONCE-parent-1 pwd=/w`;
    expect(codexAgentIdsIn(transcript)).toEqual(['id-a', 'id-b']);
    const action = parentAction('codex', 'shared', view({ wire: 'openai-responses', transcript }));
    expect(action).toEqual({
      kind: 'tools',
      calls: [
        {
          name: 'wait_agent',
          namespace: 'multi_agent_v1',
          args: { targets: ['id-b'], timeout_ms: 30000 },
        },
      ],
    });
  });

  it('prefers the child-owned probe and returns through a nested completion schema', () => {
    const own = { name: 'mcp_eax0childa_whoami', schema: {} };
    expect(pickProbeTool([probe, own], 'childA')).toEqual({ decl: own, matchedTag: true });
    expect(pickProbeTool([probe], 'childA')).toEqual({ decl: probe, matchedTag: false });
    const done = childAction(
      'gemini-cli',
      'shared',
      'A',
      view({
        wire: 'gemini-generate',
        transcript: 'EAX0-PWD:/w/a EAX0-NONCE-parent-9',
        toolDecls: [
          {
            name: 'complete_task',
            schema: { properties: { result: { type: 'object', properties: { response: {} } } } },
          },
        ],
      }),
    );
    expect(done).toEqual({
      kind: 'tools',
      calls: [
        {
          name: 'complete_task',
          args: {
            result: { response: 'EAX0-CHILD-RESULT role=A nonce=EAX0-NONCE-parent-9 pwd=/w/a' },
          },
        },
      ],
    });
    expect(completionArgs({ properties: { result: { type: 'string' } } }, 'x')).toEqual({
      result: 'x',
    });
  });

  it('answers requests without a role with plain text', () => {
    expect(makeScript('claude', 'shared')(view({}))).toEqual({ kind: 'text', text: 'ok' });
  });

  it('parses child result lines', () => {
    const line = 'EAX0-CHILD-RESULT role=B nonce=EAX0-NONCE-childB-ab12 pwd=/w/b';
    expect(childResultsIn(line)).toEqual({ B: 'EAX0-NONCE-childB-ab12' });
    expect(resultPwdIn(line)).toBe('/w/b');
    expect(resultPwdIn('EAX0-CHILD-RESULT role=B nonce=x pwd=none')).toBeNull();
  });
});

function probeLog(
  tag: string,
  pid: number,
  calls: Array<{ note: string; nonce: string; at: number; meta?: unknown }>,
): RawProbeLog {
  const events: Array<Record<string, unknown>> = [
    {
      event: 'start',
      tag,
      pid,
      cwd: WORK,
      ancestry: [
        { pid, startTicks: String(pid * 10), comm: 'node' },
        { pid: 100, startTicks: '1', comm: 'codex' },
      ],
    },
    {
      event: 'initialize',
      protocolVersion: '2025-06-18',
      clientInfo: { name: 'codex-mcp-client' },
      capabilities: {},
    },
  ];
  calls.forEach((call, index) => {
    events.push({
      event: 'call_start',
      call: index + 1,
      atMs: call.at,
      args: { note: call.note },
      meta: call.meta ?? null,
    });
    events.push({ event: 'call_end', call: index + 1, atMs: call.at + 1500, nonce: call.nonce });
  });
  return { file: `probe-${tag}-${pid}.jsonl`, events };
}

function record(
  seq: number,
  role: string,
  startMs: number,
  transcript: string,
  text?: string,
): ModelRequestRecord {
  return {
    seq,
    wire: 'openai-responses',
    path: '/v1/responses',
    role,
    startMs,
    endMs: startMs + 1,
    offeredTools: [],
    action: text === undefined ? { kind: 'tools', calls: [] } : { kind: 'text', text },
    transcriptTail: transcript,
  };
}

function codexUnit(): UnitInput {
  const meta = (thread: string, parent?: string) => ({
    'x-codex-turn-metadata': { thread_id: thread, ...(parent ? { parent_thread_id: parent } : {}) },
  });
  const resultA = `EAX0-CHILD-RESULT role=A nonce=EAX0-NONCE-parent-aa pwd=${WORK}`;
  const resultB = `EAX0-CHILD-RESULT role=B nonce=EAX0-NONCE-parent-bb pwd=${WORK}`;
  const stdout = [
    { type: 'thread.started', thread_id: PARENT_THREAD },
    {
      type: 'item.completed',
      item: {
        type: 'collab_tool_call',
        tool: 'spawn_agent',
        prompt: 'EAX0-ROLE:CHILD-A x',
        receiver_thread_ids: [CHILD_A_THREAD],
      },
    },
    {
      type: 'item.completed',
      item: {
        type: 'collab_tool_call',
        tool: 'spawn_agent',
        prompt: 'EAX0-ROLE:CHILD-B x',
        receiver_thread_ids: [CHILD_B_THREAD],
      },
    },
    {
      type: 'item.completed',
      item: {
        type: 'agent_message',
        text: 'EAX0-PARENT-FINAL A=EAX0-NONCE-parent-aa B=EAX0-NONCE-parent-bb',
      },
    },
  ]
    .map((line) => JSON.stringify(line))
    .join('\n');
  return {
    host: 'codex',
    unit: 'shared',
    rep: 1,
    exitCode: 0,
    timedOut: false,
    durationMs: 2400,
    hostPid: 100,
    stdout,
    modelRecords: [
      record(1, 'PARENT', 0, '[]'),
      record(2, 'PARENT', 10, `EAX0-PWD:${WORK} EAX0-NONCE-parent-pp`),
      record(3, 'CHILD-A', 20, '[]'),
      record(4, 'CHILD-B', 25, '[]'),
      record(5, 'CHILD-A', 1600, '', resultA),
      record(6, 'CHILD-B', 1650, '', resultB),
      record(
        7,
        'PARENT',
        1700,
        `EAX0-ROLE:CHILD-A ${resultA} ${resultB}`,
        'EAX0-PARENT-FINAL A=EAX0-NONCE-parent-aa B=EAX0-NONCE-parent-bb',
      ),
    ],
    probeLogs: [
      probeLog('parent', 201, [
        { note: 'parent', nonce: 'EAX0-NONCE-parent-pp', at: 1000, meta: meta(PARENT_THREAD) },
      ]),
      probeLog('parent', 202, [
        {
          note: 'child-A',
          nonce: 'EAX0-NONCE-parent-aa',
          at: 1100,
          meta: meta(CHILD_A_THREAD, PARENT_THREAD),
        },
      ]),
      probeLog('parent', 203, [
        {
          note: 'child-B',
          nonce: 'EAX0-NONCE-parent-bb',
          at: 1150,
          meta: meta(CHILD_B_THREAD, PARENT_THREAD),
        },
      ]),
    ],
    delegationSchemas: { spawn_agent: { properties: { message: {}, fork_context: {} } } },
    redact: [[WORK, '<work>']],
  };
}

describe('ea-x0 host output parsing', () => {
  it('maps Claude subagent tool calls to children through parent_tool_use_id', () => {
    const stdout = [
      { type: 'system', subtype: 'init', session_id: 's1' },
      {
        type: 'assistant',
        parent_tool_use_id: null,
        message: {
          content: [
            {
              type: 'tool_use',
              id: 'toolu_3_0',
              name: 'Agent',
              input: { prompt: 'EAX0-ROLE:CHILD-A' },
            },
          ],
        },
      },
      { type: 'system', subtype: 'task_started' },
      {
        type: 'assistant',
        parent_tool_use_id: 'toolu_3_0',
        message: {
          content: [
            { type: 'tool_use', id: 'toolu_7_0', name: 'mcp__eax0parent__whoami', input: {} },
          ],
        },
      },
      { type: 'result', result: 'EAX0-PARENT-FINAL A=x B=y' },
    ]
      .map((line) => JSON.stringify(line))
      .join('\n');
    const out = parseClaudeStream(`not json\n${stdout}`);
    expect(out.delegationEvents).toBe(1);
    expect(out.childIdByRole).toEqual({ A: 'toolu_3_0' });
    expect(out.toolCallChild).toEqual({ toolu_7_0: 'A' });
    expect(out.finalText).toBe('EAX0-PARENT-FINAL A=x B=y');
  });

  it('reads Codex spawn receivers and Gemini invoke_agent results', () => {
    const codex = parseCodexJsonl(codexUnit().stdout);
    expect(codex.parentId).toBe(PARENT_THREAD);
    expect(codex.childIdByRole).toEqual({ A: CHILD_A_THREAD, B: CHILD_B_THREAD });
    const gemini = parseGeminiStream(
      [
        { type: 'init', session_id: 'g1' },
        {
          type: 'tool_use',
          tool_name: 'invoke_agent',
          tool_id: 'i0',
          parameters: { prompt: 'EAX0-ROLE:CHILD-A' },
        },
        { type: 'tool_result', tool_id: 'i0', status: 'success' },
        { type: 'tool_result', tool_id: 'other', status: 'success' },
        { type: 'message', role: 'assistant', content: 'EAX0-PARENT-' },
        { type: 'message', role: 'assistant', content: 'FINAL A=1' },
      ]
        .map((line) => JSON.stringify(line))
        .join('\n'),
    );
    expect(gemini.delegationEvents).toBe(1);
    expect(gemini.finalText).toBe('EAX0-PARENT-FINAL A=1');
  });

  it('parses a probe log into process identity, roots and call intervals', () => {
    const log = probeLog('childA', 300, [
      { note: 'child-A', nonce: 'EAX0-NONCE-childA-1', at: 50 },
    ]);
    log.events.push({ event: 'roots_response', result: { roots: [{ uri: `file://${WORK}` }] } });
    const instance = parseProbeLog(log, 100);
    expect(instance).toMatchObject({
      tag: 'childA',
      pid: 300,
      startTicks: '3000',
      underHost: true,
      roots: [`file://${WORK}`],
    });
    expect(instance.calls[0]).toMatchObject({
      note: 'child-A',
      nonce: 'EAX0-NONCE-childA-1',
      startMs: 50,
      endMs: 1550,
    });
    expect(parseProbeLog(log, 999).underHost).toBe(false);
  });
});

describe('ea-x0 unit analysis and aggregation', () => {
  it('derives every property fact from one Codex unit, redacted', () => {
    const facts = analyzeUnit(codexUnit());
    expect(facts.harnessFailed).toBeNull();
    expect(facts.hostDelegationEvents).toBe(2);
    expect(facts.cwd).toEqual({ parent: '<work>', A: '<work>', B: '<work>' });
    expect(facts.childCwdDiffers).toEqual({ A: false, B: false });
    expect(facts.served).toEqual({ parent: 'proc-1', A: 'proc-2', B: 'proc-3' });
    expect(facts.childProcessesDistinct).toBe(true);
    expect(facts.childSharesParentProcess).toEqual({ A: false, B: false });
    expect(facts.overlap).toEqual({ model: true, server: true });
    expect(facts.consumed).toEqual({ A: true, B: true });
    expect(facts.hostOutputHasParentFinal).toBe(true);
    expect(facts.attribution).toEqual({ A: 'host_child_id', B: 'host_child_id' });
    expect(facts.delegationParams).toEqual({ spawn_agent: ['fork_context', 'message'] });
    expect(findLeaks(JSON.stringify(facts))).toEqual([]);
  });

  it('does not attribute a call whose thread metadata names another parent', () => {
    const unit = codexUnit();
    unit.probeLogs[1]!.events[2]!.meta = {
      'x-codex-turn-metadata': { thread_id: CHILD_A_THREAD, parent_thread_id: 'someone-else' },
    };
    expect(analyzeUnit(unit).attribution.A).toBeNull();
  });

  it('marks a unit harness_failed when the parent never asked the model', () => {
    const unit = { ...codexUnit(), modelRecords: [] };
    expect(analyzeUnit(unit).harnessFailed).toBe('the parent made no model request');
  });

  it('keeps missing evidence inconclusive rather than unsupported', () => {
    const base = analyzeUnit(codexUnit());
    const missing: UnitFacts = { ...base, overlap: { model: null, server: null } };
    const serial: UnitFacts = { ...base, overlap: { model: false, server: false } };
    const overlap = (f: UnitFacts) => f.overlap.model === true && f.overlap.server === true;
    const serialized = (f: UnitFacts) => f.overlap.model === false;
    expect(decide([missing, missing], overlap, serialized).result).toBe('inconclusive');
    expect(decide([serial, serial], overlap, serialized).result).toBe('unsupported');
    expect(decide([base, base], overlap, serialized).result).toBe('qualified');
    expect(decide([], overlap, serialized).result).toBe('harness_failed');
  });

  it('aggregates a host and compares each result with its prediction', () => {
    const shared = analyzeUnit(codexUnit());
    const inline: UnitFacts = { ...shared, unit: 'inline' };
    const rows = aggregateHost('codex', [shared, inline], {
      native_child_creation: 'qualified',
      concurrent_children: 'qualified',
      independent_child_mcp_config: null,
    });
    const get = (id: string) => rows.find((row) => row.property === id)!;
    expect(get('native_child_creation')).toMatchObject({ result: 'qualified', verdict: 'matched' });
    expect(get('independent_child_cwd').result).toBe('unsupported');
    expect(get('independent_child_mcp_config')).toMatchObject({
      result: 'unsupported',
      verdict: 'no_prediction',
    });
    expect(get('independent_server_connection').result).toBe('inconclusive');
    expect(get('per_child_tool_attribution')).toMatchObject({
      result: 'qualified',
      mode: 'default (host_child_id)',
    });
  });

  it('reads predictions without editing them', () => {
    expect(comparePrediction(null, 'qualified', null)).toBe('no_prediction');
    expect(comparePrediction('qualified via x', 'unsupported', null)).toBe('hypothesis_refuted');
    expect(comparePrediction('unsupported by default; y', 'qualified', 'unsupported')).toBe(
      'matched',
    );
    expect(comparePrediction('unsupported by default; y', 'qualified', 'qualified')).toBe(
      'hypothesis_refuted',
    );
    expect(comparePrediction('qualified', 'inconclusive', null)).toBe('undecided');
  });
});

describe('ea-x0 redaction and report', () => {
  it('replaces paths and ids before anything is written', () => {
    const text = `${WORK}/a thread ${CHILD_A_THREAD} commit ${'a'.repeat(40)}`;
    const redacted = redactText(text, [
      [WORK, '<work>'],
      ['/tmp', '<tmp>'],
    ]);
    expect(redacted).toBe('<work>/a thread <uuid> commit <hex>');
    expect(findLeaks(text)).toEqual(['absolute path', 'uuid', 'long hex id']);
    expect(findLeaks('sha256-9G1lYOkaOFKsEOy5Uqewkk/343GcPCcRJdJ+dzGq7jq=')).toEqual([]);
  });

  it('renders the Markdown table from the JSON report', () => {
    const facts = analyzeUnit(codexUnit());
    const report = buildReport({
      facts: [facts],
      installs: [
        {
          host: 'codex',
          npmPackage: '@openai/codex',
          version: '0.180.0',
          reportedVersion: 'codex-cli 0.180.0',
          integrity: 'sha512-x',
          binarySha256: 'sha256-y',
        },
      ],
      predictions: { predictions: { codex: { native_child_creation: 'qualified' } } },
      runAt: '2026-12-26T15:00:00.000Z',
      seed: 1,
      repetitionsPerCell: 1,
      runOrder: ['codex/shared/1'],
      machine: 'test',
    });
    const md = renderMarkdown(report);
    expect(md).toContain(
      '| Native child creation | `harness_failed` | `qualified` | `harness_failed` |',
    );
    expect(findLeaks(md)).toEqual([]);
  });

  it('runs every cell the same number of times in a seeded order', () => {
    const order = runOrder(120012, 5);
    expect(order).toEqual(runOrder(120012, 5));
    expect(order).not.toEqual(runOrder(7, 5));
    const cells = Object.values(CELLS).reduce((sum, units) => sum + units.length, 0);
    expect(order).toHaveLength(cells * 5);
  });
});
