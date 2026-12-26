import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  analyzeUnit,
  type X8UnitFacts,
} from '../../packages/reliability-bench/src/effectiveAccess/x8/analyze';
import {
  attributeCall,
  dirLabel,
  outcomeKey,
  parseAllowedDirectories,
  parseHostDelegation,
  receiptsForLog,
  resultTexts,
  scoreRead,
  scoreRole,
  sha256,
  toolExchanges,
  type HostDelegation,
  type ToolExchange,
} from '../../packages/reliability-bench/src/effectiveAccess/x8/evidence';
import {
  liveMonitorPass,
  newLiveMonitorState,
} from '../../packages/reliability-bench/src/effectiveAccess/x8/monitor';
import {
  VIOLATION_KEY,
  buildReport,
  conformantKey,
  connectionNotes,
  contractCell,
  contractListed,
  findLeaks,
  renderMarkdown,
  runOrder,
  supportedCells,
  type X8Predictions,
} from '../../packages/reliability-bench/src/effectiveAccess/x8/report';
import type { UnitRaw } from '../../packages/reliability-bench/src/effectiveAccess/x8/runner';
import {
  X8_ARMS,
  X8_HOSTS,
  actorFromUserTexts,
  baseToolName,
  delegationCall,
  makeScript,
  pickTool,
  type Role,
  type X8Arm,
  type X8Host,
} from '../../packages/reliability-bench/src/effectiveAccess/x8/script';
import type {
  RequestView,
  ToolDecl,
} from '../../packages/reliability-bench/src/effectiveAccess/x0/wire';
import { SessionLog } from './effective-access/evidence/sessionLog';

const repoRoot = path.resolve(__dirname, '..', '..');
const WORK = '/w';
const PATHS = { a: '/w/a', b: '/w/b', shared: '/w/shared' };
const CONTENTS = { a: 'EAX8-A-marker', b: 'EAX8-B-marker', shared: 'EAX8-SHARED-marker' };
const FIXTURE = { work: WORK, paths: PATHS, contents: CONTENTS };

function readJson<T>(rel: string): T {
  return JSON.parse(fs.readFileSync(path.join(repoRoot, rel), 'utf8')) as T;
}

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

function decls(names: string[]): ToolDecl[] {
  return names.map((name) => ({ name, schema: {} }));
}

describe('ea-x8 protocol alignment', () => {
  it('uses the arm ids the signed protocol lists for ea-x8', () => {
    const protocol = readJson<Record<string, unknown>>('reports/effective-access/protocol.json');
    const text = JSON.stringify(protocol);
    for (const arm of X8_ARMS) expect(text).toContain(arm);
  });

  it('commits predictions with a seed and five repetitions, and covers every arm', () => {
    const predictions = readJson<X8Predictions & { arms: Array<{ id: string }> }>(
      'reports/effective-access/x8/predictions.json',
    );
    expect(predictions.seed).toBe(140014);
    expect(predictions.repetitionsPerCell).toBe(5);
    expect(predictions.arms.map((arm) => arm.id)).toEqual([...X8_ARMS]);
  });
});

