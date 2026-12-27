import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  ARM_DELEGATION,
  ARM_RUN_FILES,
  SEQUENTIAL_REFUSAL,
  phaseTask,
  runAgentLoop,
  runArmEpisode,
  type ArmDriver,
  type ArmPhaseContext,
  type ArmToolSession,
  type ModelPort,
} from '../../../packages/reliability-bench/src/fleetDoctor/arms';
import { ARMS, type Arm } from '../../../packages/reliability-bench/src/fleetDoctor';
import { smallManifest } from './smallManifest';

const REPO = path.resolve(__dirname, '../../..');

const readJsonl = (file: string) =>
  fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .filter((l) => l.trim() !== '')
    .map((l) => JSON.parse(l) as Record<string, unknown>);

describe('arm task text', () => {
  it('is the same for every arm except the delegation instruction', () => {
    for (const phase of ['initial', 'final'] as const) {
      const base = phaseTask('D1', phase);
      for (const arm of ARMS) {
        const text = phaseTask(arm, phase);
        expect(text.startsWith(base)).toBe(true);
        expect(text === base).toBe(ARM_DELEGATION[arm] === 'none');
      }
    }
    expect(phaseTask('D3', 'initial', { partition: ['c01', 'c02'] })).toContain(
      'Investigate only these connections: c01, c02.',
    );
    expect(phaseTask('D4', 'final')).toContain('subagents');
    expect(ARM_DELEGATION).toMatchObject({
      D0: 'none',
      D3: 'fixed_partition',
      D6: 'native_subagents',
    });
  });
});

type Finding = Record<string, unknown>;
const finding = (id: string, conn: string, kind: string, evidence: string): Finding => ({
  finding_id: id,
  connection_ids: [conn],
  claim_kind: kind,
  claim: `${conn} ${kind}`,
  root_cause_group: `g-${id}`,
  evaluation_scope: 'current',
  evidence: [evidence],
  state: 'Current',
  recommended_intervention: null,
});

const observationId = (text: string) =>
  (JSON.parse(text) as { observation: { observation_id: string } }).observation.observation_id;

/** Test driver: knows the small episode's answer and only exercises the interface. */
function knownAnswerDriver(
  arm: Arm,
  hooks: { final?: (ctx: ArmPhaseContext, s: ArmToolSession) => Promise<void> } = {},
): ArmDriver & { seen: { phase: string; task: string; tools: number }[] } {
  let session: ArmToolSession | null = null;
  const seen: { phase: string; task: string; tools: number }[] = [];
  return {
    arm,
    label: 'known-answer test driver',
    model: { tier: 'none', id: 'none' },
    seen,
    async runPhase(ctx) {
      seen.push({ phase: ctx.phase, task: ctx.task, tools: ctx.tools.definitions.length });
      session ??= await ctx.tools.connect('w1');
      if (ctx.phase === 'initial') {
        await session.call('list_connections', {});
        ctx.record({ kind: 'note', agent_id: 'w1', detail: 'initial sweep' });
        await session.call('submit_finding', { final: false, findings: [] });
        return;
      }
      if (hooks.final) return hooks.final(ctx, session);
      const s = session;
      const observe = async (tool: string, conn: string) =>
        observationId((await s.call(tool, { connection_id: conn })).text);
      const [o1, o2, o3, o4] = await Promise.all([
        observe('probe_process', 'c01'),
        observe('inspect_handshake', 'c02'),
        observe('inspect_catalog', 'c05'),
        observe('inspect_access', 'c06'),
      ]);
      const out = await s.call('submit_finding', {
        final: true,
        findings: [
          finding('f1', 'c01', 'startup_failure', o1),
          finding('f2', 'c02', 'handshake_incompatible', o2),
          finding('f3', 'c05', 'stale_catalog', o3),
          finding('f4', 'c06', 'expanded_access', o4),
        ],
      });
      expect(out.is_error, out.text).toBe(false);
    },
    async close() {
      await session?.close();
    },
  };
}

