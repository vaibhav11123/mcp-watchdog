/**
 * The interface between the evidence engine and the diagnostic tool server
 * (FD-07), as agreed in the FD-07 redline. The tool server owns the tools,
 * their logs, the `fleet-evidence/v1` records (including
 * `dimension_revisions` and preconditions, written once from wire counters
 * for every arm) and how a query is re-run; the engine owns attributed
 * revisions, evidence states and what to re-run. The hook exists for D5 and
 * D6 only.
 *
 * - Every observation the tool server produces goes to `recordObservation`;
 *   a `revalidate` result names the observation it re-ran. The engine treats
 *   the record's stamps as a cross-check: a stamp above its own attribution
 *   means it has not yet been given an event the tool server saw, and the
 *   observation stays Indeterminate until that event is drained.
 * - Controller `process` records (via `fromProcessRecord`) and the wire tap's
 *   notifications, gaps and declared channels go to `recordEvent`, in any
 *   order relative to observations. Lab truth (mutation, fault, snapshot
 *   records) never does.
 * - `submit_finding` calls `recordFinding`.
 * - `inspect_history` stays rendered by the tool server; for D5/D6 it merges
 *   `history({ since_notice })` states and notices into its entries.
 * - Recovery re-runs observations only through the tool server's own
 *   `revalidate`, so every re-run is logged, budgeted and visible to the
 *   oracle.
 *
 * Pure: no I/O, no `vscode`, no runtime dependency.
 */

import type { FleetObservation } from '../evidence';
import type { FindingView, InvalidationNotice, ObservationView } from '../evidenceGraph/types';
import type { EvaluationContext, GraphFinding, RuntimeEvent } from '../evidenceGraph/types';
import type { EvidenceGraphOptions } from '../evidenceGraph/graph';
import { RecoveryEngine } from './engine';
import type { RecoveryMode, RevalidationRequest } from './plan';

export interface HistoryQuery {
  readonly connection_id?: string;
  /** Only notices after this sequence number. */
  readonly since_notice?: number;
}

export interface HistoryEntry {
  readonly observation: FleetObservation;
  readonly view: ObservationView;
}

export interface HistoryView {
  readonly mode: RecoveryMode;
  readonly observations: readonly HistoryEntry[];
  readonly findings: readonly FindingView[];
  readonly notices: readonly InvalidationNotice[];
  readonly plan: readonly RevalidationRequest[];
}

export interface FleetEvidenceHook {
  readonly mode: RecoveryMode;
  recordEvent(event: RuntimeEvent): InvalidationNotice[];
  recordObservation(observation: FleetObservation, revalidates?: string): InvalidationNotice[];
  recordFinding(finding: GraphFinding): FindingView;
  /** Phase barrier B1 sets `stale_before_ms`; production-like runs set it explicitly. */
  setEvaluationContext(context: EvaluationContext): InvalidationNotice[];
  history(query?: HistoryQuery): HistoryView;
  revalidationPlan(): RevalidationRequest[];
}

export function createEvidenceHook(
  mode: RecoveryMode,
  options: EvidenceGraphOptions = {},
): FleetEvidenceHook & { readonly engine: RecoveryEngine } {
  const engine = new RecoveryEngine(mode, options);
  const graph = engine.graph;
  return {
    mode,
    engine,
    recordEvent: (event) => graph.ingest({ type: 'event', event }),
    recordObservation: (observation, revalidates) =>
      revalidates === undefined
        ? graph.ingest({ type: 'observation', observation })
        : engine.accept({ observation_id: revalidates, reasons: [], findings: [] }, observation),
    recordFinding: (finding) => {
      graph.ingest({ type: 'finding', finding });
      return graph.findingState(finding.finding_id)!;
    },
    setEvaluationContext: (context) => graph.ingest({ type: 'context', context }),
    history: (query = {}) => {
      const observations = graph
        .observations()
        .filter((o) => query.connection_id === undefined || o.connection_id === query.connection_id)
        .sort(
          (a, b) =>
            a.monotonic_time.request_ms - b.monotonic_time.request_ms ||
            (a.observation_id < b.observation_id ? -1 : 1),
        )
        .map((observation) => ({
          observation,
          view: graph.observationState(observation.observation_id)!,
        }));
      const findings = graph
        .findings()
        .filter(
          (f) =>
            query.connection_id === undefined || f.connection_ids.includes(query.connection_id),
        )
        .map((f) => graph.findingState(f.finding_id)!);
      const notices = graph.notices.filter(
        (n) => query.since_notice === undefined || n.seq > query.since_notice,
      );
      return { mode, observations, findings, notices, plan: engine.plan() };
    },
    revalidationPlan: () => engine.plan(),
  };
}