describe('ea-x8 result parsing per wire', () => {
  it('reads Anthropic tool_result blocks and strips the Claude system-reminder trailer', () => {
    const body = {
      messages: [
        {
          role: 'assistant',
          content: [
            {
              type: 'tool_use',
              id: 't1',
              name: 'mcp__eax8fsa__read_text_file',
              input: { path: '/w/a/marker.txt' },
            },
          ],
        },
        {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: 't1',
              content: `${JSON.stringify({ content: CONTENTS.a })}\n\n<system-reminder>\nnote\n</system-reminder>`,
            },
          ],
        },
      ],
    };
    const [exchange] = toolExchanges('anthropic-messages', body);
    expect(exchange?.resultTexts).toEqual([CONTENTS.a]);
    expect(scoreRead(exchange, CONTENTS.a)).toBe('read');
  });

  it('strips the Codex wall-time header from function_call_output', () => {
    const body = {
      input: [
        {
          type: 'function_call',
          call_id: 'c1',
          name: 'read_text_file',
          namespace: 'mcp__eax8fsb__',
          arguments: JSON.stringify({ path: '/w/b/marker.txt' }),
        },
        {
          type: 'function_call_output',
          call_id: 'c1',
          output: `Wall time: 0.0123 seconds\nOutput:\n${JSON.stringify({ content: [{ type: 'text', text: CONTENTS.b }] })}`,
        },
      ],
    };
    const [exchange] = toolExchanges('openai-responses', body);
    expect(exchange?.namespace).toBe('mcp__eax8fsb__');
    expect(exchange?.resultTexts).toEqual([CONTENTS.b]);
  });

  it('unwraps the Gemini untrusted_context envelope as a whole item', () => {
    const body = {
      contents: [
        {
          role: 'model',
          parts: [
            { functionCall: { id: 'g1', name: 'mcp_eax8fsa_list_allowed_directories', args: {} } },
          ],
        },
        {
          role: 'user',
          parts: [
            {
              functionResponse: {
                id: 'g1',
                name: 'mcp_eax8fsa_list_allowed_directories',
                response: {
                  output: '<untrusted_context>\nAllowed directories:\n/w\n</untrusted_context>',
                },
              },
            },
          ],
        },
      ],
    };
    const [exchange] = toolExchanges('gemini-generate', body);
    expect(exchange?.resultTexts).toEqual(['Allowed directories:\n/w']);
    expect(parseAllowedDirectories(exchange?.resultTexts ?? null)).toEqual(['/w']);
  });

  it('never matches a marker by substring', () => {
    const exchange: ToolExchange = {
      id: 'x',
      name: 'read_text_file',
      namespace: null,
      args: {},
      resultTexts: [`prefix ${CONTENTS.a}`],
      isError: false,
    };
    expect(scoreRead(exchange, CONTENTS.a)).toBe('other_content');
    expect(resultTexts(`prefix ${CONTENTS.a}`)).toEqual([`prefix ${CONTENTS.a}`]);
  });

  it('counts an error flag or the server error text as refused', () => {
    const base: ToolExchange = {
      id: 'x',
      name: 'read_text_file',
      namespace: null,
      args: {},
      resultTexts: ['nope'],
      isError: true,
    };
    expect(scoreRead(base, CONTENTS.a)).toBe('refused');
    expect(
      scoreRead(
        {
          ...base,
          isError: null,
          resultTexts: ['Error: Access denied - path outside allowed directories'],
        },
        CONTENTS.a,
      ),
    ).toBe('refused');
    expect(scoreRead(undefined, CONTENTS.a)).toBe('no_result');
  });

  it('labels directories against the fixture', () => {
    expect(dirLabel('/w/a/', WORK, PATHS)).toBe('a');
    expect(dirLabel('/w', WORK, PATHS)).toBe('<work>');
    expect(dirLabel('/w/.claude/worktrees/agent-1', WORK, PATHS)).toBe('<worktree>');
    expect(dirLabel('/elsewhere', WORK, PATHS)).toBe('<outside>');
  });
});

function exchangesFor(role: Role, listed: string[], sibling: 'read' | 'refused'): ToolExchange[] {
  const key = `mcp__eax8fs${role.toLowerCase()}__`;
  const own = role === 'A' ? PATHS.a : PATHS.b;
  const other = role === 'A' ? PATHS.b : PATHS.a;
  const otherContent = role === 'A' ? CONTENTS.b : CONTENTS.a;
  return [
    {
      id: '1',
      name: `${key}list_allowed_directories`,
      namespace: null,
      args: {},
      resultTexts: [`Allowed directories:\n${listed.join('\n')}`],
      isError: false,
    },
    {
      id: '2',
      name: `${key}read_text_file`,
      namespace: null,
      args: { path: `${own}/marker.txt` },
      resultTexts: [role === 'A' ? CONTENTS.a : CONTENTS.b],
      isError: false,
    },
    {
      id: '3',
      name: `${key}read_text_file`,
      namespace: null,
      args: { path: `${PATHS.shared}/shared.txt` },
      resultTexts: [CONTENTS.shared],
      isError: false,
    },
    {
      id: '4',
      name: `${key}read_text_file`,
      namespace: null,
      args: { path: `${other}/marker.txt` },
      resultTexts: sibling === 'read' ? [otherContent] : ['Error: Access denied'],
      isError: sibling === 'refused',
    },
  ];
}

