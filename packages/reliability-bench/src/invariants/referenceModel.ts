/**
 * Workstream B1: Independent Reference State Machine & 6 Catalog/Lifecycle Invariants.
 *
 * State alphabet:
 *   connect → list_start → mutate → notify → list_response → reconnect → cancel → shutdown
 *
 * Checked independently of Watchdog's guard implementation so every invariant has:
 *   1. A minimal failing schedule against a naive control
 *   2. A passing run under Watchdog Guard
 *   3. A single-condition mutation test proving removing that guard check breaks the invariant
 */

export type ReferenceInvariantId =
  | 'INV-1_no_stale_generation_overwrite'
  | 'INV-2_no_obsolete_epoch_commit'
  | 'INV-3_no_removed_tool_resurrection'
  | 'INV-4_no_partial_or_cancelled_commit'
  | 'INV-5_stable_catalog_preserved'
  | 'INV-6_clean_shutdown_no_leaks';

export const ALL_REFERENCE_INVARIANTS: readonly ReferenceInvariantId[] = [
  'INV-1_no_stale_generation_overwrite',
  'INV-2_no_obsolete_epoch_commit',
  'INV-3_no_removed_tool_resurrection',
  'INV-4_no_partial_or_cancelled_commit',
  'INV-5_stable_catalog_preserved',
  'INV-6_clean_shutdown_no_leaks',
];

export type ReferenceModelOp =
  | { kind: 'connect'; handleId?: string }
  | { kind: 'list_start'; reqId: string }
  | { kind: 'mutate'; add?: string[]; remove?: string[] }
  | { kind: 'notify' }
  | {
      kind: 'list_response';
      reqId: string;
      /** Caller-observed commit snapshot; defaults to snapshot taken at list_start. */
      commitTools?: string[];
      partial?: boolean;
      /** Simulate a guard rejecting instead of committing this response. */
      committedByHost: boolean;
    }
  | { kind: 'reconnect'; newHandleId?: string; closedOldHandle?: boolean }
  | { kind: 'cancel'; reqId: string; partialCommitTools?: string[]; committedByHost?: boolean }
  | { kind: 'shutdown'; closedHandles?: string[]; leakedPids?: number[] };

export interface InvariantViolation {
  invariant: ReferenceInvariantId;
  stepIndex: number;
  detail: string;
}

export interface ReferenceTraceReport {
  ok: boolean;
  violations: InvariantViolation[];
  finalServerCatalog: string[];
  finalCommittedCatalog: string[];
  committedVersion: number;
  currentEpoch: number;
  openHandles: string[];
  leakedPids: number[];
}

interface PendingReq {
  reqId: string;
  epoch: number;
  serverVersionAtStart: number;
  clientGenAtStart: number;
  snapshotAtStart: string[];
  cancelled: boolean;
}

/**
 * Independent reference oracle for MCP catalog & lifecycle state transitions.
 * Validates arbitrary operation traces without touching Watchdog guard internals.
 */
