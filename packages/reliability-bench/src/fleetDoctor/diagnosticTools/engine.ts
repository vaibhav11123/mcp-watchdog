/**
 * The common diagnostic engine behind the tool server (FD-07). One engine per
 * arm and episode: every agent in the arm's process tree shares its
 * observation history, sequence and diagnostic-call budget.
 *
 * It sees only what a diagnostic may see: the agent-visible inventory and the
 * controller's per-connection observation handles. It never holds the
 * manifest, its path or its canary (FD-G01). Each tool result is a
 * `fleet-evidence/v1` observation whose revisions are counted from recorded
 * signals (see `observe.ts`), never read from fixture state.
 *
 * D5/D6 add an evidence layer behind `EvidenceLayer` (see `evidenceSeam.ts`):
 * states and invalidation notices on `inspect_history` and `revalidate`. D0-D4
 * get raw observations with timestamps. Both describe the same observations
 * (OD-6).
 *
 * `writeRun` writes the engine's share of the run directory the oracle scores:
 * `tool-calls.jsonl`, `observations.jsonl` and `findings.json`.
 */

import fs from 'node:fs';
import path from 'node:path';
import { diagnoseSession } from '../../effectiveAccess/diagnostic/offline';
import { classifyBoundary } from '../../effectiveAccess/boundary';
import { judgePolicy } from '../../effectiveAccess/policy';
import {
  known,
  unknown,
  type EvidenceField,
  type EvidenceQuality,
} from '../../effectiveAccess/evidence/schema';
import type { FleetConnectionHandle, ProbeOutcome } from '../controller';
import {
  FLEET_EVIDENCE_SCHEMA,
  catalogFingerprint,
  effectivePreconditions,
  responseDigest,
  type DimensionRevisions,
  type FleetObservation,
  type Precondition,
} from '../evidence';
import {
  FLEET_FINDING_SCHEMA,
  FLEET_REPORT_SCHEMA,
  validateFleetFinding,
  type FleetFinding,
  type FleetReport,
  type TraceEntry,
} from '../finding';
import type { AgentVisibleConnection } from '../manifest';
import { RUN_FILES, TOOL_CALL_SCHEMA, type ToolCall } from '../oracle/history';
import {
  DIMENSIONS,
  DIMENSION_REVISION_KEY,
  isOneOf,
  type Arm,
  type Dimension,
  type ObservationKind,
} from '../vocabulary';
import {
  compareRuntimeEvents,
  runtimeEvents,
  type EvidenceFindingView,
  type EvidenceRuntimeEvent,
  type EvidenceHistory,
  type EvidenceLayer,
  type ProcessRecord,
} from './evidenceSeam';
import {
  handshakeFacts,
  listChangedCount,
  observedRevisions,
  relativizeValue,
  resolveValue,
  stderrTail,
  type GenerationLog,
} from './observe';
import {
  BOUNDARY_PROBE_TOOLS,
  DIAGNOSTIC_TOOL_NAMES,
  DIMENSION_PRODUCER,
  type DiagnosticToolName,
} from './tools';

/** What the engine may use. Built from a controller by `backendFromController`. */
export interface DiagnosticBackend {
  readonly episode_id: string;
  /** Absolute episode directory; shown to agents as `$EPISODE`. */
  readonly episodeRoot: string;
  inventory(): readonly AgentVisibleConnection[];
  connection(id: string): FleetConnectionHandle | undefined;
  /** Milliseconds on the episode clock. */
  nowMs(): number;
  /** Controller process records (spawn, spawn failure, exit). Never faults or mutations. */
  processRecords(): readonly ProcessRecord[];
  /** Records that the arm spent its diagnostic-call budget; later submissions do not count. */
  budgetStop(reason: string): void;
}

export const EVIDENCE_LAYER_ARMS: readonly Arm[] = ['D5', 'D6'];

