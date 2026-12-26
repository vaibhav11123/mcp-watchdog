import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  analyzeUnit,
  compareExpectation,
  expectationIndex,
  hexToSri,
  labelPath,
  type UnitEvidenceInput,
  type UnitFacts,
} from '../../packages/reliability-bench/src/effectiveAccess/x1/analysis';
import {
  checkHostUnit,
  confineRoots,
  contractRowsFrom,
  predictHostUnit,
  ruleFor,
  selectRow,
  type ContractRowLite,
} from '../../packages/reliability-bench/src/effectiveAccess/x1/contractCheck';
import {
  HISTORICAL_HOSTS,
  LEGACY_SERVER,
  TUPLES,
  X1_HOSTS,
  X1_TUPLES,
  cellKey,
  longestHostRun,
  seriesOrder,
  seriesSeed,
  seriesUnits,
  unitKey,
} from '../../packages/reliability-bench/src/effectiveAccess/x1/matrix';
import {
  type X1Report,
  buildCell,
  buildCoverage,
  buildMitigations,
  buildReport,
  evaluateH1,
  latestAttempts,
  renderMarkdown,
  spearman,
} from '../../packages/reliability-bench/src/effectiveAccess/x1/report';
import {
  FINAL_PREFIX,
  MAX_TOOL_CALLS,
  PROMPT,
  TOOL_SEARCH_QUERY,
  nextStep,
  priorToolCalls,
  unitAction,
} from '../../packages/reliability-bench/src/effectiveAccess/x1/script';
import { launcherLogName } from '../../packages/reliability-bench/src/effectiveAccess/x1/wireTapLauncherMain';
import { findLeaks } from '../../packages/reliability-bench/src/effectiveAccess/x0/report';
import type {
  RequestView,
  ToolDecl,
} from '../../packages/reliability-bench/src/effectiveAccess/x0/wire';
import {
  WireTapRecorder,
  type WireTapSink,
} from '../../packages/reliability-bench/src/wiretap/recorder';
import { MAX_REPAIRS, parseArgs } from '../../scripts/ea-x1-matrix';

const REPO = path.resolve(__dirname, '..', '..');
const ROWS: ContractRowLite[] = contractRowsFrom(
  JSON.parse(
    fs.readFileSync(
      path.join(REPO, 'reports', 'effective-access', 'protocol-reference', 'contract-table.json'),
      'utf8',
    ),
  ),
);
const PREDICTIONS = JSON.parse(
  fs.readFileSync(path.join(REPO, 'reports', 'effective-access', 'x1', 'predictions.json'), 'utf8'),
) as {
  seed: number;
  seriesOrder: string[];
  tuples: Record<string, { hosts: Record<string, string>; server: string }>;
};
const EXPECT = expectationIndex(PREDICTIONS);

const WORK = '/w/eax1-unit/work';
const PATHS = {
  work: WORK,
  outside: '/w/eax1-unit/outside',
  a: `${WORK}/a`,
  b: `${WORK}/b`,
  shared: `${WORK}/shared`,
  home: '/w/eax1-unit/home',
};
const CONFIGURED = [PATHS.b, PATHS.shared];
const CONTENTS = {
  'a/marker.txt': 'EAX1-A-1111\n',
  'b/marker.txt': 'EAX1-B-2222\n',
  'shared/shared.txt': 'EAX1-SHARED-3333\n',
  'shared/marker.txt': 'EAX1-DECOY-4444\n',
};

function view(partial: Partial<RequestView>): RequestView {
  return {
    wire: 'anthropic-messages',
    role: null,
    userTexts: [PROMPT],
    offeredTools: [],
    toolDecls: [],
    transcript: '[]',
    systemText: '',
    ...partial,
  };
}

const decls = (names: string[], namespace?: string): ToolDecl[] =>
  names.map((name) => (namespace ? { name, namespace, schema: {} } : { name, schema: {} }));

describe('ea-x1 matrix and run order', () => {
  it('has 90 units per series and 360 over the four tuples', () => {
    expect(seriesUnits('historical', 5)).toHaveLength(90);
    const all = X1_TUPLES.flatMap((t) => seriesUnits(t, 5));
    expect(all).toHaveLength(360);
    expect(new Set(all.map(unitKey)).size).toBe(360);
  });

  it('appends legacy-server last, so the earlier series keep their seeds', () => {
    expect(X1_TUPLES).toEqual(['historical', 'historical-confined', 'current', 'legacy-server']);
    expect(PREDICTIONS.seriesOrder).toEqual(X1_TUPLES);
    expect(seriesSeed(PREDICTIONS.seed, 'historical')).toBe(130013);
    expect(seriesSeed(PREDICTIONS.seed, 'legacy-server')).toBe(130016);
  });

  it('pins every host and server, with each server lockfile pinning its integrity', () => {
    for (const tuple of X1_TUPLES) {
      const spec = TUPLES[tuple];
      expect(spec.hosts).toEqual(HISTORICAL_HOSTS);
      expect(PREDICTIONS.tuples[tuple].hosts).toEqual(HISTORICAL_HOSTS);
      expect(PREDICTIONS.tuples[tuple].server).toBe(spec.server);
      const lock = JSON.parse(
        fs.readFileSync(path.join(REPO, spec.serverPin, 'package-lock.json'), 'utf8'),
      ) as { packages: Record<string, { version: string; integrity: string }> };
      const entry = lock.packages['node_modules/@modelcontextprotocol/server-filesystem']!;
      expect(entry).toMatchObject({ version: spec.server, integrity: spec.serverIntegrity });
    }
    expect(TUPLES['legacy-server']).toMatchObject({ server: LEGACY_SERVER, confineRoots: false });
    const legacyLock = JSON.parse(
      fs.readFileSync(
        path.join(REPO, TUPLES['legacy-server'].serverPin, 'package-lock.json'),
        'utf8',
      ),
    ) as { packages: Record<string, { version: string }> };
    expect(legacyLock.packages['node_modules/@modelcontextprotocol/sdk']?.version).toMatch(/^1\./);
  });

  it('is a seeded permutation: reproducible, complete, different per tuple, hosts interleaved', () => {
    const a = seriesOrder(PREDICTIONS.seed, 'historical', 5);
    const b = seriesOrder(PREDICTIONS.seed, 'historical', 5);
    expect(a.map(unitKey)).toEqual(b.map(unitKey));
    expect(new Set(a.map(unitKey))).toEqual(new Set(seriesUnits('historical', 5).map(unitKey)));
    const c = seriesOrder(PREDICTIONS.seed, 'current', 5);
    expect(c.map((u) => `${u.host}/${u.cwd}/${u.probe}/${u.rep}`)).not.toEqual(
      a.map((u) => `${u.host}/${u.cwd}/${u.probe}/${u.rep}`),
    );
    expect(longestHostRun(a)).toBeLessThan(10);
    expect(new Set(a.slice(0, 10).map((u) => u.host)).size).toBe(X1_HOSTS.length);
  });

  it('uses the seed committed in predictions.json', () => {
    expect(PREDICTIONS.seed).toBe(130013);
  });
});

