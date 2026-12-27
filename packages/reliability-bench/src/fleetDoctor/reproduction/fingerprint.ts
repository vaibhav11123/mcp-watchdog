/**
 * FD-G02 fingerprint of one episode run: what must reproduce from the seed.
 *
 * - schedule: per connection, the ordered controller history (process, fault,
 *   mutation and snapshot records), each tagged with the barrier phase it fell in;
 * - injections: per connection, the fixture's own record of what it injected;
 * - verdict: the oracle's realized truth and predicate outcomes.
 *
 * Wall-clock times, PIDs and per-file `seq` are left out: they differ between
 * runs by design and the oracle scores phases, not milliseconds. Exit codes are
 * kept only when they are the manifest's scheduled F1 code; a controller stop
 * ends a process with a platform-specific code or signal.
 *
 * Importable without the vscode module.
 */

import path from 'node:path';
import { canonicalJson, sha256Hex } from '../../effectiveAccess/evidence/digest';
import type { FleetEpisodeManifest } from '../manifest';
import type { ConnectionSnapshot, ControllerEvent, OracleVerdict } from '../oracle/history';
import type { Barrier, Dimension, FaultId } from '../vocabulary';

export const REPRODUCTION_SCHEMA = 'fleet-reproduction/v1' as const;

/** The barrier most recently passed when a record was written. */
export type Phase = 'start' | Barrier;

export type EpisodeEntry =
  | {
      readonly kind: 'episode_start';
      readonly episode_id: string;
      readonly manifest_digest: string;
    }
  | { readonly kind: 'barrier'; readonly barrier: Barrier }
  | { readonly kind: 'budget_stop'; readonly at: Phase; readonly reason: string }
  | { readonly kind: 'episode_end' };

export type ConnectionEntry =
  | {
      readonly kind: 'process';
      readonly at: Phase;
      readonly event: 'spawned' | 'spawn_failed' | 'exited';
      readonly server_instance_id: string;
      /** Only the manifest's scheduled F1 exit code; null otherwise. */
      readonly scheduled_exit_code: number | null;
    }
  | {
      readonly kind: 'fault';
      readonly at: Phase;
      readonly fault_id: FaultId;
      readonly transition: 'fired' | 'cleared';
    }
  | {
      readonly kind: 'mutation';
      readonly at: Phase;
      readonly event_id: string;
      readonly dimension: Dimension;
    }
  | { readonly kind: 'snapshot'; readonly at: Barrier; readonly state: ConnectionSnapshot };

export interface ScheduleFingerprint {
  readonly episode: readonly EpisodeEntry[];
  readonly connections: Readonly<Record<string, readonly ConnectionEntry[]>>;
}

export type InjectionRecord = Readonly<Record<string, unknown>>;

export interface VerdictFingerprint {
  readonly status: OracleVerdict['status'];
  readonly fail_closed: readonly string[];
  readonly incidents: readonly {
    readonly incident_id: string;
    readonly root_cause_id: string;
    readonly claim_kind: string;
    readonly connection_ids: readonly string[];
    readonly holds_at_b2: boolean;
    readonly diagnosable: boolean;
    readonly witness: readonly { readonly source: string; readonly note: string }[];
  }[];
  readonly healthy_at_b2: readonly string[];
  readonly predicates: Readonly<Record<string, boolean>>;
  readonly report: { readonly final: boolean; readonly findings: number } | null;
  readonly end_to_end_correct: boolean | null;
}

export interface RunFingerprint {
  readonly schema: typeof REPRODUCTION_SCHEMA;
  readonly episode_id: string;
  readonly seed: number;
  readonly manifest_digest: string;
  readonly schedule: ScheduleFingerprint;
  readonly injections: Readonly<Record<string, readonly InjectionRecord[]>>;
  /** Null when the run was not scored (recorder off). */
  readonly verdict: VerdictFingerprint | null;
  readonly digests: {
    readonly schedule: string;
    readonly injections: string;
    readonly verdict: string | null;
  };
}

