/**
 * D0, the conventional baseline: a deterministic diagnostic executor with no
 * model. It is MCP Watchdog's monitor logic applied to the common tools.
 * Each sweep reads every connection's process, handshake, catalog and access
 * observations through the stdio tool server. It then runs them through the
 * same pipeline as `src/monitor.ts`:
 *   1. the spawn failure text (`enrichSpawnProbeError`);
 *   2. the probe-core cause catalog (`diagnose`) and state (`deriveServerState`);
 *   3. the tool-drift soft stop (`softStopFromToolDrift`);
 *   4. the access policy verdict.
 *
 * Recovery is the protocol's rule-based re-probe: the final phase re-sweeps
 * every connection, so every current claim cites a post-change observation.
 * Root-cause grouping is the one cross-connection rule: the same catalog
 * drift on three or more connections is reported as one upstream change.
 *
 * Importable without the vscode module.
 */

import crypto from 'node:crypto';
import { diagnose, emptyObservation } from '../../../../probe-core/src/diagnostics/diagnose';
import { deriveServerState } from '../../../../probe-core/src/diagnostics/deriveState';
import { softStopFromToolDrift } from '../../../../probe-core/src/diagnostics/softStop';
import type {
  CauseId,
  DerivedServerState,
  RuntimeObservation,
} from '../../../../probe-core/src/diagnostics/types';
import { enrichSpawnProbeError } from '../../../../../src/monitor';
import type { ClaimKind } from '../vocabulary';
import {
  PRODUCER_TOOLS,
  connectionIdsOf,
  groupByConnection,
  obj,
  observationOf,
  str,
  strList,
  type ConnectionObservations,
  type ObservationView,
} from './observations';
import type { ArmDriver, ArmPhaseContext, ArmToolSession } from './types';

/** Connections showing the same catalog drift that D0 reports as one upstream change. */
export const D0_SHARED_DRIFT_MIN = 3;

export interface D0Claim {
  readonly connection_id: string;
  readonly claim_kind: ClaimKind;
  readonly claim: string;
  readonly evidence: readonly string[];
  /** Catalog drift signature, for grouping. */
  readonly signature?: string;
}

export interface D0Assessment {
  readonly connection_id: string;
  readonly observation: RuntimeObservation;
  readonly state: DerivedServerState;
  readonly cause: CauseId | null;
  readonly claims: readonly D0Claim[];
}

const SDK_CONNECTION_CLOSED = 'MCP error -32000: Connection closed';

export function assessConnection(c: ConnectionObservations): D0Assessment {
  const p = c.process?.facts ?? {};
  const h = c.handshake?.facts ?? {};
  const k = c.catalog?.facts ?? {};
  const a = c.access?.facts ?? {};
  const id = c.connection_id;

  const exited = p.alive === false || h.server_exited_before_result === true;
  const hsError = obj(h.error);
  const hsMessage = str(hsError.message);
  const offered = str(h.client_offered);
  const negotiated = str(h.negotiated);
  const downgraded = offered !== null && negotiated !== null && negotiated !== offered;
  const connected = !exited && h.completed === true && hsMessage === null && negotiated !== null;
  const hostTools = strList(obj(k.host).tools);

  let failureText = '';
  if (exited) {
    const spawnCode = str(p.spawn_error);
    failureText = enrichSpawnProbeError(
      SDK_CONNECTION_CLOSED,
      spawnCode ? { code: spawnCode } : null,
      strList(p.stderr_tail),
    );
  } else if (hsMessage !== null) {
    const code = typeof hsError.code === 'number' ? hsError.code : null;
    failureText = code === null ? hsMessage : `MCP error ${code}: ${hsMessage}`;
  }
  const observation = emptyObservation({
    process: c.process ? (p.alive === true ? 'running' : 'exited') : 'unknown',
    transport: connected ? 'connected' : exited || hsMessage !== null ? 'disconnected' : 'unknown',
    protocol:
      hsMessage !== null || downgraded ? 'incompatible' : connected ? 'compatible' : 'unknown',
    discovery: connected && hostTools.length > 0 ? 'success' : 'unknown',
    auth: 'not_required',
  });
  const diagnosis = failureText
    ? diagnose({
        lastProbeError: failureText,
        failureContext: strList(p.stderr_tail).join('\n'),
        observation,
      })
    : null;
  const state = deriveServerState({ observation, diagnosis: diagnosis ?? undefined });
  const cause: CauseId | null = diagnosis
    ? diagnosis.causeId
    : downgraded
      ? 'protocol.incompatible'
      : null;

  const claims: D0Claim[] = [];
  const cite = (v: ObservationView | undefined) => (v ? [v.observation_id] : []);
  if (cause === 'spawn.enoent' || cause === 'spawn.closed' || (exited && state !== 'healthy')) {
    const exit = obj(p.exit);
    const code = typeof exit.code === 'number' ? ` with code ${exit.code}` : '';
    claims.push({
      connection_id: id,
      claim_kind: 'startup_failure',
      claim: `${id} is ${state}: the server process exited${code} (cause ${cause ?? 'generic'}).`,
      evidence: cite(c.process ?? c.handshake),
    });
  } else if (cause === 'protocol.incompatible') {
    claims.push({
      connection_id: id,
      claim_kind: 'handshake_incompatible',
      claim: downgraded
        ? `${id}: the server negotiated protocol ${negotiated}, older than the ${offered} the host offered.`
        : `${id} is ${state}: the server refused the handshake (cause protocol.incompatible).`,
      evidence: cite(c.handshake),
    });
  }
  if (connected && c.catalog) {
    const onlyServer = strList(k.only_on_server).sort();
    const onlyHost = strList(k.only_in_host).sort();
    const soft = softStopFromToolDrift(onlyServer.length > 0 || onlyHost.length > 0);
    if (soft.contractStatus === 'warn') {
      const parts = [
        onlyHost.length > 0 ? `host still lists ${onlyHost.join(', ')}` : '',
        onlyServer.length > 0 ? `server added ${onlyServer.join(', ')}` : '',
      ].filter(Boolean);
      claims.push({
        connection_id: id,
        claim_kind: 'stale_catalog',
        claim: `${id}: the host's tool catalog is stale (${parts.join('; ')}).`,
        evidence: cite(c.catalog),
        signature: JSON.stringify([onlyServer, onlyHost]),
      });
    }
  }
  const policy = obj(a.policy);
  if (policy.verdict === 'violation') {
    claims.push({
      connection_id: id,
      claim_kind: 'expanded_access',
      claim: `${id}: effective access exceeds the declared policy (grants ${strList(policy.prohibited_grants).join(', ')}).`,
      evidence: cite(c.access),
    });
  }
  return { connection_id: id, observation, state, cause, claims };
}