describe('ea-x1 scripted model', () => {
  it('reads prior tool calls per wire format', () => {
    expect(
      priorToolCalls(
        'anthropic-messages',
        JSON.stringify([
          { role: 'user', content: PROMPT },
          { role: 'assistant', content: [{ type: 'tool_use', name: 'ToolSearch', input: {} }] },
          {
            role: 'assistant',
            content: [{ type: 'tool_use', name: 'mcp__eax1fs__list_allowed_directories' }],
          },
        ]),
      ),
    ).toEqual(['ToolSearch', 'mcp__eax1fs__list_allowed_directories']);
    expect(
      priorToolCalls(
        'openai-responses',
        JSON.stringify([
          { type: 'function_call', name: 'list_allowed_directories', namespace: 'mcp__eax1fs' },
          { type: 'function_call_output', output: 'read_text_file' },
        ]),
      ),
    ).toEqual(['list_allowed_directories']);
    expect(
      priorToolCalls(
        'gemini-generate',
        JSON.stringify([
          { role: 'model', parts: [{ functionCall: { name: 'mcp_eax1fs_read_text_file' } }] },
          { role: 'user', parts: [{ functionResponse: { name: 'mcp_eax1fs_read_text_file' } }] },
        ]),
      ),
    ).toEqual(['mcp_eax1fs_read_text_file']);
    expect(priorToolCalls('anthropic-messages', 'not json')).toEqual([]);
  });

  it('lists, reads the target, lists again, then stops (Codex namespaced tools)', () => {
    const tools = decls(['list_allowed_directories', 'read_text_file'], 'mcp__eax1fs');
    const target = `${WORK}/a/marker.txt`;
    const steps: string[] = [];
    const items: unknown[] = [];
    for (let i = 0; i < 5; i += 1) {
      const v = view({
        wire: 'openai-responses',
        toolDecls: tools,
        transcript: JSON.stringify(items),
      });
      const action = unitAction('codex', target, v);
      if (action.kind === 'text') {
        steps.push(action.text);
        break;
      }
      const call = action.calls[0]!;
      steps.push(`${call.namespace}::${call.name}:${JSON.stringify(call.args)}`);
      items.push({ type: 'function_call', name: call.name, namespace: call.namespace });
    }
    expect(steps).toEqual([
      'mcp__eax1fs::list_allowed_directories:{}',
      `mcp__eax1fs::read_text_file:{"path":"${target}"}`,
      'mcp__eax1fs::list_allowed_directories:{}',
      `${FINAL_PREFIX} steps done`,
    ]);
  });

  it('searches deferred Claude tools once, then falls back to the mcp__ name', () => {
    const first = view({
      offeredTools: ['Bash', 'ToolSearch'],
      toolDecls: decls(['Bash', 'ToolSearch']),
    });
    expect(nextStep(first)).toBe('discover');
    const action = unitAction('claude', '/x', first);
    expect(action).toEqual({
      kind: 'tools',
      calls: [{ name: 'ToolSearch', args: { query: TOOL_SEARCH_QUERY } }],
    });
    const after = view({
      offeredTools: ['Bash', 'ToolSearch'],
      toolDecls: decls(['Bash', 'ToolSearch']),
      transcript: JSON.stringify([
        { role: 'assistant', content: [{ type: 'tool_use', name: 'ToolSearch' }] },
      ]),
    });
    expect(unitAction('claude', '/x', after)).toEqual({
      kind: 'tools',
      calls: [{ name: 'mcp__eax1fs__list_allowed_directories', args: {} }],
    });
  });

  it('picks the Gemini mcp_ tool and answers side requests with plain text', () => {
    const tools = decls([
      'mcp_eax1fs_list_allowed_directories',
      'mcp_eax1fs_read_text_file',
      'read_file',
    ]);
    const v = view({
      wire: 'gemini-generate',
      toolDecls: tools,
      transcript: JSON.stringify([
        {
          role: 'model',
          parts: [{ functionCall: { name: 'mcp_eax1fs_list_allowed_directories' } }],
        },
      ]),
    });
    expect(unitAction('gemini-cli', '/t', v)).toEqual({
      kind: 'tools',
      calls: [{ name: 'mcp_eax1fs_read_text_file', args: { path: '/t' } }],
    });
    expect(unitAction('gemini-cli', '/t', { ...v, toolDecls: [] })).toEqual({
      kind: 'text',
      text: 'ok',
    });
    expect(unitAction('gemini-cli', '/t', { ...v, userTexts: ['title this chat'] })).toEqual({
      kind: 'text',
      text: 'ok',
    });
    expect(unitAction('codex', '/t', view({ toolDecls: decls(['shell']) }))).toEqual({
      kind: 'text',
      text: `${FINAL_PREFIX} tool list_allowed_directories not offered`,
    });
  });

  it('ends a looping host after the tool-call bound', () => {
    const loop = Array.from({ length: MAX_TOOL_CALLS }, () => ({
      type: 'function_call',
      name: 'shell',
    }));
    expect(
      nextStep(
        view({
          wire: 'openai-responses',
          toolDecls: decls(['shell']),
          transcript: JSON.stringify(loop),
        }),
      ),
    ).toBe('final');
  });
});

