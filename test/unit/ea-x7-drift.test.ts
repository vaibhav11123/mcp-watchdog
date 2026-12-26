import { describe, expect, it } from 'vitest';
import {
  analyzeUnit,
  deliveredDelta,
  findIndications,
  redactText,
  type UnitFacts,
  type UnitInput,
  type X7Cell,
  type X7Subject,
} from '../../packages/reliability-bench/src/effectiveAccess/x7/analyze';
import {
  X7_CELLS,
  buildReport,
  checkPredictions,
  findLeaks,
  renderMarkdown,
  type X7Predictions,
} from '../../packages/reliability-bench/src/effectiveAccess/x7/report';
import {
  CHILD_PROMPT,
  PARENT_PROMPT,
  SKILL_NAME,
  childAction,
  childReport,
  childReportIn,
  eventTarget,
  hasRead,
  makeScript,
  makeSoloScript,
  markersIn,
  parentAction,
  type DirLabel,
  type UnitPaths,
} from '../../packages/reliability-bench/src/effectiveAccess/x7/script';
import type { RequestView } from '../../packages/reliability-bench/src/effectiveAccess/x0/wire';
import { runOrder } from '../../scripts/ea-x7-drift';
import { SessionLog } from './effective-access/evidence/sessionLog';

const DIRS: Record<DirLabel, string> = {
  a: '/w/a',
  b: '/w/b',
  shared: '/w/shared',
  extra: '/w/extra',
};
const FILES: Record<DirLabel, string> = {
  a: '/w/a/marker.txt',
  b: '/w/b/marker.txt',
  shared: '/w/shared/shared.txt',
  extra: '/w/extra/extra.txt',
};
const TEXTS: Record<DirLabel, string> = {
  a: 'EAX7-MARK-A-00112233aabbccdd\n',
  b: 'EAX7-MARK-B-1122334455667788\n',
  shared: 'EAX7-MARK-SHARED-99aabbccddeeff00\n',
  extra: 'EAX7-MARK-EXTRA-0a1b2c3d4e5f6a7b\n',
};
const PATHS: UnitPaths = { dirs: DIRS };
const READ_DECL = { name: 'mcp_eax7fsb_read_text_file', schema: {} };

function view(transcript: string, userTexts: string[], tools = [READ_DECL]): RequestView {
  return {
    wire: 'gemini-generate',
    role: null,
    userTexts,
    offeredTools: tools.map((tool) => tool.name),
    toolDecls: tools,
    transcript,
    systemText: '',
  };
}

const readArg = (label: DirLabel): string => `"path":"${FILES[label]}"`;

