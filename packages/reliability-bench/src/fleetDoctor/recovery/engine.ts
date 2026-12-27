/**
 * Selective revalidation (FD-12; signed protocol `invalidation`, E3).
 *
 * The loop: an observed runtime event updates the evidence graph, which marks
 * dependent observations and the current-state findings that rely on them
 * (steps 1-5). `recover` queues only the observations those findings need
 * (step 6), collects fresh observations through the revalidator (step 7) and
 * lets the graph re-derive the affected findings from their verifying traces
 * (step 8): a refreshed observation whose digest equals the one the claim was
 * derived from returns the finding to Current without new investigation
 * (early cutoff); a changed one goes to the claim checker. Step 9, the
 * independent oracle, is not part of the engine.
 *
 * Pure: no I/O, no `vscode`, no runtime dependency.
 */

import type { FleetObservation } from '../evidence';
import { EvidenceGraph, type GraphInput } from '../evidenceGraph/graph';
import type { GraphOptions } from '../evidenceGraph/state';
import type { InvalidationNotice } from '../evidenceGraph/types';
import { plan, type RecoveryMode, type RevalidationRequest } from './plan';

/** Re-runs the query behind an observation; `null` when it cannot. */
export interface Revalidator {
  revalidate(observationId: string): FleetObservation | null;
}

export interface AsyncRevalidator {
  revalidate(observationId: string): Promise<FleetObservation | null>;
}

export interface RecoveryStats {
  rounds: number;
  /** Fresh observations collected. */
  revalidations: number;
  /** Re-runs whose digest equalled the observation the claim was derived from. */
  early_cutoffs: number;
  /** Requests the revalidator could not serve. */
  unserved: number;
}

export interface RecoveryOptions {
  /** Upper bound on plan-execute rounds; a quiescent system needs one or two. */
  readonly maxRounds?: number;
}

export class RecoveryEngine {
  readonly graph: EvidenceGraph;
  readonly mode: RecoveryMode;
  readonly stats: RecoveryStats = { rounds: 0, revalidations: 0, early_cutoffs: 0, unserved: 0 };

  constructor(mode: RecoveryMode, options: Partial<GraphOptions> = {}) {
    this.mode = mode;
    this.graph = new EvidenceGraph(options);
  }

  ingest(input: GraphInput): InvalidationNotice[] {
    return this.graph.ingest(input);
  }

  plan(): RevalidationRequest[] {
    return plan(this.graph, this.mode);
  }

  /** Records a fresh observation that re-ran `request`, and counts the work. */
  accept(request: RevalidationRequest, fresh: FleetObservation | null): InvalidationNotice[] {
    if (!fresh) {
      this.stats.unserved += 1;
      return [];
    }
    this.stats.revalidations += 1;
    if (fresh.response_digest === this.rootDigest(request.observation_id)) {
      this.stats.early_cutoffs += 1;
    }
    return this.graph.ingest({
      type: 'observation',
      observation: fresh,
      revalidates: request.observation_id,
    });
  }

  recover(revalidator: Revalidator, options: RecoveryOptions = {}): InvalidationNotice[] {
    const notices: InvalidationNotice[] = [];
    for (let round = 0; round < (options.maxRounds ?? 4); round += 1) {
      const requests = this.plan();
      if (requests.length === 0) break;
      this.stats.rounds += 1;
      for (const r of requests)
        notices.push(...this.accept(r, revalidator.revalidate(r.observation_id)));
    }
    return notices;
  }

  async recoverAsync(
    revalidator: AsyncRevalidator,
    options: RecoveryOptions = {},
  ): Promise<InvalidationNotice[]> {
    const notices: InvalidationNotice[] = [];
    for (let round = 0; round < (options.maxRounds ?? 4); round += 1) {
      const requests = this.plan();
      if (requests.length === 0) break;
      this.stats.rounds += 1;
      for (const r of requests) {
        notices.push(...this.accept(r, await revalidator.revalidate(r.observation_id)));
      }
    }
    return notices;
  }

  private rootDigest(id: string): string | undefined {
    let current = id;
    const seen = new Set<string>();
    for (;;) {
      const prev = this.graph.revalidated(current);
      if (prev === null || seen.has(prev)) break;
      seen.add(prev);
      current = prev;
    }
    return this.graph.observation(current)?.response_digest;
  }
}