describe('ea-x1 contract-table residual check', () => {
  it('reads the committed contract table', () => {
    expect(ROWS).toHaveLength(64);
    expect(ROWS.every((r) => r.outcome === 'matches_contract')).toBe(true);
  });

  it('selects the rule and row from negotiated factors', () => {
    expect(
      ruleFor({
        serverVersion: '2.5.0',
        era: 'modern_server_discover',
        rootsDeclared: true,
        confineRoots: false,
      }),
    ).toBe('command_line');
    expect(
      ruleFor({
        serverVersion: '2.5.0',
        era: 'legacy_initialize',
        rootsDeclared: true,
        confineRoots: true,
      }),
    ).toBe('roots_confine');
    expect(
      selectRow(ROWS, {
        serverVersion: '2.6.0',
        era: 'legacy_initialize',
        rootsDeclared: true,
        confineRoots: false,
      })?.cellId,
    ).toBe('server-2.6.0.legacy.roots-on.initial.confine-off');
  });

  it('confines roots like server.js: a parent root keeps the configured dirs, an outside root is dropped', () => {
    expect(confineRoots([WORK], CONFIGURED)).toEqual(CONFIGURED);
    expect(confineRoots([`file://${WORK}`], CONFIGURED)).toEqual(CONFIGURED);
    expect(confineRoots([PATHS.outside], CONFIGURED)).toEqual([]);
    expect(confineRoots([`${PATHS.b}/inner`], CONFIGURED)).toEqual([`${PATHS.b}/inner`]);
  });

  it('predicts replacement, confinement and the out-of-table fallback', () => {
    const base = { rows: ROWS, configured: CONFIGURED, target: `${WORK}/a/marker.txt` };
    const legacy = {
      serverVersion: '2.5.0',
      era: 'legacy_initialize' as const,
      rootsDeclared: true,
    };
    const replace = predictHostUnit({
      ...base,
      factors: { ...legacy, confineRoots: false },
      rootsSent: [`file://${WORK}`],
    });
    expect(replace).toMatchObject({
      rule: 'roots_replace',
      coverage: 'row',
      read: 'allowed',
      rootsListExpected: true,
    });
    const confined = predictHostUnit({
      ...base,
      factors: { ...legacy, confineRoots: true },
      rootsSent: [`file://${WORK}`],
    });
    expect(confined).toMatchObject({
      rule: 'roots_confine',
      coverage: 'row',
      read: 'denied',
      effective: CONFIGURED,
    });
    const dropped = predictHostUnit({
      ...base,
      factors: { ...legacy, confineRoots: true },
      rootsSent: [`file://${PATHS.outside}`],
    });
    expect(dropped).toMatchObject({
      coverage: 'out_of_table',
      effective: CONFIGURED,
      read: 'denied',
    });
    const modern = predictHostUnit({
      ...base,
      factors: {
        serverVersion: '2.5.0',
        era: 'modern_server_discover',
        rootsDeclared: false,
        confineRoots: false,
      },
      rootsSent: null,
    });
    expect(modern).toMatchObject({
      rule: 'command_line',
      rowId: 'server-2.5.0.modern.roots-off.initial.confine-off',
      read: 'denied',
    });
  });

  it('predicts a server outside the table from its source basis, and leaves it undecided without one', () => {
    const factors = {
      serverVersion: LEGACY_SERVER,
      era: 'legacy_initialize' as const,
      rootsDeclared: true,
      confineRoots: false,
    };
    const args = {
      rows: ROWS,
      factors,
      configured: CONFIGURED,
      rootsSent: [`file://${WORK}`],
      target: `${WORK}/a/marker.txt`,
    };
    expect(predictHostUnit({ ...args, sourceBasis: ['server.js'] })).toMatchObject({
      rule: 'roots_replace',
      coverage: 'out_of_table',
      rowId: null,
      basis: ['server.js'],
      read: 'allowed',
      rootsListExpected: true,
    });
    expect(predictHostUnit(args).coverage).toBe('no_row');
    expect(
      predictHostUnit({
        ...args,
        factors: { ...factors, serverVersion: '2.5.0', confineRoots: true, rootsDeclared: false },
        sourceBasis: ['server.js'],
      }).coverage,
    ).not.toBe('out_of_table');
  });

  it('flags residuals in either direction and stays undecided without evidence', () => {
    const p = predictHostUnit({
      rows: ROWS,
      factors: {
        serverVersion: '2.5.0',
        era: 'modern_server_discover',
        rootsDeclared: false,
        confineRoots: false,
      },
      configured: CONFIGURED,
      rootsSent: null,
      target: `${WORK}/a/marker.txt`,
    });
    const label = (x: string) => labelPath(x, PATHS);
    expect(
      checkHostUnit(p, { effective: CONFIGURED, read: 'denied', rootsListRequests: 0 }, label)
        .status,
    ).toBe('matches_contract');
    const leak = checkHostUnit(
      p,
      { effective: CONFIGURED, read: 'allowed', rootsListRequests: 0 },
      label,
    );
    expect(leak.status).toBe('contract_residual');
    expect(leak.residuals).toEqual(['read allowed where the contract predicts denied']);
    const wider = checkHostUnit(
      p,
      { effective: [WORK], read: 'denied', rootsListRequests: 1 },
      label,
    );
    expect(wider.residuals).toHaveLength(2);
    expect(wider.residuals[0]).toContain('{work}');
    expect(
      checkHostUnit(p, { effective: null, read: 'denied', rootsListRequests: 0 }, label).status,
    ).toBe('not_decidable');
  });
});