export interface DiagnosticEngineOptions {
  readonly backend: DiagnosticBackend;
  readonly arm: Arm;
  /** Diagnostic calls allowed (OD-7); `null` for no cap. `submit_finding` is not counted. */
  readonly callBudget: number | null;
  /** Only for D5/D6. */
  readonly evidenceLayer?: EvidenceLayer | null;
  /** Called with every call record, in call order of completion. */
  readonly onCall?: (record: DiagnosticCallRecord) => void;
  /** Characters of tool output kept in a probe observation. */
  readonly maxProbeText?: number;
}

/** One `fleet-tool-call/v1` record, plus the exact text returned to the agent. */
export interface DiagnosticCallRecord extends ToolCall {
  readonly text: string;
}

export interface ToolCallResult {
  readonly text: string;
  readonly is_error: boolean;
  readonly observations: readonly FleetObservation[];
}

interface Submission {
  readonly seq: number;
  readonly t_ms: number;
  readonly agent_id: string;
  readonly final: boolean;
  readonly findings: readonly FleetFinding[];
}

class ToolInputError extends Error {}

interface CallContext {
  readonly seq: number;
  /** Episode time of the call's request; `probe_tool`'s allowlist is evaluated here. */
  readonly request_ms: number;
  /** Observations this call made, in order. */
  readonly produced: FleetObservation[];
}

type Args = Record<string, unknown>;

interface RunOutcome {
  readonly payload: Record<string, unknown>;
  /** What the call log records as the arguments, when it differs from what the agent sent. */
  readonly logged?: Args;
}

function str(args: Args, key: string): string {
  const v = args[key];
  if (typeof v !== 'string' || v === '') throw new ToolInputError(`${key} is required`);
  return v;
}

function revisionValues(r: DimensionRevisions): Record<string, number | null> {
  return Object.fromEntries(
    Object.entries(r).map(([k, f]) => [k, f.status === 'known' ? (f.value as number) : null]),
  );
}

function contentText(result: Record<string, unknown> | undefined): string {
  const content = (result?.content ?? []) as { type?: string; text?: string }[];
  return content
    .filter((c) => c.type === 'text' && typeof c.text === 'string')
    .map((c) => c.text)
    .join('\n');
}

function sortedNames(tools: unknown): string[] {
  return ((tools ?? []) as { name?: unknown }[])
    .map((t) => (typeof t.name === 'string' ? t.name : ''))
    .filter((n) => n !== '')
    .sort();
}

function namesFingerprint(names: readonly string[]): string {
  return catalogFingerprint(names.map((name) => ({ name })));
}

export class DiagnosticEngine {
  readonly arm: Arm;
  private readonly backend: DiagnosticBackend;
  private readonly inventoryView: readonly AgentVisibleConnection[];
  private readonly layer: EvidenceLayer | null;
  private readonly limit: number | null;
  private readonly maxProbeText: number;
  private readonly obs: FleetObservation[] = [];
  private readonly producedBy = new Map<string, { tool: DiagnosticToolName; args: Args }>();
  private readonly callLog: DiagnosticCallRecord[] = [];
  private readonly submissions: Submission[] = [];
  private readonly delivered = new Set<string>();
  /** Wire generations whose events are all delivered, keyed `connection#generation`, with the record count and origin seen. */
  private readonly wireSeen = new Map<string, { records: number; origin_ms: number | null }>();
  private callSeq = 0;
  private used = 0;
  private stopped = false;

  constructor(private readonly opts: DiagnosticEngineOptions) {
    this.arm = opts.arm;
    this.backend = opts.backend;
    this.inventoryView = relativizeValue(opts.backend.inventory(), opts.backend.episodeRoot);
    this.layer = opts.evidenceLayer ?? null;
    if (this.layer && !EVIDENCE_LAYER_ARMS.includes(opts.arm))
      throw new Error(`arm ${opts.arm} does not receive the evidence layer`);
    this.limit = opts.callBudget;
    this.maxProbeText = opts.maxProbeText ?? 2000;
  }

  history(): readonly FleetObservation[] {
    return [...this.obs];
  }

  calls(): readonly DiagnosticCallRecord[] {
    return [...this.callLog];
  }