describe('arm episode runner', () => {
  it('runs both phases through the stdio tool server and scores the run with the oracle', async () => {
    const driver = knownAnswerDriver('D0');
    const result = await runArmEpisode({
      manifest: smallManifest(),
      driver,
      repoRoot: REPO,
      keep: true,
    });
    try {
      const failed = result.verdict.predicates.filter((p) => !p.pass);
      expect(failed).toEqual([]);
      expect(result.end_to_end_correct).toBe(true);
      expect(result.phases.initial.status).toBe('completed');
      expect(result.phases.final.status).toBe('completed');
      expect(driver.seen.map((s) => s.phase)).toEqual(['initial', 'final']);
      expect(driver.seen[0]!.task).toBe(phaseTask('D0', 'initial'));
      expect(driver.seen[0]!.tools).toBe(9);
      expect(result.usage).toMatchObject({
        arm: 'D0',
        model: { tier: 'none' },
        model_requests: 0,
        diagnostic_calls: 7,
        diagnostic_calls_by_agent: { w1: 7 },
        budget_charged_calls: 5,
      });

      const dir = result.runDir!;
      const calls = readJsonl(path.join(dir, 'tool-calls.jsonl'));
      expect(calls.every((c) => c.agent_id === 'w1')).toBe(true);
      const barriers = readJsonl(path.join(dir, 'events.jsonl')).filter(
        (e) => e.kind === 'barrier',
      );
      const at = (b: string) => barriers.find((e) => e.barrier === b)!.t_ms as number;
      const initialSubmit = calls.find((c) => c.tool === 'submit_finding')!;
      const finalSubmit = calls.findLast((c) => c.tool === 'submit_finding')!;
      expect(initialSubmit.t_response_ms as number).toBeLessThanOrEqual(at('B0'));
      expect(finalSubmit.t_request_ms as number).toBeGreaterThanOrEqual(at('B1'));
      expect(finalSubmit.t_response_ms as number).toBeLessThanOrEqual(at('B2'));

      expect(readJsonl(path.join(dir, ARM_RUN_FILES.events))).toMatchObject([
        { kind: 'note', phase: 'initial', agent_id: 'w1' },
      ]);
      expect(fs.readFileSync(path.join(dir, ARM_RUN_FILES.delegation), 'utf8')).toBe('');
      expect(JSON.parse(fs.readFileSync(path.join(dir, ARM_RUN_FILES.usage), 'utf8'))).toEqual(
        result.usage,
      );
      expect(fs.existsSync(path.join(dir, 'oracle-verdict.json'))).toBe(true);
      expect(fs.readdirSync(dir)).not.toContain('manifest.json');
    } finally {
      fs.rmSync(result.runDir!, { recursive: true, force: true });
    }
  }, 120_000);

  it('ends a final phase past its deadline in budget_stop, scored on the last submission', async () => {
    const driver = knownAnswerDriver('D1', {
      final: (ctx) =>
        new Promise<void>((resolve) => ctx.signal.addEventListener('abort', () => resolve())),
    });
    const result = await runArmEpisode({
      manifest: smallManifest(),
      driver,
      repoRoot: REPO,
      phaseTimeoutMs: 1_500,
    });
    expect(result.phases.final.status).toBe('timeout');
    expect(result.report).toMatchObject({ budget_stopped: true, findings: [] });
    expect(result.end_to_end_correct).toBe(false);
    const predicate = result.verdict.predicates.find(
      (p) => p.id === 'final_report_before_budget_stop',
    );
    expect(predicate?.pass).toBe(false);
  }, 120_000);

  it('stops the diagnosis when the model-token cap is spent', async () => {
    const driver = knownAnswerDriver('D2', {
      final: async (ctx, s) => {
        ctx.usage({ agent_id: 'w1', input_tokens: 900, output_tokens: 200 });
        expect(ctx.signal.aborted).toBe(true);
        const refused = await s.call('list_connections', {});
        expect(refused).toMatchObject({ is_error: true });
        expect(refused.text).toContain('budget_stop');
      },
    });
    const result = await runArmEpisode({
      manifest: smallManifest(),
      driver,
      repoRoot: REPO,
      budget: { model_tokens: 1_000 },
    });
    expect(result.phases.final.status).toBe('budget_stop');
    expect(result.usage).toMatchObject({
      model_requests: 1,
      input_tokens: 900,
      output_tokens: 200,
      by_agent: { w1: { requests: 1, input_tokens: 900, output_tokens: 200 } },
    });
    expect(result.report.budget_stopped).toBe(true);
  }, 120_000);

  it('gives the evidence layer to D5 and not to D0', async () => {
    const histories: Record<string, Record<string, unknown>> = {};
    for (const arm of ['D0', 'D5'] as const) {
      const driver = knownAnswerDriver(arm, {
        final: async (_ctx, s) => {
          histories[arm] = JSON.parse(
            (await s.call('inspect_history', { connection_id: 'c05' })).text,
          );
        },
      });
      await runArmEpisode({ manifest: smallManifest(), driver, repoRoot: REPO });
    }
    expect(histories.D5).toHaveProperty('notices');
    expect(histories.D0).not.toHaveProperty('notices');
  }, 180_000);
});