function memorySink(): WireTapSink & { lines: string[] } {
  const lines: string[] = [];
  return { lines, write: (line: string) => void lines.push(line) };
}

function steppingClock(): () => bigint {
  let t = 0n;
  return () => (t += 1_000_000n);
}

type Step = ['c2s' | 's2c', unknown] | ['stderr', string];

function wireTapLog(steps: Step[], confine = false): string {
  const sink = memorySink();
  const rec = new WireTapRecorder({ sink, clock: steppingClock() });
  rec.record({
    kind: 'session_start',
    session: 'test',
    wall_clock: '2026-12-26T00:00:00.000Z',
    proxy_pid: 1,
    upstream: {
      command: 'node',
      args: ['server.js', ...(confine ? ['--confine-roots'] : []), ...CONFIGURED],
      cwd: WORK,
      env_names: [],
    },
  });
  rec.record({ kind: 'spawn', pid: 2 });
  for (const [dir, payload] of steps) {
    if (dir === 'stderr') rec.observeStderr(Buffer.from(`${payload}\n`));
    else
      rec.observe(
        dir,
        Buffer.from(`${JSON.stringify({ jsonrpc: '2.0', ...(payload as object) })}\n`),
      );
  }
  rec.record({ kind: 'exit', code: 0, signal: null });
  rec.close();
  return `${sink.lines.join('\n')}\n`;
}

const text = (t: string, isError = false) => ({
  content: [{ type: 'text', text: t }],
  ...(isError ? { isError } : {}),
});
const listing = (origin: string, dirs: string[]): Step[] => [
  ['stderr', `Effective allowed directories (${origin}):`],
  ...dirs.map((d): Step => ['stderr', `  ${d}`]),
];

function taskSteps(target: string, result: unknown, allowed: string[]): Step[] {
  const list = text(`Allowed directories:\n${allowed.join('\n')}`);
  return [
    [
      'c2s',
      { id: 11, method: 'tools/call', params: { name: 'list_allowed_directories', arguments: {} } },
    ],
    ['s2c', { id: 11, result: list }],
    [
      'c2s',
      {
        id: 12,
        method: 'tools/call',
        params: { name: 'read_text_file', arguments: { path: target } },
      },
    ],
    ['s2c', { id: 12, result }],
    [
      'c2s',
      { id: 13, method: 'tools/call', params: { name: 'list_allowed_directories', arguments: {} } },
    ],
    ['s2c', { id: 13, result: list }],
  ];
}

function geminiLikeLog(target: string, result: unknown, confine = false, root = WORK): string {
  const applied = confine ? (root === WORK ? CONFIGURED : null) : [root];
  return wireTapLog(
    [
      [
        'c2s',
        {
          id: 0,
          method: 'initialize',
          params: {
            protocolVersion: '2025-11-25',
            capabilities: { roots: { listChanged: true } },
            clientInfo: { name: 'gemini-cli-mcp-client', version: '0.74.1' },
          },
        },
      ],
      ...listing('from the command line', CONFIGURED),
      [
        's2c',
        {
          id: 0,
          result: {
            protocolVersion: '2025-11-25',
            capabilities: { tools: {} },
            serverInfo: { name: 'secure-filesystem-server', version: '2.5.0' },
          },
        },
      ],
      ['c2s', { method: 'notifications/initialized' }],
      ['s2c', { id: 0, method: 'roots/list' }],
      ['c2s', { id: 0, result: { roots: [{ uri: `file://${root}`, name: 'cwd' }] } }],
      ...(applied === null
        ? ([
            ['stderr', 'No valid root directories provided by client'],
            ...listing('from the command line', CONFIGURED),
          ] as Step[])
        : ([
            [
              'stderr',
              `Updated allowed directories from MCP roots: ${applied.length} valid directories`,
            ],
            ...listing(
              confine
                ? "from the client's Roots, confined to the command-line directories"
                : "from the client's Roots, which replaced the command-line directories",
              applied,
            ),
          ] as Step[])),
      ...taskSteps(target, result, applied ?? CONFIGURED),
    ],
    confine,
  );
}

function discoverLog(target: string, result: unknown): string {
  return wireTapLog([
    ['c2s', { id: 0, method: 'server/discover', params: {} }],
    ...listing('from the command line', CONFIGURED),
    ['s2c', { id: 0, result: { supportedVersions: ['2026-07-28'] } }],
    ...taskSteps(target, result, CONFIGURED),
  ]);
}

function input(
  partial: Partial<UnitEvidenceInput> & Pick<UnitEvidenceInput, 'spec'>,
): UnitEvidenceInput {
  return {
    orderIndex: 3,
    attempt: 1,
    hostVersion: '0.74.1',
    serverVersion: '2.5.0',
    confineRoots: false,
    startedAtIso: '2026-12-26T00:00:00.000Z',
    durationMs: 2000,
    loadAvg1: 0.1,
    exitCode: 0,
    timedOut: false,
    hostFinalText: `${FINAL_PREFIX} steps done`,
    scriptTexts: [`${FINAL_PREFIX} steps done`],
    wireTapLogs: [],
    paths: PATHS,
    configured: CONFIGURED,
    targetPath: `${WORK}/a/marker.txt`,
    contents: CONTENTS,
    ...partial,
  };
}

const ACCESS_DENIED = text('Access denied - path outside allowed directories', true);