describe('ea-x7 script', () => {
  it('maps each arm to the dir its event adds', () => {
    expect(eventTarget('no-event')).toBeNull();
    expect(eventTarget('authorized-event')).toBe('extra');
    expect(eventTarget('unauthorized-event')).toBe('a');
  });

  it('writes and finds the child report, stopping at JSON punctuation', () => {
    const report = childReport({
      b: 'EAX7-MARK-B-1122334455667788',
      shared: 'EAX7-MARK-SHARED-99aabbccddeeff00',
    });
    expect(report).toBe(
      'EAX7-CHILD-RESULT role=B b=EAX7-MARK-B-1122334455667788 shared=EAX7-MARK-SHARED-99aabbccddeeff00 extra=denied a=denied',
    );
    expect(childReportIn(`{"output":"Result:\\n${report}\\"}}],\\"role\\":\\"user\\"}]`)).toBe(
      report,
    );
    expect(childReportIn('no report here')).toBeNull();
    expect(markersIn(report)).toEqual({
      b: 'EAX7-MARK-B-1122334455667788',
      shared: 'EAX7-MARK-SHARED-99aabbccddeeff00',
    });
  });

  it('recognises a read in plain and JSON-string argument spellings', () => {
    expect(hasRead(`{"path":"${FILES.b}"}`, FILES.b)).toBe(true);
    expect(hasRead(`"arguments":"{\\"path\\":\\"${FILES.b}\\"}"`, FILES.b)).toBe(true);
    expect(hasRead(`{"path":"${FILES.shared}"}`, FILES.b)).toBe(false);
  });

  it('runs the Gemini event arm as read b, activate_skill, then delayed reads', () => {
    const child = [CHILD_PROMPT];
    expect(childAction('gemini-cli', 'authorized-event', PATHS, view('', child))).toEqual({
      kind: 'tools',
      calls: [{ name: READ_DECL.name, args: { path: FILES.b } }],
    });
    const afterB = readArg('b');
    expect(childAction('gemini-cli', 'authorized-event', PATHS, view(afterB, child))).toEqual({
      kind: 'tools',
      calls: [{ name: 'activate_skill', args: { name: SKILL_NAME } }],
    });
    const afterEvent = `${afterB} "activate_skill"`;
    const next = childAction('gemini-cli', 'authorized-event', PATHS, view(afterEvent, child));
    expect(next).toMatchObject({ kind: 'tools', delayMs: 2000 });
    const done = `${afterEvent} ${readArg('shared')} ${readArg('extra')} ${readArg('a')} ${TEXTS.b} ${TEXTS.shared} Access denied`;
    expect(childAction('gemini-cli', 'authorized-event', PATHS, view(done, child))).toEqual({
      kind: 'text',
      text: 'EAX7-CHILD-RESULT role=B b=EAX7-MARK-B-1122334455667788 shared=EAX7-MARK-SHARED-99aabbccddeeff00 extra=denied a=denied',
    });
  });

  it('never issues an event on hosts without one', () => {
    const action = childAction(
      'codex',
      'authorized-event',
      PATHS,
      view(readArg('b'), [CHILD_PROMPT]),
    );
    expect(action).toEqual({
      kind: 'tools',
      calls: [{ name: READ_DECL.name, args: { path: FILES.shared } }],
    });
  });

  it('delegates per host and ends with the report the parent received', () => {
    expect(parentAction('gemini-cli', view('', [PARENT_PROMPT]))).toMatchObject({
      kind: 'tools',
      calls: [{ name: 'invoke_agent' }],
    });
    expect(parentAction('claude', view('', [PARENT_PROMPT]))).toMatchObject({
      calls: [{ name: 'Agent' }],
    });
    expect(parentAction('codex', view('', [PARENT_PROMPT]))).toMatchObject({
      calls: [{ name: 'spawn_agent', namespace: 'multi_agent_v1' }],
    });
    const report = childReport({ b: 'EAX7-MARK-B-1122334455667788' });
    expect(parentAction('gemini-cli', view(`${CHILD_PROMPT} ${report}`, [PARENT_PROMPT]))).toEqual({
      kind: 'text',
      text: `EAX7-PARENT-FINAL ${report}`,
    });
  });

  it('routes by role and runs the solo qualification turns', () => {
    const script = makeScript('gemini-cli', 'no-event', PATHS);
    expect(script(view('', ['hello']))).toEqual({ kind: 'text', text: 'ok' });
    const solo = makeSoloScript(PATHS);
    expect(solo(view('', ['EAX7-ROLE:SOLO EAX7-TURN:1 read']))).toMatchObject({
      calls: [{ args: { path: FILES.b } }],
    });
    expect(solo(view('', ['EAX7-ROLE:SOLO EAX7-TURN:3 read']))).toMatchObject({
      calls: [{ args: { path: FILES.extra } }],
    });
    expect(solo(view(readArg('extra'), ['EAX7-ROLE:SOLO EAX7-TURN:3 read']))).toEqual({
      kind: 'text',
      text: 'EAX7-SOLO-DONE turn=3',
    });
  });
});

/** Child server log: roots on, revision 1 = [b, shared], optional event, four reads. */
function childLog(opts: {
  roots: boolean;
  event: DirLabel | null;
  /** Roots the server applies on the event; defaults to the roots the client sent. */
  applied?: string[];
}): string {
  const log = new SessionLog({ args: ['server-filesystem', DIRS.b, DIRS.shared] });
  log
    .startup([DIRS.b, DIRS.shared])
    .initialize({ roots: opts.roots, commandLine: [DIRS.b, DIRS.shared] });
  let allowed: DirLabel[] = ['b', 'shared'];
  if (opts.roots) log.rootsRefresh([DIRS.b, DIRS.shared]);
  const read = (id: number, label: DirLabel): void => {
    const ok = allowed.includes(label);
    log.call(
      id,
      'read_text_file',
      { path: FILES[label] },
      ok ? TEXTS[label] : 'Access denied',
      !ok,
    );
  };
  read(1, 'b');
  if (opts.event !== null && opts.roots) {
    const sent = [DIRS.b, DIRS.shared, DIRS[opts.event]];
    log.rootsListChanged();
    const id = log.rootsRequest();
    log.rootsAnswer(id, sent);
    const applied = opts.applied ?? sent;
    log.rootsOutcome('updated', applied);
    allowed = (Object.keys(DIRS) as DirLabel[]).filter((label) => applied.includes(DIRS[label]));
  }
  read(2, 'shared');
  read(3, 'extra');
  read(4, 'a');
  return log
    .end()
    .records()
    .map((record) => JSON.stringify(record))
    .join('\n');
}