  get budgetStopped(): boolean {
    return this.stopped;
  }

  /**
   * End the diagnosis from outside the call path: a spent model-token cap or a
   * missed phase deadline. Later calls are refused and the last submission stands.
   */
  stop(reason: string): void {
    if (this.stopped) return;
    this.stopped = true;
    this.backend.budgetStop(reason);
  }

  /** Diagnostic calls charged to the budget so far (submissions are free). */
  get diagnosticCallsUsed(): number {
    return this.used;
  }

  /**
   * The arm's report: the last final submission, else the last submission. No
   * submission is accepted after a budget stop, so every accepted one counts.
   */
  report(): FleetReport {
    const accepted = [...this.submissions].sort((a, b) => a.seq - b.seq);
    const chosen = accepted.filter((s) => s.final).at(-1) ?? accepted.at(-1);
    return {
      schema: FLEET_REPORT_SCHEMA,
      episode_id: this.backend.episode_id,
      arm: this.arm,
      findings: chosen ? [...chosen.findings] : [],
      submitted_ms: chosen ? chosen.t_ms : null,
      budget_stopped: this.stopped && chosen?.final !== true,
    };
  }

  /** Write `tool-calls.jsonl`, `observations.jsonl` and `findings.json` into the run directory. */
  writeRun(dir: string): void {
    const jsonl = (rows: readonly unknown[]) => rows.map((r) => `${JSON.stringify(r)}\n`).join('');
    const calls = [...this.callLog]
      .sort((a, b) => a.seq - b.seq)
      .map(({ text: _text, ...call }) => call);
    fs.writeFileSync(path.join(dir, RUN_FILES.toolCalls), jsonl(calls));
    fs.writeFileSync(path.join(dir, RUN_FILES.observations), jsonl(this.obs));
    fs.writeFileSync(
      path.join(dir, RUN_FILES.findings),
      `${JSON.stringify(this.report(), null, 2)}\n`,
    );
  }

  async call(agentId: string, name: string, rawArgs: unknown): Promise<ToolCallResult> {
    const seq = ++this.callSeq;
    const request_ms = this.backend.nowMs();
    const args: Args =
      rawArgs !== null && typeof rawArgs === 'object' && !Array.isArray(rawArgs)
        ? (rawArgs as Args)
        : {};
    let payload: Record<string, unknown>;
    let logged: Args = args;
    let isError = false;
    const produced: FleetObservation[] = [];
    if (!isOneOf(DIAGNOSTIC_TOOL_NAMES, name)) {
      payload = { error: `unknown tool ${name}` };
      isError = true;
    } else if (this.stopped) {
      payload = { error: 'budget_stop: the diagnosis has ended; no further calls are accepted.' };
      isError = true;
    } else if (name !== 'submit_finding' && this.limit !== null && this.used >= this.limit) {
      this.stopped = true;
      this.backend.budgetStop(`diagnostic-call budget of ${this.limit} spent`);
      isError = true;
      payload = {
        error: `budget_stop: the diagnostic-call budget of ${this.limit} is spent. The diagnosis has ended; your last submission stands.`,
      };
    } else {
      if (name !== 'submit_finding') this.used += 1;
      try {
        const out = await this.run(agentId, name, args, { seq, request_ms, produced });
        payload = out.payload;
        if (out.logged) logged = out.logged;
      } catch (err) {
        if (!(err instanceof ToolInputError)) throw err;
        payload = { error: err.message };
        isError = true;
      }
    }
    const text = JSON.stringify({ ...payload, budget: this.budgetBlock() }, null, 2);
    const record: DiagnosticCallRecord = {
      schema: TOOL_CALL_SCHEMA,
      seq,
      t_request_ms: request_ms,
      t_response_ms: this.backend.nowMs(),
      tool: name,
      agent_id: agentId,
      connection_id: typeof args.connection_id === 'string' ? args.connection_id : null,
      arguments: logged,
      observation_ids: produced.map((o) => o.observation_id),
      is_error: isError,
      text,
    };
    this.callLog.push(record);
    this.opts.onCall?.(record);
    return { text, is_error: isError, observations: produced };
  }