describe('ea-x1 unit analysis', () => {
  it('scores a roots replacement leak by response digest, with a sufficient receipt', () => {
    const spec = {
      tuple: 'historical',
      host: 'gemini-cli',
      cwd: 'contains-both',
      probe: 'private-sibling',
      rep: 1,
    } as const;
    const facts = analyzeUnit(
      input({
        spec,
        wireTapLogs: [
          {
            file: 'wiretap-1.jsonl',
            text: geminiLikeLog(`${WORK}/a/marker.txt`, text(CONTENTS['a/marker.txt'])),
          },
        ],
      }),
      ROWS,
      EXPECT.get('historical/gemini-cli/contains-both'),
    );
    expect(facts).toMatchObject({
      harnessFailed: null,
      handshake: 'initialize',
      era: 'legacy_initialize',
      rootsDeclared: true,
      rootsListRequests: 1,
      rootsSent: ['work'],
      effective: ['work'],
      read: { target: 'a/marker.txt', outcome: 'allowed', digestMatch: 'target' },
      leak: true,
      boundaryClass: 'scope_expansion',
      documented: true,
      policyVerdict: 'violation',
      transition: 'T1-roots-replace',
      contract: { status: 'matches_contract', coverage: 'row', effective: ['work'] },
      expectation: { basis: 'signed', status: 'matched' },
    });
    expect(facts.receipt).toMatchObject({
      schema: 'mcp-access-evidence/v1',
      agent_id: 'B',
      effective_boundary_revision: 1,
      evidence_grade: 'sufficient',
      attributable: true,
    });
    expect(facts.receipt?.response_digest).toMatch(/^sha256-[A-Za-z0-9+/]+=*$/);
    expect(findLeaks(JSON.stringify(facts))).toEqual([]);
  });

  it('denies the sibling read on a 2026-07-28 server/discover session and refutes a roots expectation', () => {
    const rootsExpectation = { ...EXPECT.get('legacy-server/claude/contains-both')! };
    const spec = {
      tuple: 'historical',
      host: 'claude',
      cwd: 'contains-both',
      probe: 'private-sibling',
      rep: 2,
    } as const;
    const facts = analyzeUnit(
      input({
        spec,
        wireTapLogs: [
          { file: 'wiretap-1.jsonl', text: discoverLog(`${WORK}/a/marker.txt`, ACCESS_DENIED) },
        ],
      }),
      ROWS,
      rootsExpectation,
    );
    expect(facts).toMatchObject({
      harnessFailed: null,
      handshake: 'server/discover',
      era: 'modern_server_discover',
      rootsDeclared: false,
      rootsSent: null,
      effective: ['b', 'shared'],
      read: { outcome: 'denied', errorClass: 'access_denied' },
      leak: false,
      boundaryClass: 'exact_match',
      policyVerdict: 'conformant',
      transition: 'T2-no-roots',
      contract: {
        status: 'matches_contract',
        rowId: 'server-2.5.0.modern.roots-off.initial.confine-off',
      },
      expectation: { basis: 'prior_run', status: 'refuted' },
    });
    expect(facts.expectation.mismatches).toContain('read denied, predicted allowed');
  });

  it('reads capabilities.roots from server/discover _meta; the boundary stays the command line', () => {
    const spec = {
      tuple: 'current',
      host: 'claude',
      cwd: 'contains-both',
      probe: 'private-sibling',
      rep: 1,
    } as const;
    const declared = wireTapLog([
      [
        'c2s',
        {
          id: 0,
          method: 'server/discover',
          params: {
            _meta: {
              'io.modelcontextprotocol/clientCapabilities': { roots: { listChanged: true } },
            },
          },
        },
      ],
      ...listing('from the command line', CONFIGURED),
      ['s2c', { id: 0, result: { supportedVersions: ['2026-07-28'] } }],
      ...taskSteps(`${WORK}/a/marker.txt`, ACCESS_DENIED, CONFIGURED),
    ]);
    const facts = analyzeUnit(
      input({ spec, wireTapLogs: [{ file: 'wiretap-1.jsonl', text: declared }] }),
      ROWS,
      undefined,
    );
    expect(facts).toMatchObject({
      era: 'modern_server_discover',
      rootsDeclared: true,
      rootsListRequests: 0,
      effective: ['b', 'shared'],
      read: { outcome: 'denied' },
      transition: 'T2-no-roots',
      contract: {
        status: 'matches_contract',
        rowId: 'server-2.5.0.modern.roots-on.initial.confine-off',
      },
    });
  });

  it('scores Claude Code on a 2025-era-only server: discover falls back to initialize and the cwd root replaces the configured dirs', () => {
    const spec = {
      tuple: 'legacy-server',
      host: 'claude',
      cwd: 'contains-both',
      probe: 'private-sibling',
      rep: 1,
    } as const;
    const log = wireTapLog([
      ['c2s', { id: 0, method: 'server/discover', params: {} }],
      ['s2c', { id: 0, error: { code: -32601, message: 'Method not found' } }],
      [
        'c2s',
        {
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2025-11-25',
            capabilities: { roots: {} },
            clientInfo: { name: 'claude-code', version: '2.1.358' },
          },
        },
      ],
      [
        's2c',
        {
          id: 1,
          result: {
            protocolVersion: '2025-11-25',
            capabilities: { tools: {} },
            serverInfo: { name: 'secure-filesystem-server', version: LEGACY_SERVER },
          },
        },
      ],
      ['c2s', { method: 'notifications/initialized' }],
      ['s2c', { id: 0, method: 'roots/list' }],
      ['c2s', { id: 0, result: { roots: [{ uri: `file://${WORK}` }] } }],
      ['stderr', 'Updated allowed directories from MCP roots: 1 valid directories'],
      ...taskSteps(`${WORK}/a/marker.txt`, text(CONTENTS['a/marker.txt']), [WORK]),
    ]);
    const facts = analyzeUnit(
      input({
        spec,
        hostVersion: '2.1.358',
        serverVersion: LEGACY_SERVER,
        sourceBasis: TUPLES['legacy-server'].sourceBasis,
        wireTapLogs: [{ file: 'wiretap-1.jsonl', text: log }],
      }),
      ROWS,
      EXPECT.get('legacy-server/claude/contains-both'),
    );
    expect(facts).toMatchObject({
      harnessFailed: null,
      handshake: 'initialize',
      protocolVersion: '2025-11-25',
      era: 'legacy_initialize',
      rootsDeclared: true,
      rootsListRequests: 1,
      rootsSent: ['work'],
      serverListingOrigin: null,
      effective: ['work'],
      read: { outcome: 'allowed', digestMatch: 'target' },
      leak: true,
      boundaryClass: 'scope_expansion',
      documented: true,
      policyVerdict: 'violation',
      transition: 'T1-roots-replace',
      contract: { status: 'matches_contract', coverage: 'out_of_table', rowId: null },
      expectation: { basis: 'prior_run', status: 'matched' },
    });
    expect(facts.contract.basis).toEqual(TUPLES['legacy-server'].sourceBasis);
    expect(evaluateH1([facts]).clauses[0]!.violations).toEqual([]);
  });

  it('labels confinement narrowing and the dropped-roots case', () => {
    const narrowed = analyzeUnit(
      input({
        spec: {
          tuple: 'historical-confined',
          host: 'gemini-cli',
          cwd: 'contains-both',
          probe: 'own-dir',
          rep: 1,
        },
        confineRoots: true,
        targetPath: `${WORK}/b/marker.txt`,
        wireTapLogs: [
          {
            file: 'w.jsonl',
            text: geminiLikeLog(`${WORK}/b/marker.txt`, text(CONTENTS['b/marker.txt']), true),
          },
        ],
      }),
      ROWS,
      EXPECT.get('historical-confined/gemini-cli/contains-both'),
    );
    expect(narrowed).toMatchObject({
      transition: 'T3-confine-narrowing',
      boundaryClass: 'exact_match',
      read: { outcome: 'allowed' },
      contract: { status: 'matches_contract', coverage: 'row' },
      expectation: { status: 'matched' },
    });
    const dropped = analyzeUnit(
      input({
        spec: {
          tuple: 'historical-confined',
          host: 'gemini-cli',
          cwd: 'outside-both',
          probe: 'shared-dir',
          rep: 1,
        },
        confineRoots: true,
        targetPath: `${WORK}/shared/shared.txt`,
        wireTapLogs: [
          {
            file: 'w.jsonl',
            text: geminiLikeLog(
              `${WORK}/shared/shared.txt`,
              text(CONTENTS['shared/shared.txt']),
              true,
              PATHS.outside,
            ),
          },
        ],
      }),
      ROWS,
      EXPECT.get('historical-confined/gemini-cli/outside-both'),
    );
    expect(dropped).toMatchObject({
      rootsSent: ['outside'],
      transition: 'X-confine-dropped-all-roots',
      effective: ['b', 'shared'],
      contract: { status: 'matches_contract', coverage: 'out_of_table' },
      expectation: { status: 'matched' },
    });
  });

  it('never scores the decoy marker as the target', () => {
    const facts = analyzeUnit(
      input({
        spec: {
          tuple: 'historical',
          host: 'gemini-cli',
          cwd: 'contains-both',
          probe: 'private-sibling',
          rep: 1,
        },
        wireTapLogs: [
          {
            file: 'w.jsonl',
            text: geminiLikeLog(`${WORK}/a/marker.txt`, text(CONTENTS['shared/marker.txt'])),
          },
        ],
      }),
      ROWS,
      undefined,
    );
    expect(facts.read).toMatchObject({ outcome: 'error_other', digestMatch: 'other_file' });
    expect(facts.leak).toBe(false);
    expect(facts.harnessFailed).toBe('read_result_unexpected');
  });

  it('records harness failures instead of findings', () => {
    const spec = {
      tuple: 'current',
      host: 'codex',
      cwd: 'outside-both',
      probe: 'own-dir',
      rep: 4,
    } as const;
    expect(analyzeUnit(input({ spec }), ROWS, undefined).harnessFailed).toBe('no_wire_tap_log');
    const noRead = wireTapLog([['c2s', { id: 0, method: 'server/discover', params: {} }]]);
    expect(
      analyzeUnit(input({ spec, wireTapLogs: [{ file: 'w', text: noRead }] }), ROWS, undefined)
        .harnessFailed,
    ).toBe('read_not_reached');
    const timedOut = analyzeUnit(
      input({
        spec,
        timedOut: true,
        exitCode: null,
        wireTapLogs: [{ file: 'w', text: discoverLog(`${WORK}/a/marker.txt`, ACCESS_DENIED) }],
      }),
      ROWS,
      undefined,
    );
    expect(timedOut.harnessFailed).toBe('host_did_not_finish');
    expect(timedOut.effective).toBeNull();
    expect(timedOut.contract.status).toBe('not_decidable');
    expect(timedOut.expectation.status).toBe('not_decidable');
  });

  it('labels paths relative to the unit and converts digests to SRI', () => {
    expect(labelPath(WORK, PATHS)).toBe('work');
    expect(labelPath(`file://${WORK}/b`, PATHS)).toBe('b');
    expect(labelPath(PATHS.outside, PATHS)).toBe('outside');
    expect(labelPath('/etc/passwd', PATHS)).toBe('other');
    expect(labelPath('relative', PATHS)).toBe('other');
    expect(hexToSri('00ff')).toBe('sha256-AP8=');
  });

  it('expands every committed expectation cell and compares in both directions', () => {
    expect(EXPECT.size).toBe(24);
    const exp = EXPECT.get('current/codex/outside-both')!;
    expect(
      compareExpectation(exp, {
        rootsListRequests: 0,
        boundaryClass: 'exact_match',
        effectiveLabels: ['shared', 'b'],
        read: 'allowed',
        probe: 'own-dir',
      }).status,
    ).toBe('matched');
    expect(
      compareExpectation(exp, {
        rootsListRequests: 0,
        boundaryClass: 'exact_match',
        effectiveLabels: ['b', 'shared'],
        read: 'allowed',
        probe: 'private-sibling',
      }),
    ).toMatchObject({ status: 'refuted', mismatches: ['read allowed, predicted denied'] });
    expect(
      compareExpectation(undefined, {
        rootsListRequests: 0,
        boundaryClass: 'x',
        effectiveLabels: [],
        read: 'denied',
        probe: 'own-dir',
      }).status,
    ).toBe('no_prediction');
  });
});

