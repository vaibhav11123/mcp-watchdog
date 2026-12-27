/**
 * Candidate-configuration input for the evidence-aware arms: one screening
 * candidate (`CandidateConfig`, factors A-F plus `width`) applied to D5 or D6.
 * Without a candidate the drivers are the campaign's own arms.
 *
 * Every knob lives in the harness around the model or in the evidence layer,
 * never in the tool server, so the task text, the nine tools and the budgets
 * stay the same for every candidate (OD-6):
 *
 * - A `delegation`: the D5/D6 split; D5 rejects `adaptive`.
 * - B `compression`: the model reads `compactObservation(obs, 'safe')` instead
 *   of the full observation; `lossy` is a negative control.
 * - C `dedup`: within one phase, an identical call (tool and canonical
 *   arguments) is served from the earlier result and an identical call still
 *   in flight is coalesced; nothing crosses a phase. `restamp` (negative
 *   control) serves an earlier producer result for the same connection and
 *   producer across phases, `revalidate` included.
 * - D `recovery`: the evidence layer's mode, through `candidateEpisodeOptions`.
 * - E `verification`: `deterministic` re-derives the findings with the
 *   scripted rules once recovery is done, with no model turn, unless a finding
 *   is Contradicted or stays Indeterminate; `model` lets the model re-read and
 *   re-submit. `fingerprint_cutoff` (negative control) is the engine mutant.
 * - F `scheduling`: `critical_path` dispatches a turn's calls longest expected
 *   first (`DEFAULT_CALIBRATION.tool_ms`); `fifo` keeps the model's order.
 * - `width`: at most `width` tool calls in flight per agent.
 *
 * Each run ends with a `note` event `screening:<CandidateRunStats JSON>`;
 * negative controls also note `control:<why unsafe>` at the start of each phase.
 *
 * Importable without the vscode module.
 */

import { evidenceLayerFromHook } from '../diagnosticTools/evidenceSeam';
import type { FleetObservation } from '../evidence';
import { createEvidenceHook } from '../recovery/hook';
import type { CandidateConfig } from '../screening/candidate';
import { compactIntegrity, compactObservation } from '../screening/compression';
import { DEFAULT_CALIBRATION, type CallKind } from '../screening/costModel';
import { levelsKey } from '../screening/design';
import type { ModelPort, ModelTurn, ToolCallRequest } from './agentLoop';
import {
  assigned,
  evidenceAwareFindings,
  evidenceAwareModel,
  pendingRevalidations,
  readTranscript,
} from './evidenceAware';
import { PRODUCER_TOOLS } from './observations';
import type { ArmEpisodeOptions } from './runner';
import { singleAgentDriver } from './scripted';
import type { ArmDriver, ArmPhase, ArmToolSession, ToolCallOutput } from './types';

export interface CandidateRunStats {
  readonly candidate_id: string;
  readonly levels: string;
  readonly model_turns: number;
  readonly children: number;
  readonly tool_calls_issued: number;
  readonly tool_calls_served_by_dedup: number;
  readonly revalidations: number;
  readonly compact_views: number;
  readonly compact_integrity_failures: number;
  readonly deterministic_rederivations: number;
  readonly model_rechecks: number;
  readonly max_in_flight: number;
}

export const SCREENING_NOTE_PREFIX = 'screening:';

type Mutable<T> = { -readonly [K in keyof T]: T[K] };

function emptyStats(c: CandidateConfig): Mutable<CandidateRunStats> {
  return {
    candidate_id: c.id,
    levels: levelsKey(c.levels),
    model_turns: 0,
    children: 0,
    tool_calls_issued: 0,
    tool_calls_served_by_dedup: 0,
    revalidations: 0,
    compact_views: 0,
    compact_integrity_failures: 0,
    deterministic_rederivations: 0,
    model_rechecks: 0,
    max_in_flight: 0,
  };
}

/** Runner options a candidate needs: the D factor and the E control live in the evidence layer. */
export function candidateEpisodeOptions(
  candidate: CandidateConfig,
): Pick<ArmEpisodeOptions, 'evidenceLayer'> {
  return {
    evidenceLayer: () =>
      evidenceLayerFromHook(
        createEvidenceHook(
          candidate.recovery,
          candidate.verification === 'fingerprint_cutoff' ? { mutant: 'fingerprint_cutoff' } : {},
        ),
      ),
  };
}

const canonical = (v: unknown): string =>
  Array.isArray(v)
    ? `[${v.map(canonical).join(',')}]`
    : v !== null && typeof v === 'object'
      ? `{${Object.keys(v)
          .sort()
          .map((k) => `${JSON.stringify(k)}:${canonical((v as Record<string, unknown>)[k])}`)
          .join(',')}}`
      : JSON.stringify(v);

/** Reads whose result within one phase depends only on the call. */
const DEDUP_SAFE: ReadonlySet<string> = new Set(['list_connections', ...PRODUCER_TOOLS]);