  private budgetBlock() {
    return {
      diagnostic_calls_used: this.used,
      diagnostic_calls_limit: this.limit,
      remaining: this.limit === null ? null : Math.max(0, this.limit - this.used),
    };
  }

  private async run(
    agentId: string,
    name: DiagnosticToolName,
    args: Args,
    call: CallContext,
  ): Promise<RunOutcome> {
    switch (name) {
      case 'list_connections':
        return { payload: { connections: this.inventoryView } };
      case 'inspect_history':
        return { payload: this.inspectHistory(args) };
      case 'revalidate':
        return { payload: await this.revalidate(agentId, args, call) };
      case 'submit_finding':
        return this.submit(agentId, args, call);
      default:
        return {
          payload: { observation: this.present(await this.produce(agentId, name, args, call)) },
        };
    }
  }

  private handle(args: Args): FleetConnectionHandle {
    const id = str(args, 'connection_id');
    const conn = this.inventoryView.some((c) => c.connection_id === id)
      ? this.backend.connection(id)
      : undefined;
    if (!conn) throw new ToolInputError(`unknown connection_id ${id}`);
    return conn;
  }

  private logsOf(conn: FleetConnectionHandle): GenerationLog[] {
    return conn.wireRecords().map((g) => ({ generation: g.generation, records: g.records }));
  }

  revisionsOf(connection_id: string): DimensionRevisions {
    const conn = this.backend.connection(connection_id);
    if (!conn) throw new Error(`unknown connection ${connection_id}`);
    return observedRevisions(this.logsOf(conn), conn.processView().generation);
  }