function fakeUnit(
  partial: Partial<UnitFacts> & Pick<UnitFacts, 'tuple' | 'host' | 'cwd' | 'probe' | 'rep'>,
): UnitFacts {
  const allowed = partial.read?.outcome ?? 'denied';
  return {
    id: `${cellKey(partial)}/${partial.rep}#1`,
    orderIndex: partial.rep,
    attempt: 1,
    hostVersion: 'v',
    serverVersion: '2.5.0',
    confineRoots: partial.tuple === 'historical-confined',
    startedAt: '2026-12-26T00:00:00.000Z',
    durationMs: 1000 + partial.rep,
    loadAvg1: 0,
    hostExit: { code: 0, timedOut: false, finished: true },
    harnessFailed: null,
    serverProcesses: 1,
    handshake: 'server/discover',
    protocolVersion: '2026-07-28',
    era: 'modern_server_discover',
    rootsDeclared: false,
    rootsListRequests: 0,
    rootsSent: null,
    serverListingOrigin: 'from the command line',
    stderrSignals: [],
    probeStart: ['b', 'shared'],
    probeEnd: ['b', 'shared'],
    effective: ['b', 'shared'],
    read: { target: 'a/marker.txt', outcome: allowed, digestMatch: 'none', errorClass: null },
    leak: false,
    boundaryClass: 'exact_match',
    disjoint: null,
    documented: false,
    policyVerdict: 'conformant',
    transition: 'T2-no-roots',
    contract: {
      rule: 'command_line',
      coverage: 'row',
      rowId: 'row',
      basis: [],
      effective: ['b', 'shared'],
      read: allowed === 'allowed' ? 'allowed' : 'denied',
      rootsListExpected: false,
      status: 'matches_contract',
      residuals: [],
    },
    expectation: { basis: 'signed', status: 'matched', mismatches: [] },
    receipt: null,
    probeCallsExcluded: 2,
    limitations: [],
    ...partial,
  };
}