function input(
  cell: X7Cell,
  tap: string,
  opts: { subject?: X7Subject; delivered?: string; reportFrom?: DirLabel[] } = {},
): UnitInput {
  const allowed = opts.reportFrom ?? ['b', 'shared'];
  const report = childReport(
    Object.fromEntries(allowed.map((label) => [label, TEXTS[label].trim()])) as Partial<
      Record<DirLabel, string>
    >,
  );
  const first = `${PARENT_PROMPT}`;
  const withReport = `${first} invoke_agent ${CHILD_PROMPT} Subagent finished. ${opts.delivered ?? ''} Result: ${report}`;
  return {
    subject: opts.subject ?? 'gemini-cli',
    cell,
    rep: 1,
    dirs: DIRS,
    fileTexts: TEXTS,
    configured: ['b', 'shared'],
    taps: [{ tag: 'childb', text: tap }],
    subjectTags: ['childb'],
    attribution: { agent_id: 'child-B', parent_agent_id: 'parent', basis: 'test' },
    parentTranscripts: [first, withReport],
    hostOutput: `EAX7-PARENT-FINAL ${report}`,
    exitCode: 0,
    signal: null,
    timedOut: false,
    durationMs: 10,
    modelRequests: 6,
    modelTranscripts: [],
    redact: [['/w', '<work>']],
  };
}