export function evaluateReferenceModelTrace(
  ops: readonly ReferenceModelOp[],
): ReferenceTraceReport {
  let connected = false;
  let epoch = 0;
  let serverVersion = 0;
  let clientNotifyGen = 0;
  const serverCatalog = new Set<string>(['alpha', 'beta']);
  const removedAtVersion = new Map<string, number>();

  let hasCommitted = false;
  let committedVersion = -1;
  let committedClientGen = -1;
  let committedCatalog: string[] = [];

  const pending = new Map<string, PendingReq>();
  const openHandles = new Set<string>();
  const leakedPids = new Set<number>();
  const violations: InvariantViolation[] = [];

  const fail = (invariant: ReferenceInvariantId, stepIndex: number, detail: string): void => {
    violations.push({ invariant, stepIndex, detail });
  };

  ops.forEach((op, stepIndex) => {
    switch (op.kind) {
      case 'connect': {
        connected = true;
        epoch += 1;
        openHandles.add(op.handleId ?? `conn-${epoch}`);
        break;
      }
      case 'list_start': {
        if (!connected) break;
        pending.set(op.reqId, {
          reqId: op.reqId,
          epoch,
          serverVersionAtStart: serverVersion,
          clientGenAtStart: clientNotifyGen,
          snapshotAtStart: [...serverCatalog].sort(),
          cancelled: false,
        });
        break;
      }
      case 'mutate': {
        let changed = false;
        for (const t of op.add ?? []) {
          if (!serverCatalog.has(t)) {
            serverCatalog.add(t);
            removedAtVersion.delete(t);
            changed = true;
          }
        }
        for (const t of op.remove ?? []) {
          if (serverCatalog.delete(t)) {
            changed = true;
          }
        }
        if (changed) {
          serverVersion += 1;
          for (const t of op.remove ?? []) {
            if (!serverCatalog.has(t)) removedAtVersion.set(t, serverVersion);
          }
        }
        break;
      }
      case 'notify': {
        if (connected) {
          clientNotifyGen = Math.max(clientNotifyGen + 1, serverVersion);
        }
        break;
      }
      case 'reconnect': {
        connected = true;
        epoch += 1;
        if (op.closedOldHandle) {
          for (const h of [...openHandles]) openHandles.delete(h);
        }
        openHandles.add(op.newHandleId ?? `conn-${epoch}`);
        break;
      }
      case 'cancel': {
        const req = pending.get(op.reqId);
        if (!req) break;
        req.cancelled = true;
        pending.delete(op.reqId);
        if (op.committedByHost) {
          const committed = [...(op.partialCommitTools ?? req.snapshotAtStart.slice(0, 1))].sort();
          committedCatalog = committed;
          hasCommitted = true;
          fail(
            'INV-4_no_partial_or_cancelled_commit',
            stepIndex,
            `cancelled request ${req.reqId} committed partial catalog [${committed.join(',')}]`,
          );
        }
        break;
      }
      case 'list_response': {
        const req = pending.get(op.reqId);
        if (!req) break;
        pending.delete(op.reqId);
        if (!op.committedByHost) break;

        const incoming = [...(op.commitTools ?? req.snapshotAtStart)].sort();

        if (op.partial || req.cancelled) {
          committedCatalog = incoming;
          hasCommitted = true;
          fail(
            'INV-4_no_partial_or_cancelled_commit',
            stepIndex,
            `partial/cancelled response ${req.reqId} committed [${incoming.join(',')}]`,
          );
          break;
        }

        if (req.epoch !== epoch) {
          committedCatalog = incoming;
          hasCommitted = true;
          fail(
            'INV-2_no_obsolete_epoch_commit',
            stepIndex,
            `response from epoch=${req.epoch} committed in epoch=${epoch}`,
          );
          break;
        }

        // INV-3: check if any tool deleted after req.serverVersionAtStart is resurrected
        const resurrected = incoming.filter((t) => {
          const delAt = removedAtVersion.get(t);
          return delAt !== undefined && delAt > req.serverVersionAtStart && !serverCatalog.has(t);
        });
        if (resurrected.length > 0 && (hasCommitted || clientNotifyGen > req.clientGenAtStart)) {
          committedCatalog = incoming;
          hasCommitted = true;
          fail(
            'INV-3_no_removed_tool_resurrection',
            stepIndex,
            `response gen=${req.serverVersionAtStart} resurrected removed tools [${resurrected.join(',')}]`,
          );
          break;
        }

        // INV-1: check stale generation overwrite
        if (
          (hasCommitted && req.serverVersionAtStart < committedVersion) ||
          req.clientGenAtStart < clientNotifyGen ||
          (hasCommitted && req.clientGenAtStart < committedClientGen)
        ) {
          committedCatalog = incoming;
          fail(
            'INV-1_no_stale_generation_overwrite',
            stepIndex,
            `response (serverVer=${req.serverVersionAtStart}, clientGen=${req.clientGenAtStart}) overwrote newer state (committedVer=${committedVersion}, clientGen=${clientNotifyGen})`,
          );
          break;
        }

        // INV-5: stable catalog must stay exact when server didn't mutate mid-flight
        const serverSorted = [...serverCatalog].sort();
        if (
          req.serverVersionAtStart === serverVersion &&
          incoming.join(',') !== serverSorted.join(',')
        ) {
          committedCatalog = incoming;
          hasCommitted = true;
          fail(
            'INV-5_stable_catalog_preserved',
            stepIndex,
            `stable server catalog [${serverSorted.join(',')}] corrupted into [${incoming.join(',')}]`,
          );
          break;
        }

        committedVersion = req.serverVersionAtStart;
        committedClientGen = req.clientGenAtStart;
        committedCatalog = incoming;
        hasCommitted = true;
        break;
      }
      case 'shutdown': {
        connected = false;
        for (const h of op.closedHandles ?? []) {
          openHandles.delete(h);
        }
        for (const pid of op.leakedPids ?? []) {
          leakedPids.add(pid);
        }
        if (openHandles.size > 0 || leakedPids.size > 0) {
          fail(
            'INV-6_clean_shutdown_no_leaks',
            stepIndex,
            `shutdown left openHandles=[${[...openHandles].join(',')}] leakedPids=[${[...leakedPids].join(',')}]`,
          );
        }
        break;
      }
    }
  });

  return {
    ok: violations.length === 0,
    violations,
    finalServerCatalog: [...serverCatalog].sort(),
    finalCommittedCatalog: committedCatalog,
    committedVersion,
    currentEpoch: epoch,
    openHandles: [...openHandles],
    leakedPids: [...leakedPids],
  };
}
