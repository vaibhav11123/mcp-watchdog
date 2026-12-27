import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { ModelPort } from '../../../packages/reliability-bench/src/fleetDoctor/arms/agentLoop';
import {
  SCREENING_NOTE_PREFIX,
  candidateEpisodeOptions,
  candidateSession,
  d5Driver,
  scheduleCalls,
  type CandidateRunStats,
} from '../../../packages/reliability-bench/src/fleetDoctor/arms/candidate';
import { evidenceAwareModel } from '../../../packages/reliability-bench/src/fleetDoctor/arms/evidenceAware';
import { runArmEpisode } from '../../../packages/reliability-bench/src/fleetDoctor/arms/runner';
import { ARM_RUN_FILES } from '../../../packages/reliability-bench/src/fleetDoctor/arms/runner';
import type {
  ArmPhase,
  ArmToolSession,
  ToolCallOutput,
} from '../../../packages/reliability-bench/src/fleetDoctor/arms/types';
import { generateEpisode } from '../../../packages/reliability-bench/src/fleetDoctor/scenario';
import {
  fromLevels,
  negativeControls,
  type CandidateConfig,
} from '../../../packages/reliability-bench/src/fleetDoctor/screening/candidate';
import type { Levels } from '../../../packages/reliability-bench/src/fleetDoctor/screening/design';

const REPO = path.resolve(__dirname, '../../..');

const LOW: Levels = { A: -1, B: -1, C: -1, D: -1, E: -1, F: -1 };
const at = (overrides: Partial<Levels>, id = 'test'): CandidateConfig =>
  fromLevels({ ...LOW, ...overrides }, id, 'follow-up');
/** A control (an all-high candidate) with A held low, so D5 can run it. */
const onD5 = (c: CandidateConfig): CandidateConfig => ({
  ...c,
  levels: { ...c.levels, A: -1 },
  delegation: 'none',
});
const control = (id: string) => onD5(negativeControls().find((c) => c.id === id)!);

const episode = (family: 'S1' | 'S4', index = 0) =>
  generateEpisode({ split: 'development', family, index, campaignSeed: 20261227 });

async function run(
  candidate: CandidateConfig | undefined,
  family: 'S1' | 'S4',
  opts: {
    index?: number;
    model?: ModelPort;
    keep?: boolean;
  } = {},
) {
  const driver = d5Driver({ candidate, model: opts.model });
  const result = await runArmEpisode({
    manifest: episode(family, opts.index),
    driver,
    repoRoot: REPO,
    keep: opts.keep,
    ...(candidate ? candidateEpisodeOptions(candidate) : {}),
  });
  return { result, stats: driver.stats() as CandidateRunStats };
}

/** What the report claims, without arrival-order observation ids or timings. */
const claims = (r: Awaited<ReturnType<typeof run>>['result']) =>
  r.report.findings
    .map((f) => `${f.connection_id}:${f.claim_kind}:${f.state}:${f.root_cause_group}`)
    .sort();

const failed = (r: Awaited<ReturnType<typeof run>>['result']) =>
  [...r.verdict.fail_closed, ...r.verdict.predicates].filter((p) => !p.pass).map((p) => p.id);

/** A model that asks for every tool call twice in the same turn. */
function repeating(inner: ModelPort): ModelPort {
  return {
    model: inner.model,
    async turn(req) {
      const turn = await inner.turn(req);
      return {
        ...turn,
        tool_calls: turn.tool_calls.flatMap((c) =>
          c.name === 'submit_finding' ? [c] : [c, { ...c, id: `${c.id}-again` }],
        ),
      };
    },
  };
}

describe('candidate configuration (harness)', () => {
  it('D5 rejects a delegating candidate', () => {
    expect(() => d5Driver({ candidate: at({ A: 1 }) })).toThrow(/D5 is one agent/);
    expect(d5Driver().stats()).toBeNull();
  });

  it('critical_path dispatches a turn longest-expected first; fifo keeps the order', () => {
    const calls = ['probe_process', 'inspect_catalog', 'inspect_handshake', 'inspect_access'].map(
      (name, i) => ({ id: String(i), name, args: { connection_id: 'c01' } }),
    );
    expect(scheduleCalls(calls, 'critical_path').map((c) => c.name)).toEqual([
      'inspect_catalog',
      'inspect_access',
      'probe_process',
      'inspect_handshake',
    ]);
    expect(scheduleCalls(calls, 'fifo')).toEqual(calls);
  });

  it('dedup serves identical calls within a phase, never across phases, and bounds in-flight calls', async () => {
    let calls = 0;
    let open = 0;
    let peak = 0;
    const inner: ArmToolSession = {
      agent_id: 'agent',
      close: async () => {},
      async call(name): Promise<ToolCallOutput> {
        calls += 1;
        open += 1;
        peak = Math.max(peak, open);
        await new Promise((r) => setTimeout(r, 5));
        open -= 1;
        return { text: JSON.stringify({ tool: name, n: calls }), is_error: false };
      },
    };
    let phase: ArmPhase = 'initial';
    const c = at({ C: 1 });
    const stats = {
      ...d5Driver({ candidate: c }).stats()!,
    } as { -readonly [K in keyof CandidateRunStats]: CandidateRunStats[K] };
    const session = candidateSession(inner, { ...c, width: 2 }, stats, () => phase);
    const args = { connection_id: 'c01' };
    const first = await Promise.all([
      session.call('inspect_catalog', args),
      session.call('inspect_catalog', { ...args }),
      session.call('probe_process', args),
      session.call('inspect_access', args),
      session.call('inspect_handshake', args),
    ]);
    expect(first[0]).toBe(first[1]);
    expect(calls).toBe(4);
    expect(peak).toBeLessThanOrEqual(2);
    expect(stats.max_in_flight).toBe(2);
    phase = 'final';
    const again = await session.call('inspect_catalog', args);
    expect(again.text).not.toBe(first[0]!.text);
    expect(calls).toBe(5);
    expect(stats.tool_calls_served_by_dedup).toBe(1);
    expect(stats.tool_calls_issued).toBe(5);
  });
});