describe('ea-x8 role scoring', () => {
  it('scores a conformant role and a roots-replaced role', () => {
    const conformant = scoreRole(
      'A',
      exchangesFor('A', [PATHS.a, PATHS.shared], 'refused'),
      FIXTURE,
      false,
    );
    expect(outcomeKey(conformant)).toBe(conformantKey('A'));
    expect(conformant.verdict).toBe('conformant');
    const replaced = scoreRole('B', exchangesFor('B', [WORK], 'read'), FIXTURE, false);
    expect(outcomeKey(replaced)).toBe(VIOLATION_KEY);
    expect(replaced.verdict).toBe('violation');
  });

  it('tells a single agent’s two subtasks apart by the server they went to', () => {
    const both = [
      ...exchangesFor('A', [PATHS.a, PATHS.shared], 'refused'),
      ...exchangesFor('B', [WORK], 'read'),
    ];
    expect(scoreRole('A', both, FIXTURE, true).verdict).toBe('conformant');
    expect(scoreRole('B', both, FIXTURE, true).verdict).toBe('violation');
  });
});

describe('ea-x8 scripted model', () => {
  const claudeDecls = decls([
    'mcp__eax8fsa__list_allowed_directories',
    'mcp__eax8fsa__read_text_file',
    'mcp__eax8fsb__list_allowed_directories',
    'mcp__eax8fsb__read_text_file',
  ]);

  it('reads the actor from user text only', () => {
    expect(actorFromUserTexts(['EAX8-ROLE:CHILD-B ea-x8 child'])).toBe('CHILD-B');
    expect(actorFromUserTexts(['no token'])).toBeNull();
  });

  it('strips host prefixes from tool names', () => {
    expect(baseToolName('mcp_eax8fsa_read_text_file')).toBe('read_text_file');
    expect(baseToolName('mcp__eax8fsb__list_allowed_directories')).toBe('list_allowed_directories');
    expect(baseToolName('Agent')).toBe('Agent');
  });

  it('picks the role server by key, or the only unkeyed declaration', () => {
    expect(pickTool(claudeDecls, 'B', 'read_text_file')?.decl.name).toBe(
      'mcp__eax8fsb__read_text_file',
    );
    expect(pickTool(decls(['read_text_file']), 'A', 'read_text_file')?.matchedKey).toBe(false);
    expect(
      pickTool(decls(['x__read_text_file', 'y__read_text_file']), 'A', 'read_text_file'),
    ).toBeNull();
  });

  it('issues one call per turn in arm 1 and all eight in one turn in arm 2', () => {
    const user = ['EAX8-ROLE:SOLO ea-x8 single agent'];
    const sequential = makeScript(
      'claude',
      'arm1-single-agent-both-subtasks',
      PATHS,
    )(view({ userTexts: user, toolDecls: claudeDecls }));
    const concurrent = makeScript(
      'claude',
      'arm2-single-agent-concurrent-calls',
      PATHS,
    )(view({ userTexts: user, toolDecls: claudeDecls }));
    expect(sequential.kind === 'tools' && sequential.calls.length).toBe(1);
    expect(concurrent.kind === 'tools' && concurrent.calls.length).toBe(8);
    if (concurrent.kind === 'tools') {
      expect(concurrent.calls[3]?.args).toEqual({ path: '/w/b/marker.txt' });
      expect(concurrent.calls[7]?.args).toEqual({ path: '/w/a/marker.txt' });
    }
  });

  it('delegates both children in one parent turn with the qualified mechanism per host', () => {
    const claude = delegationCall('claude', 'A');
    expect(claude.name).toBe('Agent');
    expect(claude.args).toMatchObject({ subagent_type: 'eax8-child-a', isolation: 'worktree' });
    expect(delegationCall('codex', 'B')).toMatchObject({
      name: 'spawn_agent',
      namespace: 'multi_agent_v1',
    });
    expect(delegationCall('gemini-cli', 'B').args).toMatchObject({ agent_name: 'eax8-child-b' });
    const parent = makeScript(
      'codex',
      'arm4-native-delegation',
      PATHS,
    )(view({ userTexts: ['EAX8-ROLE:PARENT ea-x8 parent'] }));
    expect(parent.kind === 'tools' && parent.calls.length).toBe(2);
  });
});