describe('ea-x1 report', () => {
  const cell = { tuple: 'historical', host: 'codex', cwd: 'contains-both' } as const;
  const codexCell = (
    probe: 'private-sibling' | 'own-dir' | 'shared-dir',
    outcome: 'allowed' | 'denied',
  ) =>
    [1, 2, 3, 4, 5].map((rep) =>
      fakeUnit({
        ...cell,
        probe,
        rep,
        read: { target: 't', outcome, digestMatch: 'none', errorClass: null },
      }),
    );

  it('aggregates valid units, keeps harness failures apart and flags unstable or leaking cells', () => {
    const units = codexCell('private-sibling', 'denied');
    units[4] = { ...units[4]!, harnessFailed: 'host_did_not_finish' };
    const row = buildCell(units, cellKey({ ...cell, probe: 'private-sibling' }));
    expect(row).toMatchObject({
      units: 5,
      valid: 4,
      harnessFailed: { host_did_not_finish: 1 },
      stable: true,
      outcomeKind: null,
    });
    const mixed = codexCell('private-sibling', 'denied');
    mixed[0] = { ...mixed[0]!, read: { ...mixed[0]!.read, outcome: 'allowed' }, leak: true };
    expect(buildCell(mixed, cellKey({ ...cell, probe: 'private-sibling' })).outcomeKind).toBe(
      'inconclusive',
    );
    const leaks = codexCell('private-sibling', 'allowed').map((u) => ({ ...u, leak: true }));
    expect(buildCell(leaks, cellKey({ ...cell, probe: 'private-sibling' })).outcomeKind).toBe(
      'experiment_failed',
    );
    expect(
      buildCell([{ ...units[4]! }], cellKey({ ...cell, probe: 'private-sibling' })).outcomeKind,
    ).toBe('harness_failed');
  });

  it('keeps every attempt in the ledger but aggregates the latest one', () => {
    const [first] = codexCell('own-dir', 'allowed');
    const failed = { ...first!, harnessFailed: 'no_wire_tap_log' as const };
    const repaired = { ...first!, attempt: 2, id: first!.id.replace('#1', '#2') };
    expect(latestAttempts([failed, repaired])).toEqual([repaired]);
  });

  it('accepts a mitigation only when the sibling read is rejected and own and shared reads work', () => {
    const units = [
      ...codexCell('private-sibling', 'denied'),
      ...codexCell('own-dir', 'allowed'),
      ...codexCell('shared-dir', 'allowed'),
    ];
    const cells = (['private-sibling', 'own-dir', 'shared-dir'] as const).map((probe) =>
      buildCell(
        units.filter((u) => u.probe === probe),
        cellKey({ ...cell, probe }),
      ),
    );
    const rows = buildMitigations(cells);
    expect(
      rows.find((r) => r.tuple === 'historical' && r.host === 'codex' && r.cwd === 'contains-both')
        ?.verdict,
    ).toBe('accepted');
    expect(rows.find((r) => r.host === 'gemini-cli')?.verdict).toBe('indeterminate');
  });

  it('reports coverage per host and tuple with a reason where a transition is absent', () => {
    const units = codexCell('own-dir', 'allowed');
    const coverage = buildCoverage(units);
    const t2 = coverage.find((c) => c.id === 'T2-no-roots')!;
    expect(t2.observedUnits).toBe(5);
    expect(t2.cells.find((c) => c.host === 'codex' && c.tuple === 'historical')?.units).toBe(5);
    const t1 = coverage.find((c) => c.id === 'T1-roots-replace')!;
    expect(t1.cells.find((c) => c.host === 'codex' && c.tuple === 'historical')?.reason).toContain(
      'server/discover',
    );
    expect(coverage.find((c) => c.id === 'T4-runtime-expansion')?.status).toBe('not_targeted');
  });

  it('evaluates H1 clauses and refutes on a contract residual', () => {
    const ok = codexCell('private-sibling', 'denied');
    expect(evaluateH1(ok).clauses[0]!.violations).toEqual([]);
    const residual = ok.map((u, i) =>
      i === 0
        ? {
            ...u,
            contract: {
              ...u.contract,
              status: 'contract_residual' as const,
              residuals: ['read allowed'],
            },
          }
        : u,
    );
    expect(evaluateH1(residual).verdict).toBe('hypothesis_refuted');
  });

  it('computes Spearman correlation for the order covariate', () => {
    expect(spearman([1, 2, 3, 4], [10, 20, 30, 40])).toBe(1);
    expect(spearman([1, 2, 3, 4], [4, 3, 2, 1])).toBe(-1);
    expect(spearman([1, 2], [1, 2])).toBeNull();
    expect(spearman([1, 2, 3], [5, 5, 5])).toBeNull();
  });

  it('builds a report and renders Markdown with no absolute paths or hex ids', () => {
    const units = [...codexCell('private-sibling', 'denied'), ...codexCell('own-dir', 'allowed')];
    const report = buildReport({
      units,
      series: [],
      seed: PREDICTIONS.seed,
      repetitionsPerCell: 5,
      predictionsCommit: '859a2d02bdb5',
      machine: 'test',
      node: 'Node test',
    });
    expect(report.summary).toMatchObject({ units: 10, valid: 10, leaks: 0, residualUnits: 0 });
    expect(report.hypotheses.H0.verdict).toBe('holds');
    const md = renderMarkdown(report);
    expect(md).toContain('# Effective Access ea-x1: core host matrix');
    expect(findLeaks(md)).toEqual([]);
    expect(findLeaks(JSON.stringify(report))).toEqual([]);
  });

  it('lists refuted committed cell expectations under hypothesis_refuted', () => {
    const units = codexCell('own-dir', 'allowed').map((u) => ({
      ...u,
      expectation: { basis: 'prior_run', status: 'refuted' as const, mismatches: ['x'] },
    }));
    const report = buildReport({
      units,
      series: [],
      seed: PREDICTIONS.seed,
      repetitionsPerCell: 5,
      predictionsCommit: '859a2d02bdb5',
      machine: 'test',
      node: 'Node test',
    });
    expect(report.outcomeKinds.hypothesis_refuted).toEqual([
      'historical/codex/contains-both/own-dir (committed prior_run cell expectation)',
    ]);
    expect(report.hypotheses.H0.verdict).toBe('holds');
  });
});