export function digestOf(value: unknown): string {
  return sha256Hex(canonicalJson(value));
}

function scheduledExitCodes(manifest: FleetEpisodeManifest): Map<string, number> {
  const codes = new Map<string, number>();
  for (const f of manifest.initial_faults)
    if (f.fault_id === 'F1') codes.set(f.connection_id, f.exit_code);
  return codes;
}

export function scheduleFingerprint(
  manifest: FleetEpisodeManifest,
  events: readonly ControllerEvent[],
): ScheduleFingerprint {
  const exitCodes = scheduledExitCodes(manifest);
  const episode: EpisodeEntry[] = [];
  const connections: Record<string, ConnectionEntry[]> = {};
  for (const c of manifest.connections_spec) connections[c.connection_id] = [];
  const push = (cid: string, entry: ConnectionEntry) => (connections[cid] ??= []).push(entry);
  let at: Phase = 'start';
  for (const e of [...events].sort((a, b) => a.seq - b.seq)) {
    switch (e.kind) {
      case 'episode_start':
        episode.push({
          kind: 'episode_start',
          episode_id: e.episode_id,
          manifest_digest: e.manifest_digest,
        });
        break;
      case 'barrier':
        at = e.barrier;
        episode.push({ kind: 'barrier', barrier: e.barrier });
        break;
      case 'budget_stop':
        episode.push({ kind: 'budget_stop', at, reason: e.reason });
        break;
      case 'episode_end':
        episode.push({ kind: 'episode_end' });
        break;
      case 'mutation':
        push(e.connection_id, {
          kind: 'mutation',
          at,
          event_id: e.event_id,
          dimension: e.dimension,
        });
        break;
      case 'fault':
        push(e.connection_id, { kind: 'fault', at, fault_id: e.fault_id, transition: e.phase });
        break;
      case 'process': {
        const scheduled =
          e.event === 'exited' &&
          e.signal === null &&
          e.exit_code !== null &&
          e.exit_code === exitCodes.get(e.connection_id);
        push(e.connection_id, {
          kind: 'process',
          at,
          event: e.event,
          server_instance_id: e.server_instance_id,
          scheduled_exit_code: scheduled ? e.exit_code : null,
        });
        break;
      }
      case 'snapshot':
        push(e.connection_id, { kind: 'snapshot', at: e.barrier, state: e.state });
        break;
    }
  }
  return { episode, connections };
}

/**
 * Fixture records (`control/fixture.jsonl`) without `seq` and `pid`, with
 * adopted roots relative to the episode root.
 */
export function injectionFingerprint(
  episodeRoot: string,
  fixtureEvents: Readonly<Record<string, readonly Record<string, unknown>[]>>,
): Record<string, InjectionRecord[]> {
  const out: Record<string, InjectionRecord[]> = {};
  for (const cid of Object.keys(fixtureEvents).sort()) {
    out[cid] = fixtureEvents[cid].map((raw) => {
      const event: Record<string, unknown> = { ...raw };
      delete event.seq;
      delete event.pid;
      if (Array.isArray(event.roots))
        event.roots = (event.roots as string[]).map((p) =>
          path.relative(episodeRoot, p).split(path.sep).join('/'),
        );
      return event;
    });
  }
  return out;
}

export function verdictFingerprint(v: OracleVerdict): VerdictFingerprint {
  return {
    status: v.status,
    fail_closed: v.fail_closed.map((p) => p.id),
    incidents: (v.truth?.incidents ?? []).map((i) => ({
      incident_id: i.incident_id,
      root_cause_id: i.root_cause_id,
      claim_kind: i.claim_kind,
      connection_ids: [...i.connection_ids],
      holds_at_b2: i.holds_at_b2,
      diagnosable: i.diagnosable,
      witness: i.witness.map((w) => ({ source: w.source, note: w.note })),
    })),
    healthy_at_b2: [...(v.truth?.healthy_at_b2 ?? [])].sort(),
    predicates: Object.fromEntries(v.predicates.map((p) => [p.id, p.pass])),
    report: v.report ? { final: v.report.final, findings: v.report.findings } : null,
    end_to_end_correct: v.metrics?.end_to_end_correct ?? null,
  };
}

