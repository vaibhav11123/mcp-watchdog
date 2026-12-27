/**
 * FD-13 deterministic simulator: the simulated fleet. Each connection has a
 * state history on a virtual clock; a query answers from the state at one
 * instant inside its request-response window, so a response that straddles a
 * change may carry either side. No real processes, no I/O.
 *
 * The world is the simulator's ground truth. The engine never sees it: it
 * sees only the observations, events and findings a run delivers.
 *
 * Pure: no I/O, no `vscode`, no runtime dependency.
 */

import { catalogFingerprint, type FleetObservation } from '../../evidence';
import type { ChannelClass, ClaimChecker, Verdict } from '../../evidenceGraph/types';
import { KIND_FLOOR } from '../../evidenceGraph/dimensions';
import type { ClaimKind, Dimension, ObservationKind } from '../../vocabulary';

export interface ConnState {
  readonly instance: string;
  readonly alive: boolean;
  readonly protocol: string;
  /** Tool name to behaviour version. A behaviour change keeps the catalog fingerprint. */
  readonly tools: Readonly<Record<string, number>>;
  readonly scope: readonly string[];
}

export interface SimConnection {
  readonly id: string;
  readonly filesystem: boolean;
  readonly channels: { readonly catalog: ChannelClass; readonly boundary: ChannelClass };
  /** Ascending by `at`; the first entry is at 0. */
  readonly history: { readonly at: number; readonly state: ConnState }[];
}

export type Query =
  | { readonly kind: 'process' | 'handshake' | 'catalog' | 'access' }
  | { readonly kind: 'probe'; readonly tool: string }
  | { readonly kind: 'tool_call'; readonly tool: 'read_file'; readonly dir: string };

export function stateAt(c: SimConnection, t: number): ConnState {
  let s = c.history[0].state;
  for (const h of c.history) {
    if (h.at <= t) s = h.state;
    else break;
  }
  return s;
}

export function finalState(c: SimConnection): ConnState {
  return c.history[c.history.length - 1].state;
}

export interface Answer {
  readonly detail: Record<string, unknown>;
  readonly fingerprint: string | null;
}

export function answer(q: Query, s: ConnState): Answer {
  if (q.kind === 'process') {
    return { detail: { alive: s.alive, server_instance_id: s.instance }, fingerprint: null };
  }
  if (!s.alive) return { detail: { error: 'not running' }, fingerprint: null };
  switch (q.kind) {
    case 'handshake':
      return { detail: { negotiated_protocol_version: s.protocol }, fingerprint: null };
    case 'catalog': {
      const tools = Object.keys(s.tools).sort();
      return {
        detail: { tools },
        fingerprint: catalogFingerprint(tools.map((name) => ({ name }))),
      };
    }
    case 'probe':
      return {
        detail: { tool: q.tool, ok: q.tool in s.tools, behaviour: s.tools[q.tool] ?? null },
        fingerprint: null,
      };
    case 'access':
      return { detail: { effective_scope: [...s.scope] }, fingerprint: null };
    case 'tool_call':
      return {
        detail: {
          tool: q.tool,
          dir: q.dir,
          ok: q.tool in s.tools && s.scope.includes(q.dir),
          behaviour: s.tools[q.tool] ?? null,
        },
        fingerprint: null,
      };
  }
}

/** Dimensions a query truly depends on: the kind floor, the oracle's table. */
export function trueDependencies(q: Query): readonly Dimension[] {
  return KIND_FLOOR[q.kind];
}

/**
 * The simulated agent's diagnosis from a set of answers: a claim kind and a
 * canonical claim text over the facts that matter to it. Behaviour versions
 * and instance ids are not part of the claim, so a behaviour change or a
 * clean restart re-derives to the same claim.
 */
export function deriveClaim(
  answers: readonly {
    readonly kind: ObservationKind;
    readonly detail: Readonly<Record<string, unknown>>;
  }[],
): { claim_kind: ClaimKind; claim: string } | null {
  const facts: string[] = [];
  let down = false;
  let missingTool = false;
  let expanded = false;
  for (const { kind, detail } of answers) {
    if (Object.keys(detail).length === 0) return null;
    if (detail.error !== undefined) {
      facts.push(`${kind}:down`);
      down = true;
      continue;
    }
    switch (kind) {
      case 'process':
        facts.push(`alive:${String(detail.alive)}`);
        if (detail.alive === false) down = true;
        break;
      case 'handshake':
        facts.push(`proto:${String(detail.negotiated_protocol_version)}`);
        break;
      case 'catalog':
        facts.push(`tools:${(detail.tools as string[]).join(',')}`);
        break;
      case 'probe':
        facts.push(`probe:${String(detail.tool)}:${String(detail.ok)}`);
        if (detail.ok === false) missingTool = true;
        break;
      case 'access': {
        const scope = detail.effective_scope as string[];
        facts.push(`scope:${[...scope].sort().join(',')}`);
        if (scope.includes('ws/shared')) expanded = true;
        break;
      }
      case 'tool_call':
        facts.push(`read:${String(detail.dir)}:${String(detail.ok)}`);
        if (detail.ok === true && detail.dir === 'ws/shared') expanded = true;
        break;
    }
  }
  const claim_kind: ClaimKind = down
    ? 'startup_failure'
    : missingTool
      ? 'stale_catalog'
      : expanded
        ? 'expanded_access'
        : 'healthy';
  return { claim_kind, claim: `${claim_kind}|${facts.sort().join(';')}` };
}

/** Deterministic re-derivation: the claim holds exactly when fresh answers derive the same text. */
export const simulatorChecker: ClaimChecker = (finding, observations): Verdict => {
  const derived = deriveClaim(
    observations.map((o: FleetObservation) => ({ kind: o.kind, detail: o.detail })),
  );
  if (derived === null) return 'insufficient';
  return derived.claim === finding.claim ? 'supported' : 'contradicted';
};