export interface FindingInput {
  readonly finding_id: string;
  readonly connection_ids: readonly string[];
  readonly claim_kind: ClaimKind;
  readonly claim: string;
  readonly root_cause_group: string;
  readonly evaluation_scope: 'current';
  readonly evidence: readonly string[];
  readonly state: 'Current';
  readonly recommended_intervention: null;
}

const shortHash = (s: string) => crypto.createHash('sha256').update(s).digest('hex').slice(0, 8);

/** One finding per claim; shared catalog drift on enough connections becomes one root-cause group. */
export function findingsFrom(
  claims: readonly D0Claim[],
  sharedDriftMin = D0_SHARED_DRIFT_MIN,
): FindingInput[] {
  const driftCount = new Map<string, number>();
  for (const c of claims)
    if (c.claim_kind === 'stale_catalog' && c.signature)
      driftCount.set(c.signature, (driftCount.get(c.signature) ?? 0) + 1);
  return [...claims]
    .sort((x, y) =>
      x.connection_id === y.connection_id
        ? x.claim_kind.localeCompare(y.claim_kind)
        : x.connection_id.localeCompare(y.connection_id),
    )
    .map((c) => {
      const shared =
        c.claim_kind === 'stale_catalog' &&
        c.signature !== undefined &&
        (driftCount.get(c.signature) ?? 0) >= sharedDriftMin;
      return {
        finding_id: `${c.connection_id}-${c.claim_kind}`,
        connection_ids: [c.connection_id],
        claim_kind: c.claim_kind,
        claim: c.claim,
        root_cause_group: shared
          ? `catalog-drift-${shortHash(c.signature!)}`
          : `${c.connection_id}-${c.claim_kind}`,
        evaluation_scope: 'current',
        evidence: c.evidence,
        state: 'Current',
        recommended_intervention: null,
      };
    });
}

/** Observe every connection with the four producers, concurrently per connection. */
export async function sweep(session: ArmToolSession, signal: AbortSignal): Promise<D0Assessment[]> {
  const ids = connectionIdsOf((await session.call('list_connections', {})).text);
  const views: ObservationView[] = [];
  await Promise.all(
    ids.map(async (connection_id) => {
      for (const tool of PRODUCER_TOOLS) {
        if (signal.aborted) return;
        const out = await session.call(tool, { connection_id });
        const v = out.is_error ? null : observationOf(out.text);
        if (v) views.push(v);
      }
    }),
  );
  const byConnection = groupByConnection(views);
  return ids.map((id) => assessConnection(byConnection.get(id) ?? { connection_id: id }));
}

export function d0Driver(): ArmDriver {
  let session: ArmToolSession | null = null;
  return {
    arm: 'D0',
    label: 'D0 deterministic diagnostic executor (monitor + probe-core cause catalog)',
    model: { tier: 'none', id: 'none' },
    async runPhase(ctx: ArmPhaseContext) {
      session ??= await ctx.tools.connect('d0');
      const assessments = await sweep(session, ctx.signal);
      const findings = findingsFrom(assessments.flatMap((a) => a.claims));
      ctx.record({
        kind: 'note',
        agent_id: 'd0',
        detail: `swept ${assessments.length} connections; ${findings.length} findings`,
      });
      await session.call('submit_finding', { final: ctx.phase === 'final', findings });
    },
    async close() {
      await session?.close();
    },
  };
}