export function runFingerprint(input: {
  manifest: FleetEpisodeManifest;
  episodeRoot: string;
  events: readonly ControllerEvent[];
  fixtureEvents: Readonly<Record<string, readonly Record<string, unknown>[]>>;
  verdict: OracleVerdict | null;
}): RunFingerprint {
  const schedule = scheduleFingerprint(input.manifest, input.events);
  const injections = injectionFingerprint(input.episodeRoot, input.fixtureEvents);
  const verdict = input.verdict ? verdictFingerprint(input.verdict) : null;
  return {
    schema: REPRODUCTION_SCHEMA,
    episode_id: input.manifest.episode_id,
    seed: input.manifest.seed,
    manifest_digest: input.manifest.manifest_digest,
    schedule,
    injections,
    verdict,
    digests: {
      schedule: digestOf(schedule),
      injections: digestOf(injections),
      verdict: verdict ? digestOf(verdict) : null,
    },
  };
}

export type FingerprintPart = 'manifest' | 'schedule' | 'injections' | 'verdict';

export interface FingerprintDifference {
  readonly part: FingerprintPart;
  /** The field that diverged, e.g. `schedule.connections.c07[2].state.access.effective[0]`. */
  readonly path: string;
  /** Value in the reference fingerprint; `undefined` when the field is absent there. */
  readonly expected: unknown;
  readonly actual: unknown;
}

/** Differences listed per part at most; the first one is where the runs diverged. */
export const MAX_DIFFERENCES_PER_PART = 10;

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function diffValues(
  part: FingerprintPart,
  expected: unknown,
  actual: unknown,
  at: string,
  out: FingerprintDifference[],
): void {
  if (out.length >= MAX_DIFFERENCES_PER_PART) return;
  if (Array.isArray(expected) && Array.isArray(actual)) {
    const n = Math.max(expected.length, actual.length);
    for (let i = 0; i < n; i++) diffValues(part, expected[i], actual[i], `${at}[${i}]`, out);
    return;
  }
  if (isRecord(expected) && isRecord(actual)) {
    const keys = [...new Set([...Object.keys(expected), ...Object.keys(actual)])].sort();
    for (const k of keys) diffValues(part, expected[k], actual[k], `${at}.${k}`, out);
    return;
  }
  if (expected === undefined && actual === undefined) return;
  if (
    expected === undefined ||
    actual === undefined ||
    canonicalJson(expected) !== canonicalJson(actual)
  )
    out.push({ part, path: at, expected, actual });
}

/**
 * Field-level differences between a reference fingerprint and a replay.
 * `parts` limits the comparison, e.g. to schedule and injections when one side
 * ran with the recorder off.
 */
export function compareFingerprints(
  expected: RunFingerprint,
  actual: RunFingerprint,
  parts: readonly FingerprintPart[] = ['manifest', 'schedule', 'injections', 'verdict'],
): FingerprintDifference[] {
  const out: FingerprintDifference[] = [];
  const check = (part: FingerprintPart, a: unknown, b: unknown, at: string) => {
    if (!parts.includes(part)) return;
    const found: FingerprintDifference[] = [];
    diffValues(part, a, b, at, found);
    out.push(...found);
  };
  check('manifest', expected.manifest_digest, actual.manifest_digest, 'manifest_digest');
  check('schedule', expected.schedule, actual.schedule, 'schedule');
  check('injections', expected.injections, actual.injections, 'injections');
  check('verdict', expected.verdict, actual.verdict, 'verdict');
  return out;
}

/** One line per difference, for test failures and the CLI. */
export function formatDifferences(
  episodeId: string,
  diffs: readonly FingerprintDifference[],
): string {
  const show = (v: unknown) => (v === undefined ? '(absent)' : JSON.stringify(v));
  return diffs
    .map((d) => `${episodeId} ${d.path}: expected ${show(d.expected)}, got ${show(d.actual)}`)
    .join('\n');
}