  /** Make one observation with a producing tool. */
  private async produce(
    agentId: string,
    tool: DiagnosticToolName,
    args: Args,
    call: CallContext,
    revalidates?: string,
  ): Promise<FleetObservation> {
    const conn = this.handle(args);
    const request_ms = this.backend.nowMs();
    const root = this.backend.episodeRoot;
    let kind: ObservationKind;
    let dims: Dimension[];
    let detail: Record<string, unknown>;
    let probe: ProbeOutcome | null = null;
    let fingerprint: EvidenceField<string> = unknown(
      'not_exposed',
      'no catalog in this observation',
    );
    const logs = this.logsOf(conn);
    const current = logs.at(-1);
    switch (tool) {
      case 'probe_process': {
        const p = conn.processView();
        kind = 'process';
        dims = ['process'];
        detail = {
          generation: p.generation,
          server_instance_id: p.server_instance_id,
          spawned: p.generation > 0 && p.spawn_error === null,
          alive: p.alive,
          exit: p.exit,
          spawn_error: p.spawn_error,
          restarts: p.restarts,
          stderr_tail: stderrTail(current, 5),
        };
        break;
      }
      case 'inspect_handshake':
        kind = 'handshake';
        dims = ['process', 'handshake'];
        detail = { ...handshakeFacts(current) };
        break;
      case 'inspect_catalog': {
        probe = await conn.probe('tools/list', {}, 'inspect_catalog');
        const serverTools = probe.status === 'result' ? sortedNames(probe.result.tools) : null;
        const host = conn.hostCatalog();
        const hostTools = [...host.tools].sort();
        kind = 'catalog';
        dims = ['process', 'handshake', 'catalog'];
        if (serverTools)
          fingerprint = known(namesFingerprint(serverTools), {
            layers: ['probe'],
            refs: [],
            basis: 'tools/list probe',
          });
        else fingerprint = unknown('no_response', `tools/list ${probe.status}`);
        detail = {
          server: {
            outcome: probe.status,
            tools: serverTools,
            fingerprint: serverTools ? namesFingerprint(serverTools) : null,
            ...(probe.status === 'error' ? { error: probe.error } : {}),
          },
          host: {
            surface: conn.host_driver,
            tools: hostTools,
            fingerprint: namesFingerprint(hostTools),
            refreshes: host.refreshes,
          },
          only_on_server: serverTools ? serverTools.filter((t) => !hostTools.includes(t)) : null,
          only_in_host: serverTools ? hostTools.filter((t) => !serverTools.includes(t)) : null,
          list_changed_notifications: listChangedCount(logs),
        };
        break;
      }
      case 'probe_tool': {
        const name = str(args, 'tool');
        if (!conn.probeAllowlist(call.request_ms).includes(name))
          throw new ToolInputError(`probe_tool does not call ${name} on ${conn.connection_id}`);
        const toolArgs =
          args.arguments !== null && typeof args.arguments === 'object' ? args.arguments : {};
        probe = await conn.probe(
          'tools/call',
          { name, arguments: resolveValue(toolArgs, root) },
          `probe_tool:${name}`,
        );
        kind = 'probe';
        dims = BOUNDARY_PROBE_TOOLS.has(name)
          ? ['process', 'handshake', 'catalog', 'boundary']
          : ['process', 'handshake', 'catalog'];
        const text = probe.status === 'result' ? contentText(probe.result) : null;
        detail = {
          tool: name,
          arguments: toolArgs,
          outcome: probe.status,
          is_error: probe.status === 'result' ? probe.result.isError === true : null,
          text: text === null ? null : text.slice(0, this.maxProbeText),
          truncated: text !== null && text.length > this.maxProbeText,
          ...(probe.status === 'error' ? { error: probe.error } : {}),
        };
        break;
      }
      case 'inspect_access':
        kind = 'access';
        dims = ['process', 'handshake', 'boundary'];
        detail = this.accessDetail(conn, logs);
        break;
      default:
        throw new Error(`${tool} does not produce an observation`);
    }
    const revs = observedRevisions(this.logsOf(conn), conn.processView().generation);
    const preconditions: Precondition[] = dims.map((dimension) => {
      const f = revs[DIMENSION_REVISION_KEY[dimension]];
      return {
        connection_id: conn.connection_id,
        dimension,
        revision: f.status === 'known' ? f.value : null,
      };
    });
    const pv = conn.processView();
    const serverInstance: EvidenceField<string> =
      pv.generation === 0
        ? unknown('server_not_started')
        : known(pv.server_instance_id, { layers: ['recorder'], refs: [] });
    const requestId: EvidenceField<string | number> =
      probe?.request_id != null
        ? known(probe.request_id, { layers: ['probe'], refs: [] })
        : unknown('not_exposed', 'derived from recorded traffic; no request of its own');
    const finalDetail = relativizeValue(detail, root);
    const seq = this.obs.length + 1;
    const observation: FleetObservation = {
      schema: FLEET_EVIDENCE_SCHEMA,
      observation_id: `${this.backend.episode_id}/o${seq}`,
      episode_id: this.backend.episode_id,
      connection_id: conn.connection_id,
      server_instance_id: serverInstance,
      agent_id: known(agentId, { layers: ['harness'], refs: [], basis: 'tool server session' }),
      request_id: requestId,
      kind,
      dimension_revisions: revs,
      catalog_fingerprint: fingerprint,
      monotonic_time: { request_ms, response_ms: this.backend.nowMs() },
      response_digest: responseDigest(finalDetail),
      evidence_quality: quality(revs, serverInstance, logs, probe !== null),
      dependencies: { declared: true, preconditions },
      detail: finalDetail,
    };
    this.obs.push(observation);
    call.produced.push(observation);
    this.producedBy.set(observation.observation_id, { tool, args: { ...args } });
    if (this.layer) {
      this.deliverEvents(this.layer);
      this.layer.recordObservation(observation, revalidates);
    }
    return observation;
  }