const CALL_KIND: Readonly<Record<string, CallKind>> = {
  list_connections: 'list_connections',
  probe_process: 'process',
  inspect_handshake: 'handshake',
  inspect_catalog: 'catalog',
  inspect_access: 'access',
  probe_tool: 'probe',
};

const expectedMs = (name: string) => {
  const kind = CALL_KIND[name];
  return kind ? DEFAULT_CALIBRATION.tool_ms[kind] : 0;
};

/** A turn's calls in dispatch order; never reorders across turns. */
export function scheduleCalls(
  calls: readonly ToolCallRequest[],
  scheduling: CandidateConfig['scheduling'],
): ToolCallRequest[] {
  if (scheduling === 'fifo') return [...calls];
  return calls
    .map((c, i) => ({ c, i }))
    .sort((a, b) => expectedMs(b.c.name) - expectedMs(a.c.name) || a.i - b.i)
    .map((x) => x.c);
}

/** The engine record behind a presented observation: every field the compact view reads. */
function asRecord(o: Record<string, unknown>): FleetObservation {
  const revisions = (o.revisions ?? {}) as Record<string, number | null>;
  return {
    observation_id: o.observation_id,
    connection_id: o.connection_id,
    kind: o.kind,
    server_instance_id:
      typeof o.server_instance_id === 'string'
        ? { status: 'known', value: o.server_instance_id }
        : { status: 'unknown' },
    monotonic_time: { request_ms: o.observed_at_ms },
    dimension_revisions: Object.fromEntries(
      Object.entries(revisions).map(([k, v]) => [
        k,
        v === null ? { status: 'unknown' } : { status: 'known', value: v },
      ]),
    ),
    response_digest: o.response_digest,
    detail: o.facts,
  } as unknown as FleetObservation;
}

function semaphore(width: number, onDepth: (depth: number) => void) {
  let active = 0;
  const waiting: (() => void)[] = [];
  return async <T>(task: () => Promise<T>): Promise<T> => {
    if (active >= width) await new Promise<void>((r) => waiting.push(r));
    active += 1;
    onDepth(active);
    try {
      return await task();
    } finally {
      active -= 1;
      waiting.shift()?.();
    }
  };
}

/**
 * The candidate's harness around one agent's tool session: width (in-flight
 * bound), C (dedup and its control) and B (compact views and their control).
 */
export function candidateSession(
  inner: ArmToolSession,
  candidate: CandidateConfig,
  stats: Mutable<CandidateRunStats>,
  phase: () => ArmPhase,
): ArmToolSession {
  const run = semaphore(Math.max(1, candidate.width), (d) => {
    stats.max_in_flight = Math.max(stats.max_in_flight, d);
  });
  const perPhase = new Map<ArmPhase, Map<string, Promise<ToolCallOutput>>>();
  const inFlightRevalidations = new Map<string, Promise<ToolCallOutput>>();
  const producerResult = new Map<string, Promise<ToolCallOutput>>();
  const producerOf = new Map<string, string>();

  const compress = (out: ToolCallOutput): ToolCallOutput => {
    if (candidate.compression === 'off' || out.is_error) return out;
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(out.text) as Record<string, unknown>;
    } catch {
      return out;
    }
    const o = parsed.observation as Record<string, unknown> | undefined;
    if (!o || typeof o.observation_id !== 'string') return out;
    const record = asRecord(o);
    const view = compactObservation(record, candidate.compression);
    stats.compact_views += 1;
    if (compactIntegrity(record, view).length > 0) stats.compact_integrity_failures += 1;
    return { ...out, text: JSON.stringify({ ...parsed, observation: view }, null, 2) };
  };

  const remember = (name: string, args: Record<string, unknown>, p: Promise<ToolCallOutput>) => {
    if (!PRODUCER_TOOLS.includes(name as never)) return;
    const key = `${name}:${String(args.connection_id)}`;
    producerResult.set(key, p);
    void p.then((out) => {
      try {
        const id = (
          JSON.parse(out.text) as { observation?: { observation_id?: unknown; id?: unknown } }
        ).observation;
        const oid = id?.observation_id ?? id?.id;
        if (typeof oid === 'string') producerOf.set(oid, key);
      } catch {
        // an error result names no observation
      }
    });
  };

  const issue = (name: string, args: Record<string, unknown>): Promise<ToolCallOutput> => {
    const p = run(async () => {
      stats.tool_calls_issued += 1;
      if (name === 'revalidate') stats.revalidations += 1;
      return compress(await inner.call(name, args));
    });
    remember(name, args, p);
    return p;
  };

  return {
    agent_id: inner.agent_id,
    close: () => inner.close(),
    async call(name, args) {
      const key = `${name}:${canonical(args)}`;
      if (candidate.dedup === 'restamp') {
        const target =
          name === 'revalidate' && typeof args.observation_id === 'string'
            ? producerOf.get(args.observation_id)
            : PRODUCER_TOOLS.includes(name as never)
              ? `${name}:${String(args.connection_id)}`
              : undefined;
        const earlier = target === undefined ? undefined : producerResult.get(target);
        if (earlier) {
          stats.tool_calls_served_by_dedup += 1;
          return earlier;
        }
      }
      if (candidate.dedup !== 'off' && name === 'revalidate') {
        const pending = inFlightRevalidations.get(key);
        if (pending) {
          stats.tool_calls_served_by_dedup += 1;
          return pending;
        }
        const p = issue(name, args);
        inFlightRevalidations.set(key, p);
        void p.finally(() => inFlightRevalidations.delete(key));
        return p;
      }
      if (candidate.dedup === 'safe' && DEDUP_SAFE.has(name)) {
        const cache = perPhase.get(phase()) ?? new Map<string, Promise<ToolCallOutput>>();
        perPhase.set(phase(), cache);
        const earlier = cache.get(key);
        if (earlier) {
          stats.tool_calls_served_by_dedup += 1;
          return earlier;
        }
        const p = issue(name, args);
        cache.set(key, p);
        void p.then((out) => {
          if (out.is_error) cache.delete(key);
        });
        return p;
      }
      return issue(name, args);
    },
  };
}

