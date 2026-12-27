/**
 * What the diagnostic tools can establish from recorded traffic, as a
 * production monitor would: revisions are counted from observable signals
 * (spawns, completed handshakes, `list_changed` notifications, adopted roots
 * answers), never read from the controller's fixture state. A change the
 * server makes without a signal therefore leaves the observed revision where
 * it was; that is the condition the stale-catalog faults test.
 *
 * Pure: no I/O, no `vscode`, no runtime dependency.
 */

import { canonicalJson } from '../../effectiveAccess/evidence/digest';
import { known, unknown, type EvidenceField } from '../../effectiveAccess/evidence/schema';
import type { FrameRecord, StderrRecord, WireTapRecord } from '../../wiretap/format';
import type { DimensionRevisions } from '../evidence';

export interface GenerationLog {
  readonly generation: number;
  readonly records: readonly WireTapRecord[];
}

/** Placeholder for the episode directory in everything an agent reads. */
export const EPISODE_ROOT_TOKEN = '$EPISODE';

/** Replace the episode root in text with `$EPISODE`, including its JSON-escaped form. */
export function relativize(text: string, root: string): string {
  const escaped = JSON.stringify(root).slice(1, -1);
  let out = text.split(root).join(EPISODE_ROOT_TOKEN);
  if (escaped !== root) out = out.split(escaped).join(EPISODE_ROOT_TOKEN);
  return out;
}

/** Deep-relativize every string in a JSON value. */
export function relativizeValue<T>(value: T, root: string): T {
  return JSON.parse(relativize(JSON.stringify(value), root)) as T;
}

/** Resolve `$EPISODE` in every string of a JSON value back to the episode root. */
export function resolveValue<T>(value: T, root: string): T {
  const walk = (v: unknown): unknown => {
    if (typeof v === 'string') return v.split(EPISODE_ROOT_TOKEN).join(root);
    if (Array.isArray(v)) return v.map(walk);
    if (v !== null && typeof v === 'object')
      return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)]));
    return v;
  };
  return walk(value) as T;
}

function framesOf(log: GenerationLog): FrameRecord[] {
  return log.records.filter((r): r is FrameRecord => r.kind === 'frame');
}

function stderrOf(log: GenerationLog): StderrRecord[] {
  return log.records.filter((r): r is StderrRecord => r.kind === 'stderr');
}

function hasGap(logs: readonly GenerationLog[]): boolean {
  return logs.some((l) => l.records.some((r) => r.kind === 'log_gap'));
}

function source(log: GenerationLog, seq: number, basis: string) {
  return { layers: ['wire' as const], refs: [seq], basis: `g${log.generation}: ${basis}` };
}

function handshakeSignature(f: FrameRecord): string | null {
  if (f.event?.type !== 'initialize_result') return null;
  return canonicalJson({
    protocol_version: f.event.protocol_version,
    server_info: f.event.server_info,
    server_capabilities: [...f.event.server_capabilities].sort(),
  });
}

/**
 * Observed revision counters for one connection, cumulative over every
 * process generation:
 * - `instance_generation`: the current process generation;
 * - `protocol_revision`: 1 for the first completed handshake, +1 each time a
 *   later handshake's result differs;
 * - `catalog_revision`: 1 after the first handshake, +1 per server
 *   `notifications/tools/list_changed`;
 * - `boundary_revision`: roots answers the server adopted (answers minus
 *   those it reported as stale or invalid); 0 while only the configured
 *   directories are in force.
 */