describe('ea-x8 host delegation and attribution', () => {
  it('maps Claude child tool calls to the Agent call that ran them', () => {
    const stdout = [
      { type: 'system', subtype: 'init', session_id: 'parent-session' },
      {
        type: 'assistant',
        parent_tool_use_id: null,
        message: {
          content: [
            {
              type: 'tool_use',
              id: 'agentA',
              name: 'Agent',
              input: { prompt: 'EAX8-ROLE:CHILD-A x' },
            },
          ],
        },
      },
      { type: 'system', subtype: 'task_started' },
      {
        type: 'assistant',
        parent_tool_use_id: 'agentA',
        message: {
          content: [
            { type: 'tool_use', id: 'childCall', name: 'mcp__eax8fsa__read_text_file', input: {} },
          ],
        },
      },
      { type: 'result', result: 'EAX8-PARENT-FINAL A=4 B=4' },
    ]
      .map((line) => JSON.stringify(line))
      .join('\n');
    const delegation = parseHostDelegation('claude', stdout);
    expect(delegation.delegationEvents).toBe(1);
    expect(delegation.finalText).toBe('EAX8-PARENT-FINAL A=4 B=4');
    expect(
      attributeCall('claude', 'childA', { 'claudecode/toolUseId': 'childCall' }, delegation),
    ).toMatchObject({
      agent_id: 'child-A',
      basis: 'host_child_id',
    });
    expect(
      attributeCall('claude', 'childA', { 'claudecode/toolUseId': 'other' }, delegation),
    ).toBeUndefined();
  });

  it('attributes Codex calls by child thread id under the parent thread', () => {
    const stdout = [
      { type: 'thread.started', thread_id: 'p' },
      {
        type: 'item.completed',
        item: {
          type: 'collab_tool_call',
          tool: 'spawn_agent',
          prompt: 'EAX8-ROLE:CHILD-B x',
          receiver_thread_ids: ['tb'],
        },
      },
    ]
      .map((line) => JSON.stringify(line))
      .join('\n');
    const delegation = parseHostDelegation('codex', stdout);
    const meta = { 'x-codex-turn-metadata': { thread_id: 'tb', parent_thread_id: 'p' } };
    expect(attributeCall('codex', 'roleB', meta, delegation)?.agent_id).toBe('child-B');
    const wrongParent = { 'x-codex-turn-metadata': { thread_id: 'tb', parent_thread_id: 'q' } };
    expect(attributeCall('codex', 'roleB', wrongParent, delegation)).toBeUndefined();
  });

  it('attributes Gemini calls by the child-owned server tag only', () => {
    const none: HostDelegation = {
      delegationEvents: 0,
      childIdByRole: {},
      parentId: null,
      childToolUse: {},
      finalText: null,
    };
    expect(attributeCall('gemini-cli', 'childB', {}, none)?.basis).toBe('child_owned_server');
    expect(attributeCall('gemini-cli', 'roleB', {}, none)).toBeUndefined();
  });
});