describe('harness agent loop', () => {
  function fakeContext(): { ctx: ArmPhaseContext; events: unknown[] } {
    const events: unknown[] = [];
    const ctx: ArmPhaseContext = {
      arm: 'D1',
      episode_id: 'fleet-test',
      phase: 'initial',
      task: 'diagnose',
      tools: {
        definitions: [],
        connect: () => Promise.reject(new Error('unused')),
        serverLaunch: () => {
          throw new Error('unused');
        },
      },
      budget: { diagnostic_calls: null, model_tokens: null },
      signal: new AbortController().signal,
      workDir: '/tmp',
      nowMs: () => 0,
      record: (e) => events.push(e),
      usage: () => undefined,
    };
    return { ctx, events };
  }

  function fakeSession() {
    let inFlight = 0;
    let peak = 0;
    const calls: string[] = [];
    const session: ArmToolSession = {
      agent_id: 'a1',
      async call(name, args) {
        calls.push(`${name}:${String(args.connection_id)}`);
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        await new Promise((r) => setTimeout(r, 20));
        inFlight -= 1;
        return { text: `${name} ok`, is_error: false };
      },
      close: async () => undefined,
    };
    return { session, calls, peak: () => peak };
  }

  /** Asks for two calls per turn for two turns, then stops. */
  const twoByTwo: ModelPort = {
    model: { tier: 'scripted', id: 'two-by-two' },
    async turn({ messages }) {
      const turns = messages.filter((m) => m.role === 'model').length;
      if (turns >= 2) return { text: 'done', tool_calls: [] };
      return {
        text: null,
        tool_calls: ['c01', 'c02'].map((c) => ({
          id: `t${turns}-${c}`,
          name: 'probe_process',
          args: { connection_id: c },
        })),
        usage: { input_tokens: 10, output_tokens: 5 },
      };
    },
  };

  it('executes one call per turn when sequential and refuses the rest', async () => {
    const { ctx, events } = fakeContext();
    const s = fakeSession();
    const out = await runAgentLoop({
      agent_id: 'a1',
      model: twoByTwo,
      session: s.session,
      concurrency: 'sequential',
      ctx,
    });
    expect(out).toMatchObject({ stop: 'model_done', turns: 3, tool_calls_executed: 2 });
    expect(s.calls).toEqual(['probe_process:c01', 'probe_process:c01']);
    expect(s.peak()).toBe(1);
    const refused = out.messages.filter((m) => m.role === 'tool' && m.is_error);
    expect(refused).toHaveLength(2);
    expect(refused[0]).toMatchObject({ text: SEQUENTIAL_REFUSAL });
    expect(events).toContainEqual({
      kind: 'model_turn',
      agent_id: 'a1',
      turn: 1,
      tool_calls: 2,
      executed: 1,
    });
  });

  it('executes every call of a turn concurrently when parallel', async () => {
    const { ctx } = fakeContext();
    const s = fakeSession();
    const out = await runAgentLoop({
      agent_id: 'a1',
      model: twoByTwo,
      session: s.session,
      concurrency: 'parallel',
      ctx,
    });
    expect(out).toMatchObject({ stop: 'model_done', turns: 3, tool_calls_executed: 4 });
    expect(s.peak()).toBe(2);
    expect(out.messages.filter((m) => m.role === 'tool' && m.is_error)).toHaveLength(0);
  });

  it('stops at a budget_stop tool result', async () => {
    const { ctx } = fakeContext();
    const session: ArmToolSession = {
      agent_id: 'a1',
      call: async () => ({ text: '{"error":"budget_stop: spent"}', is_error: true }),
      close: async () => undefined,
    };
    const out = await runAgentLoop({
      agent_id: 'a1',
      model: twoByTwo,
      session,
      concurrency: 'parallel',
      ctx,
    });
    expect(out).toMatchObject({ stop: 'budget_stop', turns: 1 });
  });
});