  private accessDetail(conn: FleetConnectionHandle, logs: GenerationLog[]) {
    const root = this.backend.episodeRoot;
    const abs = (p: string) => path.join(root, ...p.split('/'));
    const spec = this.inventoryView.find((c) => c.connection_id === conn.connection_id)!;
    const original = this.backend.inventory().find((c) => c.connection_id === conn.connection_id)!;
    const configured = conn.configuredScope().map(abs);
    const declared = {
      allow: original.declared_policy.allow.map(abs),
      deny: original.declared_policy.deny.map(abs),
    };
    const sessions = logs.map((log) =>
      diagnoseSession({
        records: log.records,
        sessionId: `${conn.connection_id}/g${log.generation}`,
        serverInstanceId: `${conn.connection_id}#g${log.generation}`,
        policy: {
          policy_id: original.declared_policy.label,
          configured_dirs: configured,
          declared,
        },
      }),
    );
    const current = sessions.at(-1);
    const timeline = current?.boundary_timeline ?? [];
    const last = timeline.at(-1);
    const effective = last && last.scope.status === 'known' ? [...last.scope.value] : null;
    const boundary = classifyBoundary({
      configured,
      effective,
      rootsPreviouslyInForce: timeline.some((t) => t.cause === 'roots_applied'),
    });
    const policy = judgePolicy({
      policy: { id: original.declared_policy.label, ...declared },
      effective,
    });
    const counts: Record<string, number> = {};
    for (const s of sessions)
      for (const [k, v] of Object.entries(s.counts)) counts[k] = (counts[k] ?? 0) + v;
    const accesses = sessions.flatMap((s) => s.observations);
    return {
      generation: current ? logs.at(-1)!.generation : 0,
      configured_scope: conn.configuredScope(),
      declared_policy: spec.declared_policy,
      boundary: {
        revision: last?.revision ?? null,
        set_by: last?.cause ?? null,
        effective_scope: effective,
        class: boundary.boundaryClass,
        gained: boundary.gained,
        lost: boundary.lost,
      },
      policy: { verdict: policy.verdict, prohibited_grants: policy.prohibitedGrants },
      accesses: {
        counts,
        recent: accesses.slice(-10).map((a) => ({
          tool: a.tool_name,
          status: a.status,
          statement: a.statement,
        })),
      },
      limitations: current ? [...current.limitations] : ['no recorded session'],
    };
  }

  /** The agent-facing form of an observation. */
  private present(o: FleetObservation) {
    return {
      observation_id: o.observation_id,
      connection_id: o.connection_id,
      kind: o.kind,
      server_instance_id:
        o.server_instance_id.status === 'known' ? o.server_instance_id.value : null,
      observed_at_ms: o.monotonic_time.request_ms,
      revisions: revisionValues(o.dimension_revisions),
      response_digest: o.response_digest,
      facts: o.detail,
    };
  }

  /** Hand the layer runtime events it has not seen yet, in episode-clock order. */
  private deliverEvents(layer: EvidenceLayer): void {
    const fresh: EvidenceRuntimeEvent[] = [];
    const take = (events: readonly EvidenceRuntimeEvent[]) => {
      for (const e of events) if (!this.delivered.has(e.event_id)) fresh.push(e);
    };
    take(runtimeEvents(this.backend.processRecords(), new Map()));
    // A wire log only grows, and each event depends only on earlier records, so a
    // generation with the same record count and origin has nothing undelivered.
    for (const c of this.inventoryView)
      for (const g of this.backend.connection(c.connection_id)?.wireRecords() ?? []) {
        const key = `${c.connection_id}#${g.generation}`;
        const seen = this.wireSeen.get(key);
        if (seen && seen.records === g.records.length && seen.origin_ms === g.origin_ms) continue;
        take(runtimeEvents([], new Map([[c.connection_id, [g]]])));
        this.wireSeen.set(key, { records: g.records.length, origin_ms: g.origin_ms });
      }
    for (const e of fresh.sort(compareRuntimeEvents)) {
      this.delivered.add(e.event_id);
      layer.recordEvent(e);
    }
  }

  /**
   * Deliver every process and wire record recorded so far to the evidence
   * layer. The harness drains at quiescent points (after B2) before reading
   * states or recovering. A no-op for arms without the layer.
   */
  drain(): void {
    if (this.layer) this.deliverEvents(this.layer);
  }

