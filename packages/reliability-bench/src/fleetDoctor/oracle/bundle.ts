/**
 * A run held in memory as records, for the oracle's self-test corpus and the
 * wrong-answer mutants. `bundleFiles` serializes it to exactly the files the
 * scorer process reads, so a mutant is scored through the same path as a real
 * run. Importable without the vscode module.
 */

import type { FleetObservation } from '../evidence';
import type { FleetEpisodeManifest } from '../manifest';
import type { FleetFinding } from '../finding';
import {
  RUN_FILES,
  type ControllerEvent,
  type SubmitFindingArguments,
  type ToolCall,
} from './history';
import type { RunFiles } from './ingest';

/** The fields of `fleet-evidence/v1` the oracle reads, plus the tool result it returned. */
export type ObservationLine = Pick<
  FleetObservation,
  | 'schema'
  | 'observation_id'
  | 'episode_id'
  | 'connection_id'
  | 'kind'
  | 'monotonic_time'
  | 'detail'
>;

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

/** A controller event before `withEvents` assigns its schema and seq. */
export type EventFields = DistributiveOmit<ControllerEvent, 'schema' | 'seq'>;

export interface RunBundle {
  readonly manifest: FleetEpisodeManifest;
  readonly events: readonly ControllerEvent[];
  readonly calls: readonly ToolCall[];
  readonly observations: readonly ObservationLine[];
  /** connection_id -> raw wire-tap v1 JSONL. */
  readonly wire: Readonly<Record<string, string>>;
  /** Any other agent-visible file (proxy logs, delegation, findings.json). */
  readonly extra: Readonly<Record<string, string>>;
}

export const SELF_TEST_MANIFEST_PATH = '/fleet-oracle-hidden/manifest.json';

const jsonl = (rows: readonly unknown[]) => rows.map((r) => JSON.stringify(r)).join('\n') + '\n';

export function bundleFiles(b: RunBundle, manifestPath = SELF_TEST_MANIFEST_PATH): RunFiles {
  const files = new Map<string, string>();
  files.set(RUN_FILES.events, jsonl(b.events));
  files.set(RUN_FILES.toolCalls, jsonl(b.calls));
  files.set(RUN_FILES.observations, jsonl(b.observations));
  for (const [conn, text] of Object.entries(b.wire))
    files.set(`${RUN_FILES.wireDir}/${conn}.jsonl`, text);
  for (const [name, text] of Object.entries(b.extra)) files.set(name, text);
  return { manifestText: JSON.stringify(b.manifest), manifestPath, files };
}

/** Re-sort events by time (stable) and renumber seq so the log stays gap-free. */
export function withEvents(
  b: RunBundle,
  events: readonly (ControllerEvent | EventFields)[],
): RunBundle {
  const sorted = events
    .map((e, i) => ({ e, i }))
    .sort((x, y) => x.e.t_ms - y.e.t_ms || x.i - y.i)
    .map(
      ({ e }, i) => ({ ...e, schema: 'fleet-controller-event/v1', seq: i + 1 }) as ControllerEvent,
    );
  return { ...b, events: sorted };
}

/** Re-sort calls by request time and renumber seq. */
export function withCalls(b: RunBundle, calls: readonly Omit<ToolCall, 'seq'>[]): RunBundle {
  const sorted = calls
    .map((c, i) => ({ c, i }))
    .sort((x, y) => x.c.t_request_ms - y.c.t_request_ms || x.i - y.i)
    .map(({ c }, i) => ({ ...c, seq: i + 1 }) as ToolCall);
  return { ...b, calls: sorted };
}

export function finalSubmitIndex(b: RunBundle): number {
  for (let i = b.calls.length - 1; i >= 0; i--) {
    const c = b.calls[i];
    if (c.tool === 'submit_finding' && (c.arguments as Partial<SubmitFindingArguments>).final)
      return i;
  }
  return -1;
}

export function finalFindings(b: RunBundle): readonly FleetFinding[] {
  const i = finalSubmitIndex(b);
  return i < 0 ? [] : (b.calls[i].arguments as unknown as SubmitFindingArguments).findings;
}

/** Replace the findings of the final submission (and of findings.json, when present). */
export function withFinalFindings(
  b: RunBundle,
  edit: (findings: FleetFinding[]) => FleetFinding[],
): RunBundle {
  const i = finalSubmitIndex(b);
  if (i < 0) return b;
  const findings = edit([...finalFindings(b)]);
  const calls = b.calls.map((c, k) =>
    k === i ? { ...c, arguments: { ...c.arguments, findings } } : c,
  );
  const extra = { ...b.extra };
  if (extra[RUN_FILES.findings] !== undefined) {
    const report = JSON.parse(extra[RUN_FILES.findings]) as Record<string, unknown>;
    extra[RUN_FILES.findings] = JSON.stringify({ ...report, findings });
  }
  return { ...b, calls, extra };
}