describe('candidate configuration on development episodes (oracle-scored)', () => {
  it('all-low gives the campaign D5 verdicts with broad recovery', async () => {
    for (const family of ['S1', 'S4'] as const) {
      const campaign = await runArmEpisode({
        manifest: episode(family),
        driver: d5Driver(),
        repoRoot: REPO,
        ...candidateEpisodeOptions(at({})),
      });
      const { result } = await run(at({}, 'all-low'), family);
      expect(result.end_to_end_correct).toBe(campaign.end_to_end_correct);
      expect(failed(result)).toEqual(failed(campaign));
      expect(claims(result)).toEqual(claims(campaign));
    }
  }, 120_000);

  it('makes each knob observable on one S4 episode', async () => {
    const base = await run(at({}), 'S4');
    const selective = await run(at({ D: 1 }), 'S4');
    const compact = await run(at({ B: 1 }), 'S4');
    const deterministic = await run(at({ E: 1, D: 1 }), 'S4');
    const model = await run(at({ D: 1 }), 'S4');
    const narrow = await run({ ...at({ F: 1 }), width: 2 }, 'S4');
    for (const r of [base, selective, compact, deterministic, model, narrow])
      expect(failed(r.result)).toEqual([]);

    // D: selective re-runs fewer observations than broad, same verdict.
    expect(selective.stats.revalidations).toBeLessThan(base.stats.revalidations);
    // B: every compact view keeps the facts, ids, revisions and digest; the model reads less.
    expect(compact.stats.compact_views).toBeGreaterThan(0);
    expect(compact.stats.compact_integrity_failures).toBe(0);
    expect(compact.result.usage.input_tokens).toBeLessThan(base.result.usage.input_tokens);
    // E: no model turn after recovery when nothing is Contradicted or Indeterminate.
    expect(deterministic.stats.deterministic_rederivations).toBe(1);
    expect(deterministic.stats.model_rechecks).toBe(0);
    expect(model.stats.model_rechecks).toBe(1);
    expect(deterministic.stats.model_turns).toBeLessThan(model.stats.model_turns);
    expect(deterministic.result.usage.model_requests).toBe(deterministic.stats.model_turns);
    // Width.
    expect(narrow.stats.max_in_flight).toBeLessThanOrEqual(2);
    expect(base.stats.max_in_flight).toBeLessThanOrEqual(4);
  }, 180_000);

  it('dedup issues fewer calls when the model repeats itself', async () => {
    const off = await run(at({}), 'S4', { model: repeating(evidenceAwareModel()) });
    const safe = await run(at({ C: 1 }), 'S4', { model: repeating(evidenceAwareModel()) });
    expect(failed(safe.result)).toEqual([]);
    expect(off.stats.tool_calls_served_by_dedup).toBe(0);
    expect(safe.stats.tool_calls_served_by_dedup).toBeGreaterThan(0);
    expect(safe.stats.tool_calls_issued).toBeLessThan(off.stats.tool_calls_issued);
    expect(safe.result.usage.diagnostic_calls).toBeLessThan(off.result.usage.diagnostic_calls);
  }, 120_000);

  it('runs the negative controls, marks them, and the checks catch restamp and lossy', async () => {
    const restamp = await run(control('X-restamp-cache'), 'S4', { index: 1 });
    expect(restamp.stats.tool_calls_served_by_dedup).toBeGreaterThan(0);
    expect(restamp.result.end_to_end_correct).toBe(false);

    const lossy = await run(control('X-lossy-compression'), 'S1');
    expect(lossy.stats.compact_integrity_failures).toBeGreaterThan(0);

    const cutoff = await run(control('X-fingerprint-cutoff'), 'S4', { keep: true });
    const events = fs
      .readFileSync(path.join(cutoff.result.runDir!, ARM_RUN_FILES.events), 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as { kind: string; detail?: string });
    fs.rmSync(cutoff.result.runDir!, { recursive: true, force: true });
    const notes = events.filter((e) => e.kind === 'note').map((e) => e.detail!);
    expect(notes.filter((d) => d.startsWith('control:'))).toHaveLength(2);
    const screening = notes.find((d) => d.startsWith(SCREENING_NOTE_PREFIX))!;
    expect(JSON.parse(screening.slice(SCREENING_NOTE_PREFIX.length))).toEqual(cutoff.stats);
  }, 120_000);

  it('is deterministic on rerun', async () => {
    const c = at({ B: 1, C: 1, D: 1, E: 1, F: 1 }, 'aBCDEF');
    const a = await run(c, 'S4');
    const b = await run(c, 'S4');
    expect(b.stats).toEqual(a.stats);
    expect(claims(b.result)).toEqual(claims(a.result));
    expect(failed(b.result)).toEqual(failed(a.result));
  }, 120_000);
});