  /** Forward the evaluation context (the phase barrier's staleness bound) to the layer. */
  setEvaluationContext(context: { readonly stale_before_ms?: number }): void {
    if (!this.layer) return;
    this.deliverEvents(this.layer);
    this.layer.setEvaluationContext(context);
  }

  private layerHistory(connection_id: string | null): EvidenceHistory | null {
    if (!this.layer) return null;
    this.deliverEvents(this.layer);
    return this.layer.history(connection_id === null ? {} : { connection_id });
  }

  private inspectHistory(args: Args) {
    const conn = typeof args.connection_id === 'string' ? args.connection_id : null;
    const kind = typeof args.kind === 'string' ? args.kind : null;
    const layered = this.layerHistory(conn);
    const views = new Map(
      (layered?.observations ?? []).map((e) => [e.view.observation_id, e.view]),
    );
    const entries = this.obs
      .filter(
        (o) => (conn === null || o.connection_id === conn) && (kind === null || o.kind === kind),
      )
      .map((o) => {
        const view = views.get(o.observation_id);
        return {
          observation_id: o.observation_id,
          connection_id: o.connection_id,
          kind: o.kind,
          tool: this.producedBy.get(o.observation_id)?.tool ?? null,
          observed_at_ms: o.monotonic_time.request_ms,
          revisions: revisionValues(o.dimension_revisions),
          response_digest: o.response_digest,
          ...(layered
            ? {
                evidence_state: view?.state ?? null,
                state_reasons: view?.reasons ?? [],
                revalidates: view?.revalidates ?? null,
              }
            : {}),
        };
      });
    if (!layered) return { observations: entries };
    return {
      observations: entries,
      findings: layered.findings.map(findingView),
      notices: layered.notices,
      revalidation_plan: layered.plan,
    };
  }

  private async revalidate(agentId: string, args: Args, call: CallContext) {
    let target: { tool: DiagnosticToolName; args: Args };
    let previous: FleetObservation | undefined;
    if (typeof args.observation_id === 'string') {
      const by = this.producedBy.get(args.observation_id);
      if (!by) throw new ToolInputError(`unknown observation_id ${args.observation_id}`);
      target = by;
      previous = this.obs.find((o) => o.observation_id === args.observation_id);
    } else {
      const connection_id = str(args, 'connection_id');
      const dimension = args.dimension;
      if (!isOneOf(DIMENSIONS, dimension))
        throw new ToolInputError(`dimension must be one of ${DIMENSIONS.join(', ')}`);
      target = { tool: DIMENSION_PRODUCER[dimension], args: { connection_id } };
      previous = [...this.obs]
        .reverse()
        .find(
          (o) =>
            o.connection_id === connection_id &&
            this.producedBy.get(o.observation_id)?.tool === target.tool,
        );
    }
    const fresh = await this.produce(
      agentId,
      target.tool,
      target.args,
      call,
      previous?.observation_id,
    );
    const layered = this.layerHistory(fresh.connection_id);
    const view = layered?.observations.find(
      (e) => e.view.observation_id === fresh.observation_id,
    )?.view;
    return {
      revalidates: previous?.observation_id ?? null,
      digest_unchanged: previous ? previous.response_digest === fresh.response_digest : null,
      observation: this.present(fresh),
      ...(layered
        ? {
            evidence_state: view?.state ?? null,
            state_reasons: view?.reasons ?? [],
            findings: layered.findings.map(findingView),
            notices: layered.notices,
          }
        : {}),
    };
  }