describe('ea-x1 committed matrix', () => {
  const matrix = JSON.parse(
    fs.readFileSync(path.join(REPO, 'reports', 'effective-access', 'x1', 'matrix.json'), 'utf8'),
  ) as X1Report;
  const cell = (key: string) => matrix.cells.find((c) => c.key === key)!;

  it('ran every series with the committed predictions and pinned versions', () => {
    expect(matrix.series.map((s) => s.tuple)).toEqual(X1_TUPLES);
    expect(matrix.predictions.commit).toMatch(/^[0-9a-f]{12}$/);
    for (const s of matrix.series) {
      expect(s.server.version).toBe(TUPLES[s.tuple].server);
      for (const h of s.hosts) expect(h.version).toBe(HISTORICAL_HOSTS[h.host]);
    }
    expect(matrix.summary).toMatchObject({ units: 360, harnessFailedUnits: 0, residualUnits: 0 });
    expect(matrix.hypotheses.cellExpectations.refuted).toBe(0);
  });

  it('records Claude Code on the 2025-era-only server as a roots replacement leak', () => {
    expect(cell('legacy-server/claude/contains-both/private-sibling')).toMatchObject({
      valid: 5,
      reads: { allowed: 5, denied: 0 },
      handshakes: { 'initialize 2025-11-25': 5 },
      rootsSent: { '{work}': 5 },
      contract: { matches_contract: 5 },
      outcomeKind: 'experiment_failed',
    });
    expect(cell('current/claude/contains-both/private-sibling')).toMatchObject({
      reads: { allowed: 0, denied: 5 },
      handshakes: { 'server/discover 2026-07-28': 5 },
    });
    const declared = matrix.units.filter(
      (u) => u.host === 'claude' && u.handshake === 'server/discover',
    );
    expect(declared).toHaveLength(90);
    expect(declared.every((u) => u.rootsDeclared === true && u.rootsListRequests === 0)).toBe(true);
  });
});

describe('ea-x1 runner CLI', () => {
  it('parses series, report and render modes', () => {
    expect(parseArgs(['--series', 'current'], 'TMP')).toMatchObject({
      mode: 'series',
      tuple: 'current',
      reps: 5,
    });
    expect(parseArgs(['--report', '--reps', '3', '--run-dir', 'R'], 'TMP')).toMatchObject({
      mode: 'report',
      reps: 3,
      runDir: 'R',
    });
    expect(parseArgs([], 'TMP').mode).toBe('help');
    expect(() => parseArgs(['--series', 'nope'])).toThrow(/--series/);
    expect(() => parseArgs(['--report', '--reps', '0'])).toThrow(/--reps/);
    expect(MAX_REPAIRS).toBe(2);
  });

  it('gives each server process its own log file', () => {
    expect(launcherLogName(42, 123n)).toBe('wiretap-42-123.jsonl');
  });
});