/**
 * The candidate's harness around the model: F (dispatch order within a turn)
 * and E (deterministic re-derivation once final-phase recovery is done).
 */
export function candidateModel(
  inner: ModelPort,
  candidate: CandidateConfig,
  stats: Mutable<CandidateRunStats>,
  connections?: readonly string[],
): ModelPort {
  let seq = 0;
  return {
    model: inner.model,
    async turn(req): Promise<ModelTurn> {
      const t = readTranscript(req.messages);
      const last = [...req.messages].reverse().find((m) => m.role === 'model');
      if (
        t.submitted &&
        last?.role === 'model' &&
        last.tool_calls.some((c) => c.id.startsWith('harness-'))
      )
        return { text: 'Submitted.', tool_calls: [] };
      const mine = assigned(t, connections);
      const plan = t.final && !t.submitted && !t.stopped ? pendingRevalidations(t, mine) : null;
      const recovered = plan !== null && plan.length === 0;
      if (recovered && candidate.verification === 'deterministic' && !t.history!.contradicted) {
        const findings = evidenceAwareFindings(mine, t.views, t.history!.states);
        if (findings.every((f) => f.state === 'Current')) {
          stats.deterministic_rederivations += 1;
          return {
            text: null,
            tool_calls: [
              {
                id: `harness-${++seq}`,
                name: 'submit_finding',
                args: { final: true, findings },
              },
            ],
          };
        }
      }
      stats.model_turns += 1;
      if (recovered) stats.model_rechecks += 1;
      const turn = await inner.turn(req);
      return { ...turn, tool_calls: scheduleCalls(turn.tool_calls, candidate.scheduling) };
    },
  };
}

export interface CandidateDriver extends ArmDriver {
  /** This episode's candidate statistics; `null` for the campaign arm. */
  stats(): CandidateRunStats | null;
}

export interface D5DriverOptions {
  /** Default: the evidence-aware scripted model. */
  readonly model?: ModelPort;
  /** Default: the campaign's D5. */
  readonly candidate?: CandidateConfig;
}

/** D5: one concurrent agent with evidence-aware recovery, optionally under a screening candidate. */
export function d5Driver(opts: D5DriverOptions = {}): CandidateDriver {
  const model = opts.model ?? evidenceAwareModel();
  const candidate = opts.candidate;
  if (!candidate) {
    const campaign = singleAgentDriver({ arm: 'D5', model });
    return { ...campaign, runPhase: (ctx) => campaign.runPhase(ctx), stats: () => null };
  }
  if (candidate.delegation !== 'none')
    throw new Error(`D5 is one agent; candidate ${candidate.id} delegates (A = adaptive)`);
  const stats = emptyStats(candidate);
  let phase: ArmPhase = 'initial';
  const inner = singleAgentDriver({
    arm: 'D5',
    model: candidateModel(model, candidate, stats),
    wrapSession: (s) => candidateSession(s, candidate, stats, () => phase),
  });
  return {
    arm: 'D5',
    label: `${inner.label}; candidate ${candidate.id} (${stats.levels}, width ${candidate.width})`,
    model: inner.model,
    async runPhase(ctx) {
      phase = ctx.phase;
      if (candidate.unsafe)
        ctx.record({ kind: 'note', agent_id: 'agent', detail: `control:${candidate.unsafe}` });
      try {
        await inner.runPhase(ctx);
      } finally {
        if (ctx.phase === 'final')
          ctx.record({
            kind: 'note',
            agent_id: 'agent',
            detail: `${SCREENING_NOTE_PREFIX}${JSON.stringify(stats)}`,
          });
      }
    },
    close: () => inner.close?.() ?? Promise.resolve(),
    stats: () => ({ ...stats }),
  };
}