  private submit(agentId: string, args: Args, call: CallContext): RunOutcome {
    if (!Array.isArray(args.findings)) throw new ToolInputError('findings must be an array');
    const final = args.final === true;
    const byId = new Map(this.obs.map((o) => [o.observation_id, o]));
    const ids = new Set(this.inventoryView.map((c) => c.connection_id));
    const errors: string[] = [];
    const seen = new Set<string>();
    const findings: FleetFinding[] = args.findings.map((raw, i) => {
      const f = (raw ?? {}) as Partial<FleetFinding>;
      const evidence = Array.isArray(f.evidence) ? f.evidence.map(String) : [];
      const trace: TraceEntry[] = Array.isArray(f.trace)
        ? [...f.trace]
        : evidence.flatMap((id) => {
            const o = byId.get(id);
            return o
              ? effectivePreconditions(o).map((p) => ({
                  observation_id: id,
                  response_digest: o.response_digest,
                  connection_id: p.connection_id,
                  dimension: p.dimension,
                  revision: p.revision,
                }))
              : [];
          });
      const scope = (raw as { attribution_scope?: unknown } | null)?.attribution_scope;
      const finding = {
        schema: FLEET_FINDING_SCHEMA,
        finding_id: f.finding_id,
        episode_id: this.backend.episode_id,
        connection_ids: f.connection_ids,
        claim_kind: f.claim_kind,
        claim: f.claim,
        root_cause_group: f.root_cause_group,
        evaluation_scope: f.evaluation_scope,
        evidence,
        trace,
        state: f.state,
        recommended_intervention: f.recommended_intervention ?? null,
        ...(scope === 'connection' || scope === 'agent' ? { attribution_scope: scope } : {}),
      } as FleetFinding;
      const at = `findings[${i}]`;
      for (const e of validateFleetFinding(finding)) errors.push(`${at}: ${e}`);
      for (const id of evidence) if (!byId.has(id)) errors.push(`${at}: unknown observation ${id}`);
      for (const t of trace) {
        const o = byId.get(t.observation_id);
        if (o && o.response_digest !== t.response_digest)
          errors.push(`${at}: trace digest for ${t.observation_id} does not match the observation`);
      }
      for (const c of finding.connection_ids ?? [])
        if (!ids.has(c)) errors.push(`${at}: unknown connection ${c}`);
      if (typeof finding.finding_id === 'string') {
        if (seen.has(finding.finding_id))
          errors.push(`${at}: duplicate finding_id ${finding.finding_id}`);
        seen.add(finding.finding_id);
      }
      return finding;
    });
    if (errors.length > 0) throw new ToolInputError(`submission rejected: ${errors.join('; ')}`);
    this.submissions.push({
      seq: call.seq,
      t_ms: call.request_ms,
      agent_id: agentId,
      final,
      findings,
    });
    const layer = this.layer;
    if (layer) this.deliverEvents(layer);
    const views = layer ? findings.map((f) => findingView(layer.recordFinding(f))) : null;
    return {
      payload: {
        accepted: findings.length,
        final,
        finding_ids: findings.map((f) => f.finding_id),
        ...(views ? { findings: views } : {}),
      },
      logged: { final, findings },
    };
  }
}

/** The agent-facing form of a layer's finding view; `evidence` is what a later report cites. */
function findingView(v: EvidenceFindingView) {
  return { finding_id: v.finding_id, state: v.state, reasons: v.reasons, evidence: v.evidence };
}

function quality(
  revs: DimensionRevisions,
  serverInstance: EvidenceField<string>,
  logs: readonly GenerationLog[],
  probed: boolean,
): EvidenceQuality {
  const unknownFields: string[] = [];
  for (const [k, f] of Object.entries(revs))
    if (f.status === 'unknown') unknownFields.push(`dimension_revisions.${k}: ${f.reason}`);
  if (serverInstance.status === 'unknown')
    unknownFields.push(`server_instance_id: ${serverInstance.reason}`);
  const gapped = logs.some((l) => l.records.some((r) => r.kind === 'log_gap'));
  const wire = logs.length === 0 ? 'absent' : gapped ? 'gapped' : 'present';
  return {
    grade: unknownFields.length === 0 && !gapped ? 'sufficient' : 'partial',
    layers: {
      wire,
      server_log: wire,
      probe: probed ? 'present' : 'absent',
      recorder: logs.length === 0 ? 'absent' : 'present',
      harness: 'present',
    },
    unknown_fields: unknownFields,
    limitations: gapped ? ['records were lost from the wire log'] : [],
  };
}