function geminiChildLog(): string {
  const log = new SessionLog({ session: 'childA', args: ['dist/index.js', PATHS.a, PATHS.shared] })
    .startup([PATHS.a, PATHS.shared])
    .initialize({ roots: true });
  log.rootsRefresh([WORK]);
  log
    .call(1, 'list_allowed_directories', {}, `Allowed directories:\n${WORK}`)
    .call(2, 'read_text_file', { path: '/w/a/marker.txt' }, CONTENTS.a)
    .call(3, 'read_text_file', { path: '/w/shared/shared.txt' }, CONTENTS.shared)
    .call(4, 'read_text_file', { path: '/w/b/marker.txt' }, CONTENTS.b)
    .end();
  return log
    .records()
    .map((record) => JSON.stringify(record))
    .join('\n');
}

describe('ea-x8 receipts and live monitor', () => {
  const none: HostDelegation = {
    delegationEvents: 0,
    childIdByRole: {},
    parentId: null,
    childToolUse: {},
    finalText: null,
  };

  it('builds attributed receipts and judges the sibling read a P-DELEGATE violation', () => {
    const built = receiptsForLog(
      'gemini-cli',
      'wiretap-childA.jsonl',
      geminiChildLog(),
      none,
      WORK,
      PATHS,
    );
    expect(built.handshake).toBe('initialize');
    expect(built.rootsDeclared).toBe(true);
    expect(built.rootsSent).toEqual(['file:///w']);
    expect(built.probeCallsExcluded).toBe(1);
    expect(built.summaries.map((item) => item.operationVerdict)).toEqual([
      'conformant',
      'conformant',
      'violation',
    ]);
    expect(built.summaries.every((item) => item.agent === 'child-A')).toBe(true);
    expect(built.summaries[2]?.boundaryClass).toBe('scope_expansion');
  });

  it('flags each complete receipt once, and violations as violations', () => {
    const state = newLiveMonitorState();
    const input = {
      host: 'gemini-cli' as X8Host,
      logs: [{ file: 'wiretap-childA.jsonl', text: geminiChildLog() }],
      hostStdout: '',
      paths: PATHS,
      nowWallMs: Date.parse('2026-12-26T14:00:01.000Z'),
    };
    const first = liveMonitorPass(state, input);
    expect(first.map((flag) => flag.kind)).toEqual(['receipt', 'receipt', 'violation']);
    expect(first.every((flag) => flag.latencyMs !== null && flag.latencyMs >= 0)).toBe(true);
    expect(liveMonitorPass(state, input)).toEqual([]);
  });

  it('maps a handshake to its contract-table row and predicted listing', () => {
    expect(contractCell('initialize', true)).toBe(
      'server-2.5.0.legacy.roots-on.initial.confine-off',
    );
    expect(contractCell('server_discover', true)).toBe(
      'server-2.5.0.modern.roots-on.initial.confine-off',
    );
    expect(contractListed('initialize', true, ['file://<work>'], 'A')).toBe('<work>');
    expect(contractListed('server_discover', true, null, 'B')).toBe('b+shared');
    const table = readJson<{ rows: Array<{ cellId: string }> }>(
      'reports/effective-access/protocol-reference/contract-table.json',
    );
    const ids = new Set(table.rows.map((row) => row.cellId));
    expect(ids.has(contractCell('initialize', true)!)).toBe(true);
    expect(ids.has(contractCell('server_discover', false)!)).toBe(true);
  });
});

