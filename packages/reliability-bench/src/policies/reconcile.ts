/**
 * Watchdog-side catalog policies executed through real MCP listTools probes.
 * Keep/kill evidence only — not product merges. Hybrid is not crowned until
 * fault-injection comparison completes.
 */

import type { PolicyProbe } from '../fixtures/asyncAggregator';

export interface PolicyMetrics {
  protocolRequests: number;
  discoveryLatencyMs: number;
  staleCatalogDurationMs: number | null;
  falseRemovals: number;
  tools: string[];
  missedNewTool: boolean;
  fault?: string;
}

export interface PolicyRunResult {
  id: 'A1-notify-only' | 'A2-poll-only' | 'A3-hybrid';
  metrics: PolicyMetrics;
  /** kill | narrow | measure — hybrid stays measure until fault suite lands. */
  decision: 'kill' | 'narrow' | 'measure';
}

export interface PolicyFaults {
  /** Policy does not learn that notify arrived. */
  dropNotify?: boolean;
  /** Probe listTools throws once. */
  failPoll?: boolean;
  /** Delay before poll listTools. */
  pollDelayMs?: number;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function mcpList(
  probe: PolicyProbe,
  faults: PolicyFaults | undefined,
  counters: { requests: number },
): Promise<string[]> {
  if (faults?.pollDelayMs && faults.pollDelayMs > 0) {
    await sleep(faults.pollDelayMs);
  }
  if (faults?.failPoll) {
    counters.requests += 1;
    throw new Error('injected poll failure');
  }
  counters.requests += 1;
  return probe.listTools();
}

function falseRemovals(previous: string[], next: string[]): number {
  const nextSet = new Set(next);
  return previous.filter((t) => !nextSet.has(t)).length;
}

/** Pure helpers retained for unit tests of reconcile math. */
export function notifyOnlyView(args: {
  lastList: string[];
  notifyReceived: boolean;
  refreshedList: string[];
}): string[] {
  if (args.notifyReceived && args.refreshedList.length) return [...args.refreshedList].sort();
  return [...args.lastList].sort();
}

export function pollOnlyReconcile(args: { previous: string[]; current: string[] }): string[] {
  void args.previous;
  return [...args.current].sort();
}

export function hybridReconcile(args: {
  previous: string[];
  notifyReceived: boolean;
  polled: string[];
}): string[] {
  if (args.notifyReceived) return [...args.polled].sort();
  return [...args.previous].sort();
}

/**
 * Publication guard ablation (M018): reject applying an older generation over a newer one.
 * `none` — accept any completion (defect-prone).
 * `epoch_plus_generation` — keep current if incoming generation is stale.
 */
export type PublicationGuard = 'none' | 'connection_epoch' | 'epoch_plus_generation';

export function applyCatalogPublication(args: {
  current: string[];
  currentGeneration: number;
  incoming: string[];
  incomingGeneration: number;
  guard: PublicationGuard;
}): { tools: string[]; generation: number; rejectedStale: boolean } {
  const incoming = [...args.incoming].sort();
  if (args.guard === 'none') {
    return { tools: incoming, generation: args.incomingGeneration, rejectedStale: false };
  }
  if (args.incomingGeneration < args.currentGeneration) {
    return {
      tools: [...args.current].sort(),
      generation: args.currentGeneration,
      rejectedStale: true,
    };
  }
  return { tools: incoming, generation: args.incomingGeneration, rejectedStale: false };
}

export async function runNotifyOnlyViaMcp(args: {
  probe: PolicyProbe;
  lastList: string[];
  notifyReceived: boolean;
  newTool: string;
  newToolRegisteredAtMs: number;
  nowMs: () => number;
  faults?: PolicyFaults;
}): Promise<PolicyRunResult> {
  const t0 = args.nowMs();
  const counters = { requests: 0 };
  const notify = args.faults?.dropNotify ? false : args.notifyReceived;
  let tools = [...args.lastList].sort();
  let fault: string | undefined;
  try {
    if (notify) {
      tools = await mcpList(args.probe, args.faults, counters);
    }
  } catch (e) {
    fault = e instanceof Error ? e.message : String(e);
  }
  const latency = args.nowMs() - t0;
  const missed = !tools.includes(args.newTool);
  const staleMs =
    missed && args.newToolRegisteredAtMs >= 0
      ? Math.max(0, args.nowMs() - args.newToolRegisteredAtMs)
      : null;
  return {
    id: 'A1-notify-only',
    decision: missed ? 'kill' : 'narrow',
    metrics: {
      protocolRequests: counters.requests,
      discoveryLatencyMs: latency,
      staleCatalogDurationMs: staleMs,
      falseRemovals: falseRemovals(args.lastList, tools),
      tools,
      missedNewTool: missed,
      fault,
    },
  };
}

export async function runPollOnlyViaMcp(args: {
  probe: PolicyProbe;
  lastList: string[];
  newTool: string;
  newToolRegisteredAtMs: number;
  nowMs: () => number;
  faults?: PolicyFaults;
}): Promise<PolicyRunResult> {
  const t0 = args.nowMs();
  const counters = { requests: 0 };
  let tools = [...args.lastList].sort();
  let fault: string | undefined;
  try {
    tools = await mcpList(args.probe, args.faults, counters);
  } catch (e) {
    fault = e instanceof Error ? e.message : String(e);
  }
  const latency = args.nowMs() - t0;
  const missed = !tools.includes(args.newTool);
  const staleMs =
    missed && args.newToolRegisteredAtMs >= 0
      ? Math.max(0, args.nowMs() - args.newToolRegisteredAtMs)
      : null;
  return {
    id: 'A2-poll-only',
    decision: 'narrow',
    metrics: {
      protocolRequests: counters.requests,
      discoveryLatencyMs: latency,
      staleCatalogDurationMs: staleMs,
      falseRemovals: falseRemovals(args.lastList, tools),
      tools,
      missedNewTool: missed,
      fault,
    },
  };
}

export async function runHybridViaMcp(args: {
  probe: PolicyProbe;
  lastList: string[];
  notifyReceived: boolean;
  newTool: string;
  newToolRegisteredAtMs: number;
  nowMs: () => number;
  faults?: PolicyFaults;
}): Promise<PolicyRunResult> {
  const t0 = args.nowMs();
  const counters = { requests: 0 };
  const notify = args.faults?.dropNotify ? false : args.notifyReceived;
  let tools = [...args.lastList].sort();
  let fault: string | undefined;
  try {
    if (notify) {
      tools = await mcpList(args.probe, args.faults, counters);
    }
  } catch (e) {
    fault = e instanceof Error ? e.message : String(e);
  }
  const latency = args.nowMs() - t0;
  const missed = !tools.includes(args.newTool);
  const staleMs =
    missed && args.newToolRegisteredAtMs >= 0
      ? Math.max(0, args.nowMs() - args.newToolRegisteredAtMs)
      : null;
  return {
    id: 'A3-hybrid',
    // Do not crown hybrid until fault-injection comparison completes.
    decision: 'measure',
    metrics: {
      protocolRequests: counters.requests,
      discoveryLatencyMs: latency,
      staleCatalogDurationMs: staleMs,
      falseRemovals: falseRemovals(args.lastList, tools),
      tools,
      missedNewTool: missed,
      fault,
    },
  };
}