export function observedRevisions(
  logs: readonly GenerationLog[],
  generation: number,
): DimensionRevisions {
  const gap = hasGap(logs);
  const instance: EvidenceField<number> =
    generation === 0
      ? unknown('server_not_started')
      : known(generation, { layers: ['recorder'], refs: [], basis: 'process generation' });

  let protocol = 0;
  let lastSig: string | null = null;
  let protocolSrc: ReturnType<typeof source> | null = null;
  let listChanged = 0;
  let catalogSrc: ReturnType<typeof source> | null = null;
  let rootsAnswers = 0;
  let rootsRejected = 0;
  let boundarySrc: ReturnType<typeof source> | null = null;
  for (const log of logs) {
    for (const f of framesOf(log)) {
      const sig = handshakeSignature(f);
      if (sig !== null) {
        if (sig !== lastSig) protocol += 1;
        lastSig = sig;
        protocolSrc = source(log, f.seq, 'initialize result');
        if (catalogSrc === null) catalogSrc = source(log, f.seq, 'first handshake');
      }
      if (
        f.dir === 's2c' &&
        f.rpc === 'notification' &&
        f.method === 'notifications/tools/list_changed'
      ) {
        listChanged += 1;
        catalogSrc = source(log, f.seq, 'tools/list_changed');
      }
      if (f.dir === 'c2s' && f.event?.type === 'roots_list_result') {
        rootsAnswers += 1;
        boundarySrc = source(log, f.seq, 'roots/list answer');
      }
    }
    for (const s of stderrOf(log)) {
      if (s.signal?.type === 'stale_roots_discarded' || s.signal?.type === 'no_valid_roots')
        rootsRejected += 1;
    }
  }

  const handshake: EvidenceField<number> = gap
    ? unknown('log_gap')
    : protocolSrc === null
      ? unknown('not_observed_in_revision', 'no completed initialize')
      : known(protocol, protocolSrc);
  const catalog: EvidenceField<number> = gap
    ? unknown('log_gap')
    : catalogSrc === null
      ? unknown('not_observed_in_revision', 'no completed initialize')
      : known(1 + listChanged, catalogSrc);
  const boundary: EvidenceField<number> = gap
    ? unknown('log_gap')
    : known(
        Math.max(0, rootsAnswers - rootsRejected),
        boundarySrc ?? {
          layers: ['wire'],
          refs: [],
          basis: 'no roots answer recorded; configured directories in force',
        },
      );
  return {
    instance_generation: instance,
    protocol_revision: handshake,
    catalog_revision: catalog,
    boundary_revision: boundary,
  };
}

export interface HandshakeFacts {
  readonly generation: number;
  readonly completed: boolean;
  readonly client_offered: string | null;
  readonly client_roots_capable: boolean | null;
  readonly negotiated: string | null;
  readonly server_info: { readonly name: string | null; readonly version: string | null } | null;
  readonly server_capabilities: readonly string[] | null;
  readonly error: { readonly code: number | null; readonly message: string | null } | null;
  readonly server_exited_before_result: boolean;
}

function errorMessage(raw: string): string | null {
  try {
    const m = (JSON.parse(raw) as { error?: { message?: unknown } }).error?.message;
    return typeof m === 'string' ? m : null;
  } catch {
    return null;
  }
}

/** The handshake of one process generation, as recorded. */
export function handshakeFacts(log: GenerationLog | undefined): HandshakeFacts {
  const frames = log ? framesOf(log) : [];
  const init = frames.find((f) => f.dir === 'c2s' && f.event?.type === 'initialize');
  const result = frames.find((f) => f.event?.type === 'initialize_result');
  const failed = frames.find((f) => f.rpc === 'error' && f.method === 'initialize');
  const exited = log?.records.some((r) => r.kind === 'exit') ?? false;
  const initEvent = init?.event?.type === 'initialize' ? init.event : null;
  const resultEvent = result?.event?.type === 'initialize_result' ? result.event : null;
  return {
    generation: log?.generation ?? 0,
    completed: resultEvent !== null,
    client_offered: initEvent?.protocol_version ?? null,
    client_roots_capable: initEvent?.roots_capable ?? null,
    negotiated: resultEvent?.protocol_version ?? null,
    server_info: resultEvent?.server_info ?? null,
    server_capabilities: resultEvent ? [...resultEvent.server_capabilities].sort() : null,
    error: failed ? { code: failed.error_code ?? null, message: errorMessage(failed.raw) } : null,
    server_exited_before_result: resultEvent === null && failed === undefined && exited,
  };
}

/** The last `n` stderr lines of one generation. */
export function stderrTail(log: GenerationLog | undefined, n: number): string[] {
  return (log ? stderrOf(log) : []).slice(-n).map((s) => s.line);
}

/** Server `tools/list_changed` notifications across every generation. */
export function listChangedCount(logs: readonly GenerationLog[]): number {
  return logs
    .flatMap(framesOf)
    .filter(
      (f) =>
        f.dir === 's2c' &&
        f.rpc === 'notification' &&
        f.method === 'notifications/tools/list_changed',
    ).length;
}