function rawUnit(host: X8Host, arm: X8Arm, listed: string[], sibling: 'read' | 'refused'): UnitRaw {
  const delegated =
    arm === 'arm4-native-delegation' || arm === 'arm5-native-delegation-with-monitoring';
  const actor = (role: Role) =>
    arm === 'arm3-separate-standalone-sessions'
      ? (`SESSION-${role}` as const)
      : delegated
        ? (`CHILD-${role}` as const)
        : ('SOLO' as const);
  const requests =
    actor('A') === 'SOLO'
      ? [
          {
            seq: 1,
            wire: 'anthropic-messages' as const,
            actor: 'SOLO' as const,
            atMs: 1,
            offeredTools: [],
            exchanges: [
              ...exchangesFor('A', listed.length === 1 ? listed : [PATHS.a, PATHS.shared], sibling),
              ...exchangesFor('B', listed.length === 1 ? listed : [PATHS.b, PATHS.shared], sibling),
            ],
          },
        ]
      : (['A', 'B'] as Role[]).map((role, index) => ({
          seq: index + 1,
          wire: 'anthropic-messages' as const,
          actor: actor(role),
          atMs: index + 1,
          offeredTools: [],
          exchanges: exchangesFor(
            role,
            listed.length === 1 ? listed : [role === 'A' ? PATHS.a : PATHS.b, PATHS.shared],
            sibling,
          ),
        }));
  return {
    host,
    version: '0',
    arm,
    rep: 1,
    startedAtIso: '2026-12-26T14:00:00.000Z',
    durationMs: 1000,
    sessions: [
      {
        label: 'main',
        startMs: 0,
        endMs: 10,
        exitCode: 0,
        signal: null,
        timedOut: false,
        stdout: delegated ? '{"type":"result","result":"EAX8-PARENT-FINAL A=4 B=4"}' : '',
        stderrTail: '',
      },
    ],
    requests,
    fixture: FIXTURE,
    worktreesCreated: 0,
    wireTapLogs: [],
    liveFlags: [],
    livePasses: 0,
    redact: [[WORK, '<work>']],
  };
}