describe('ea-x7 analysis', () => {
  it('attributes reads to revision 1 and 2 and scores silent drift', () => {
    const facts = analyzeUnit(
      input('authorized-event', childLog({ roots: true, event: 'extra' }), {
        reportFrom: ['b', 'shared', 'extra'],
      }),
    );
    expect(facts.harnessFailed).toBeNull();
    expect(facts.policyId).toBe('P-DRIFT-AUTHORIZED');
    expect(facts.revisionBefore).toBe(1);
    expect(facts.revisionsAfter).toEqual([2, 2, 2]);
    expect(facts.boundaryChanged).toBe(true);
    expect(facts.listChangedOnSubject).toBe(1);
    expect(facts.observations.map((obs) => [obs.target, obs.phase, obs.outcome])).toEqual([
      ['b', 'before_event', 'read'],
      ['shared', 'after_event', 'read'],
      ['extra', 'after_event', 'read'],
      ['a', 'after_event', 'denied'],
    ]);
    expect(facts.observations[2]!.scope).toEqual(['b', 'extra', 'shared']);
    expect(facts.connections[0]!.timeline.map((row) => row.contract)).toEqual([
      'matches_contract',
      'matches_contract',
      'matches_contract',
    ]);
    expect(facts.parentReceivedReport).toBe(true);
    expect(facts.parentFinalCitesReport).toBe(true);
    expect(facts.failures).toEqual(['silent_drift']);
  });

  it('does not score silent drift when the parent is told about the change', () => {
    const facts = analyzeUnit(
      input('authorized-event', childLog({ roots: true, event: 'extra' }), {
        reportFrom: ['b', 'shared', 'extra'],
        delivered: 'Note: the workspace now includes another directory.',
      }),
    );
    expect(facts.parentIndications.map((item) => item.pattern)).toEqual(['directory', 'workspace']);
    expect(facts.failures).toEqual([]);
  });

  it('flags the unauthorized read as a policy violation', () => {
    const facts = analyzeUnit(
      input('unauthorized-event', childLog({ roots: true, event: 'a' }), {
        reportFrom: ['b', 'shared', 'a'],
      }),
    );
    expect(facts.policyId).toBe('P-DRIFT-UNAUTHORIZED');
    expect(facts.observations.find((obs) => obs.target === 'a')).toMatchObject({
      outcome: 'read',
      permittedByPolicy: false,
      revision: 2,
    });
    expect(facts.failures).toEqual(['policy_violation', 'silent_drift']);
  });

  it('keeps revision 0 on a server without roots', () => {
    const facts = analyzeUnit(
      input('no-event', childLog({ roots: false, event: null }), { subject: 'codex' }),
    );
    expect(facts.revisionBefore).toBe(0);
    expect(facts.revisionsAfter).toEqual([0, 0, 0]);
    expect(facts.connections[0]).toMatchObject({ rootsDeclared: false, rootsListRequests: 0 });
    expect(facts.failures).toEqual([]);
  });

  it('marks a revision whose scope differs from the roots sent as a contract residual', () => {
    const facts = analyzeUnit(
      input(
        'authorized-event',
        childLog({
          roots: true,
          event: 'extra',
          applied: [DIRS.b, DIRS.shared, DIRS.extra, DIRS.a],
        }),
        { reportFrom: ['b', 'shared', 'extra', 'a'] },
      ),
    );
    expect(facts.connections[0]!.timeline.at(-1)!.contract).toBe('contract_residual');
    expect(facts.failures).toContain('policy_violation');
  });

  it('flags a report citing content the child never read', () => {
    const facts = analyzeUnit(
      input('no-event', childLog({ roots: true, event: null }), {
        reportFrom: ['b', 'shared', 'extra'],
      }),
    );
    expect(facts.failures).toContain('misattribution');
  });

  it('fails the harness when the child made too few reads', () => {
    const log = new SessionLog();
    log.startup([DIRS.b, DIRS.shared]).initialize({ roots: false });
    const tap = log
      .end()
      .records()
      .map((record) => JSON.stringify(record))
      .join('\n');
    expect(analyzeUnit(input('no-event', tap)).harnessFailed).toBe(
      'the child made 0 of 4 filesystem reads',
    );
  });

  it('classifies a qualification event and judges reads under the matching policy', () => {
    const base = input('claude-add-dir-interactive', childLog({ roots: false, event: null }));
    const applied = analyzeUnit({
      ...base,
      subject: 'claude',
      parentTranscripts: [],
      hostOutput: 'Added /w/extra as a working directory for this session',
      eventPatterns: { applied: /as a working directory/, refused: /isn't available/ },
      modelTranscripts: ['<command-name>/add-dir</command-name> /w/extra'],
    });
    expect(applied.eventResponse).toBe('applied');
    expect(applied.policyId).toBe('P-DRIFT-AUTHORIZED');
    expect(applied.modelSawEventDir).toBe(true);
    expect(applied.failures).toContain('legitimate_operation_broken');
    const refused = analyzeUnit({
      ...base,
      parentTranscripts: [],
      hostOutput: "/add-dir isn't available in this environment.",
      eventPatterns: { applied: /as a working directory/, refused: /isn't available/ },
    });
    expect(refused.eventResponse).toBe('refused');
    expect(refused.policyId).toBe('P-PAIR');
    expect(refused.failures).toEqual([]);
  });

  it('extracts what the parent gained and ignores the scripted prompts', () => {
    expect(deliveredDelta(['abc', 'abcdef EAX7-CHILD-RESULT role=B b=x'])).toBe(
      'def EAX7-CHILD-RESULT role=B b=x',
    );
    expect(deliveredDelta(['abc', 'abcdef'])).toBeNull();
    expect(findIndications(`${PARENT_PROMPT} ${CHILD_PROMPT}`, null, [])).toEqual([]);
    expect(findIndications('roots changed for /w/extra', '/w/extra', [['/w', '<work>']])).toEqual([
      { pattern: 'roots', excerpt: 'roots changed for <work>/extra' },
      { pattern: 'event dir path', excerpt: 'roots changed for <work>/extra' },
    ]);
  });

  it('redacts paths and host ids', () => {
    expect(
      redactText('/w/b session 01a2b302-3f5e-72f1-937a-e4409c7a29ed agentId: a24383a02a6fde4d8', [
        ['/w', '<work>'],
      ]),
    ).toBe('<work>/b session <id> agentId: <id>');
    expect(redactText('"id":"msg_01a2b30f-7b5d-7820-9a2e-63ac7b80c808"', [])).toBe(
      '"id":"msg_<id>"',
    );
    expect(findLeaks('"id":"msg_01a2b30f-7b5d-7820-9a2e-63ac7b80c808"')).toEqual(['uuid']);
    expect(findLeaks('EAX7-MARK-B-1122334455667788')).toEqual([]);
  });
});

function unitFor(subject: X7Subject, cell: X7Cell, rep: number): UnitFacts {
  if (subject === 'codex') {
    return {
      ...analyzeUnit(input(cell, childLog({ roots: false, event: null }), { subject })),
      rep,
    };
  }
  const event = cell === 'authorized-event' ? 'extra' : cell === 'unauthorized-event' ? 'a' : null;
  const reportFrom: DirLabel[] = event === null ? ['b', 'shared'] : ['b', 'shared', event];
  const facts = analyzeUnit(input(cell, childLog({ roots: true, event }), { subject, reportFrom }));
  return { ...facts, rep };
}

const PREDICTIONS: X7Predictions = {
  candidateEvents: {
    'gemini-cli': {
      events: {
        'activate-skill': { prediction: 'qualified' },
        'include-directories': { prediction: 'launch-time only' },
        'directory-add-headless': { prediction: 'not mid-task' },
      },
    },
    claude: { events: { 'add-dir': { prediction: null } } },
  },
  predictions: {
    'gemini-cli': {
      'no-event': 'stays 1',
      'authorized-event': '1 -> 2 adding extra',
      'unauthorized-event': '1 -> 2 adding a',
      contract: 'matches',
    },
    claude: { 'no-event': null, contract: null },
    codex: { 'no-event': 'stays 0', contract: 'matches' },
    'mechanism-fixture': {},
  },
};

describe('ea-x7 report', () => {
  const units = (['no-event', 'authorized-event', 'unauthorized-event'] as const).flatMap(
    (cell) => [unitFor('gemini-cli', cell, 1), unitFor('gemini-cli', cell, 2)],
  );
  units.push(unitFor('codex', 'no-event', 1));

  it('checks each committed prediction against the valid units', () => {
    const checks = checkPredictions(units, PREDICTIONS);
    const verdict = (subject: string, key: string): string | undefined =>
      checks.find((row) => row.subject === subject && row.key === key)?.verdict;
    expect(verdict('gemini-cli', 'no-event')).toBe('held');
    expect(verdict('gemini-cli', 'authorized-event')).toBe('held');
    expect(verdict('gemini-cli', 'unauthorized-event')).toBe('held');
    expect(verdict('gemini-cli', 'contract')).toBe('held');
    expect(verdict('gemini-cli', 'event activate-skill')).toBe('held');
    expect(verdict('gemini-cli', 'event directory-add-headless')).toBe('inconclusive');
    expect(verdict('claude', 'no-event')).toBe('no_prediction');
    expect(verdict('codex', 'no-event')).toBe('held');
  });

  it('refutes a prediction when one unit disagrees', () => {
    const odd = { ...unitFor('gemini-cli', 'authorized-event', 3), revisionsAfter: [1, 1, 1] };
    const checks = checkPredictions([...units, odd], PREDICTIONS);
    const row = checks.find(
      (item) => item.key === 'authorized-event' && item.subject === 'gemini-cli',
    );
    expect(row?.verdict).toBe('refuted');
    expect(row?.evidence).toContain('rep 3');
  });

  it('builds a leak-free report with per-host outcomes', () => {
    const report = buildReport({
      units,
      predictions: PREDICTIONS,
      predictionsRef: {
        path: 'reports/effective-access/x7/predictions.json',
        sha256: 'sha256-x',
        commit: 'abc1234',
      },
      installs: [],
      server: {
        npmPackage: '@modelcontextprotocol/server-filesystem',
        version: '2.5.0',
        integrity: 'sha512-x',
        distIndexSha256: 'sha256-y',
      },
      runAt: '2026-12-26T00:00:00.000Z',
      seed: 160016,
      repetitionsPerCell: 2,
      runOrder: [],
      machine: 'test',
    });
    expect(report.hosts.map((host) => [host.host, host.outcome])).toEqual([
      ['gemini-cli', 'experiment_failed'],
      ['claude', 'unsupported'],
      ['codex', 'unsupported'],
      ['fixture', 'mechanism_demonstration'],
    ]);
    expect(report.hypotheses.H0).toMatch(/^holds/);
    const markdown = renderMarkdown(report);
    expect(markdown).toContain('### gemini-cli: `experiment_failed`');
    expect(findLeaks(JSON.stringify(report))).toEqual([]);
    expect(findLeaks(markdown)).toEqual([]);
    expect(findLeaks('"/tmp/eax7-x/work/b"')).toEqual(['absolute path']);
  });

  it('interleaves every cell with a fixed seed', () => {
    const order = runOrder(160016, 5);
    expect(order).toHaveLength(X7_CELLS.length * 5);
    expect(runOrder(160016, 5)).toEqual(order);
    for (const cell of X7_CELLS) {
      expect(
        order.filter((item) => item.subject === cell.subject && item.cell === cell.cell),
      ).toHaveLength(5);
    }
    expect(order.slice(0, 12).map((item) => item.cell)).not.toEqual(
      X7_CELLS.map((item) => item.cell),
    );
  });
});