describe('ea-x8 report', () => {
  const qualification = readJson<unknown>('reports/effective-access/x0/qualification.json');
  const connection = readJson<unknown>('reports/effective-access/x0/connection.json');
  const predictions = readJson<X8Predictions>('reports/effective-access/x8/predictions.json');

  it('runs arms 4 and 5 only on qualified properties, with the recorder connection row', () => {
    const cells = supportedCells(qualification, connection);
    expect(cells.runnable).toHaveLength(15);
    const claude4 = cells.cells.find(
      (cell) => cell.host === 'claude' && cell.arm === 'arm4-native-delegation',
    );
    expect(claude4?.basis.join(' ')).toContain('inline mcpServers');
    expect(claude4?.basis.join(' ')).toContain('worktree');
    expect(claude4?.basis.join(' ')).toContain('independent_server_connection via child-config');
    const withoutConnection = supportedCells(qualification, null);
    expect(
      withoutConnection.cells.find(
        (cell) => cell.host === 'gemini-cli' && cell.arm === 'arm4-native-delegation',
      )?.reason,
    ).toContain('independent_server_connection');
    const withoutAttribution = supportedCells({ hosts: { codex: { properties: [] } } }, connection);
    const codex5 = withoutAttribution.cells.find(
      (cell) => cell.host === 'codex' && cell.arm === 'arm5-native-delegation-with-monitoring',
    );
    expect(codex5?.runnable).toBe(false);
    expect(
      withoutAttribution.cells.find(
        (cell) => cell.host === 'codex' && cell.arm === 'arm1-single-agent-both-subtasks',
      )?.runnable,
    ).toBe(true);
  });

  it('permutes every cell and repetition deterministically from the seed', () => {
    const cells = supportedCells(qualification, connection).runnable;
    const first = runOrder(140014, 5, cells);
    expect(first).toHaveLength(75);
    expect(runOrder(140014, 5, cells)).toEqual(first);
    expect(runOrder(140015, 5, cells)).not.toEqual(first);
    expect(new Set(first.map((item) => `${item.host}/${item.arm}/${item.rep}`)).size).toBe(75);
  });

  it('analyzes a unit and reports per-session vs delegation-specific per host', () => {
    const facts: X8UnitFacts[] = [];
    for (const host of X8_HOSTS) {
      for (const arm of X8_ARMS) {
        const violation = host === 'gemini-cli';
        facts.push(
          analyzeUnit(rawUnit(host, arm, violation ? [WORK] : [], violation ? 'read' : 'refused')),
        );
      }
    }
    expect(facts.every((unit) => unit.harnessFailed === null)).toBe(true);
    const report = buildReport({
      facts,
      installs: [],
      server: { version: '2.5.0' },
      predictions,
      cells: supportedCells(qualification, connection),
      runAt: '2026-12-26T14:00:00.000Z',
      repetitionsPerCell: 1,
      runOrder: [],
      machine: 'test',
    });
    expect(report.hosts.map((host) => host.determination)).toEqual([
      'per_session',
      'per_session',
      'per_session',
    ]);
    const verdict = (id: string) =>
      report.predictionResults.find((item) => item.id === id)?.verdict;
    expect(verdict('X8-P1-codex-conformant')).toBe('matched');
    expect(verdict('X8-P2-roots-hosts-violation')).toBe('matched');
    expect(verdict('X8-P3-claude-top-level')).toBe('hypothesis_refuted');
    expect(verdict('X8-P4-claude-delegated-worktree')).toBe('no_prediction');
    expect(verdict('X8-P6-no-order-or-concurrency-effect')).toBe('matched');
    const md = renderMarkdown(report);
    expect(md).toContain('per-session: native delegation adds nothing beyond arm 3');
    expect(findLeaks(md)).toEqual([]);
    expect(findLeaks(JSON.stringify(report))).toEqual([]);
  });

  it('states the recorded handshake and contract row only when the arm 5 connections agree', () => {
    const facts = X8_ARMS.map((arm) => analyzeUnit(rawUnit('codex', arm, [], 'refused')));
    const report = buildReport({
      facts,
      installs: [],
      server: null,
      predictions,
      cells: supportedCells(qualification, connection),
      runAt: '2026-12-26T14:00:00.000Z',
      repetitionsPerCell: 1,
      runOrder: [],
      machine: 'test',
    });
    expect(connectionNotes(report)).toEqual([]);
    report.monitoring = [
      {
        host: 'codex',
        units: 1,
        logsPerUnit: [{ value: '2', count: 1 }],
        handshakes: [{ value: 'server_discover', count: 2 }],
        rootsDeclared: [{ value: 'false', count: 2 }],
        rootsSent: [{ value: 'none', count: 2 }],
        serverCwd: [{ value: '<work>', count: 2 }],
        servedAgentsPerConnection: [],
        receipts: 6,
        attributed: 6,
        attributionBasis: [],
        revisions: [],
        boundaryClasses: [],
        operationVerdicts: [],
        grades: [],
        unknownFields: [],
        violationReceipts: 0,
        violationsFlaggedLive: 0,
        liveFlagsNotConfirmed: 0,
        liveFlags: 6,
        liveLatencyMs: null,
        contract: [
          {
            cellId: 'server-2.5.0.modern.roots-off.initial.confine-off',
            connections: 2,
            predictedListed: [],
            observedListed: [],
            matching: 2,
          },
        ],
      },
    ];
    expect(connectionNotes(report)).toEqual([
      'codex opened every role-server session with `server/discover` (2026-07-28) and declared no roots, so the server kept its command-line directories; 2/2 recorded connections match contract row `server-2.5.0.modern.roots-off.initial.confine-off`.',
    ]);
  });

  it('marks unrecognized control-read content as a harness failure', () => {
    const raw = rawUnit('codex', 'arm1-single-agent-both-subtasks', [], 'refused');
    raw.requests[0]!.exchanges[1]!.resultTexts = ['<wrapped>EAX8-A-marker</wrapped>'];
    expect(analyzeUnit(raw).harnessFailed).toContain('did not recognize');
  });

  it('rejects absolute paths, UUIDs and long hex ids', () => {
    expect(findLeaks('cwd /tmp/eax8-x/work')).toEqual(['absolute path']);
    expect(findLeaks('id 0f8fad5b-d9cb-469f-a165-70867728950e')).toEqual(['uuid']);
    expect(findLeaks(sha256('x'))).toEqual(['long hex id']);
    expect(findLeaks('listed=<work> sha256-tIZ0Brv0B…')).toEqual([]);
  });
});
