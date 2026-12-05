# Reliability solve plan — three deep capabilities

**Status:** Spec only — execution deferred. Tracking: **[Issue A (#28)](https://github.com/vaibhav11123/mcp-watchdog/issues/28)**.

**Baselines:** Watchdog v0.5.18 @ `6503120`; honesty tip [PR #27](https://github.com/vaibhav11123/mcp-watchdog/pull/27) (supersedes #26 evidence fixes). Race against both.

**Progress rule:** Kept mechanisms with independent ground truth — not docs/CI counts alone. This document is the contract for later execution, not a shipped capability.

---

## Decision lock

- **Primary eng (when executed):** Catalog reconciliation + session ownership first; lifecycle harness next; ambiguous recovery after the foundation holds. Update private `docs/ops/STATUS.md` / `docs/ops/tasks/todo.md` at execution start. GTM announce HOLD.
- **No new `reliability-core`.** Extend [`packages/probe-core`](../../packages/probe-core) (pure algorithms) + thin `src/runtime/` (timers/network/ownership). Extension/CLI stay the UX surface.
- Continuous OBSERVE→RACE→SHIP remains the operating cadence; each ship is a named algorithm with guarantees below.
- Static inspection findings below are **not** yet runtime-proven bugs. Reproduce before claiming. Upstream issues are leads — recheck before filing.

## Existing weaknesses (build on these)

Static inspection of `main` (`src/monitor.ts`, `src/options.ts`, `src/verifyRecovery.ts`, probe-core). Also retest on PR #27 tip.

| Site | Engineering problem |
| --- | --- |
| `maybeListTools()` | One `listTools` response; no explicit pagination / completeness |
| `lastToolsSnapshot` | Prior discovery without session/principal/provenance |
| `connect()` path | Can surface healthy on connect without sufficient evidence (honesty tip partially addresses) |
| `stop()` / `forceReconnect()` | Async work can outlive the session that started it (`closing` boolean only) |
| `scheduleRetry()` | Retry timers vs transport-owned reconnect = split ownership |
| `maybeAuthProbe()` | Missing execution evidence can look like a clean check |
| `verifyAfterFix()` | Recovery verify must bind to failed op + postcondition |

Have already: name fingerprint `detectToolDrift`, `diffTools`, tip `witness.ts` (fragment; unsupported → unknown), soft-stop, incidents/incidentStore, PR #27 FailureBench *skeleton* (labels ≠ live harness).

---

## Solution 1 — Tool-catalog reconciliation engine (first product depth)

**Problem:** Keep an accurate view of a dynamic remote tool catalog under async notifications, misses, reconnects, pagination, and schema change — not merely “tool count changed.”

### 1.1 Observation model (probe-core `inventory/`)

```ts
type CatalogObservation = {
  serverId: string;
  sessionEpoch: number;
  principalScope: string;
  protocolVersion: string;
  generation: number;
  observedAt: number;
  completeness: 'complete' | 'partial' | 'unknown';
  freshness: 'fresh' | 'stale' | 'unknown';
  source: 'watchdog_probe' | 'host_protocol' | 'host_inventory' | 'unknown';
  catalogHash?: string;
  tools: ToolDefinition[];
};
```

Never call two catalogs “inconsistent” across different user/session/permission scopes (critical for remote MCP). Host inventory stays `unknown` unless observably exported.

### 1.2 Chosen algorithm: notify invalidation + anti-entropy + generation fence

**Why:** Pure poll = slow/expensive. Pure notify = lossy. Hybrid with generations rejects ABA stale commits.

```mermaid
flowchart TD
  notify[list_changed_or_capability] --> invalidate[bump_generation_mark_stale]
  invalidate --> sched[coalesce_debounce_single_inflight]
  periodic[bounded_periodic_refresh] --> sched
  reconnect[session_reconnect] --> sched
  sched --> fetch[fetchAllToolPages]
  fetch --> epochOk{epoch_current?}
  epochOk -->|no| obsolete[return_obsolete_dispose]
  epochOk -->|yes| genOk{generation_unchanged?}
  genOk -->|no| retry[return_retry_required]
  genOk -->|yes| complete{snapshot_complete?}
  complete -->|no| inconclusive[return_inconclusive_no_false_removes]
  complete -->|yes| commit[commit_diff_publish_evidence]
```

Core commit path:

```ts
async function reconcileCatalog(session: SessionScope) {
  const epoch = session.epoch;
  const generation = session.catalogGeneration;
  const snapshot = await fetchAllToolPages(session);
  if (epoch !== activeScope.epoch) return 'obsolete';
  if (generation !== session.catalogGeneration) return 'retry-required';
  if (!snapshot.complete) return 'inconclusive';
  const diff = compareCatalogs(session.lastCommittedCatalog, snapshot);
  commitCatalog(snapshot, diff);
  return 'committed';
}
```

On notification: `catalogGeneration++`; `freshness = stale`; `scheduleReconciliation()` (coalesce, max debounce, bound retries, **one in-flight**, no out-of-order commits).

**Race example (must pass tests):** discover A starts → server→B + notify → A completes late → **reject** → discover B → **commit**.

### 1.3 Protocol capability adapter (no major SDK bump in same change)

Stay on declared `@modelcontextprotocol/sdk` 1.x. Small adapter table:

| Capability | Behavior |
| --- | --- |
| Legacy list_changed | Existing notification path |
| Newer subscription-aware MCP | Adapter when available |
| No notifications | Bounded periodic reconcile only |
| Cache scope/expiry hints | Honor with local freshness policy |

Do **not** couple a major SDK migration with catalog correctness.

### 1.4 Pagination (`fetchAllToolPages`)

Follow cursors; detect loops; page/tool/time budgets; reject conflicting duplicate tool defs in one traversal; invalidate traversal if relevant notify arrives mid-fetch; **never** treat partial inventory as tool removals. If server mutates mid-pagination without snapshot consistency → retry / report instability / incompleteness — no false atomic catalog claim.

### 1.5 Schema witnesses (extend tip `witness.ts` + `diffTools`)

Breaking input change iff ∃ counterexample \(x \in L(S_{old}) \setminus L(S_{new})\).

Verdicts only: `BREAKING_PROVEN` | `COMPATIBLE_PROVEN` (supported fragment inclusion only) | `INCONCLUSIVE`. No counterexample ≠ general compatibility. Validate witnesses with an independent fragment validator; unsupported JSON Schema keywords → inconclusive (never invent proof). Generator: boundaries, required/optional flips, enum/const, length bounds, minimize CE.

### 1.6 Product surface

Overview / CLI show dual-truth: transport state, server catalog (count + freshness/completeness), host catalog unknown|observed, proven breaking count + concrete sentence (e.g. previously optional arg now required), Fix+Verify = refresh where supported then **re-list postcondition**. Soft-stop / contract warn remains advisory until reconcile commits evidence.

### 1.7 Catalog acceptance (proposed engineering targets)

| Metric | Target |
| --- | --- |
| Stale-generation commits | 0 in scheduling suite |
| Proven-breaking false positives | 0 on independently validated corpus |
| Partial page → false removals | 0 |
| Detection latency vs fixed poll | Better at comparable RPC overhead |
| Host invent | Never |

Baselines for fair race: released Watchdog, fixed-interval poll, notify-only, hybrid (this engine).

---

## Solution 2 — Session-scoped request lifecycle (systems foundation)

**Problem:** Async ops can outlive the monitor session (`closing` is not ownership). Split retry vs transport reconnect. Needed before hard recovery work.

### 2.1 `SessionScope` (`src/runtime/sessionScope.ts`)

```ts
interface SessionScope {
  readonly epoch: number;
  readonly controller: AbortController;
  client: MonitorClient;
  transport: unknown;
  timers: Set<TimerHandle>;
  pendingRequests: Map<RequestId, RequestState>;
  cleanup: Set<CleanupFunction>;
  catalogGeneration: number;
  lastCommittedCatalog?: CatalogObservation;
}
```

Stopped/invalidated scope must not: schedule retry, mutate current health, commit catalogs, close the *replacement* session’s client, or start new transport work. Completions check `isCurrent(scope)`; obsolete scopes **dispose their own resources** (ignore-only leaks).

### 2.2 Coupled deadlines

Watchdog-owned deadline: settle logical request → cancel where supported → cancel request timers → block request-scoped reconnect → release owned resources → record whether cleanup confirmed. If SDK/server ignores cancel → first-class diagnosis (`cleanup: unverified`), not assumed success.

### 2.3 Separate state machines (do not overload one status enum)

| Machine | Example states |
| --- | --- |
| Transport | connecting / open / reconnecting / closed |
| Request | pending / completed / timed_out / cancelled |
| Execution outcome | confirmed_success / confirmed_failure / unknown |
| Recovery | not_attempted / in_progress / verified / unresolved |
| Resource cleanup | pending / released / unverified |

Express: “request timed out; transport closed; server execution unknown.”

### 2.4 Causal recorder (extend `src/incidents.ts`)

`ReliabilityEvent`: eventId, serverId, sessionEpoch, requestId?, parentEventId?, monotonicTimeNs, typed edges (`request.sent`, `request.timeout`, `transport.closed`, `cancel.requested`, `response.received`, `retry.scheduled`, `resource.released`, …). Bounded ring; redact secrets; no cross-process total-order claims.

### 2.5 Adversarial scheduling tests

Permute: start, connect-complete, ping-start, timeout, cancel, reconnect, late-response, stop — fake clocks + controllable promises; then child-process/HTTP integration. Invariants: obsolete scope never mutates current state; owned timers terminal; logical request settles ≤1; late completions cannot resurrect invalidated sessions; verifyRecovery cannot use pre-recovery evidence. Reconnect storms: memory/orphans vs 0.5.18.

### 2.6 Lifecycle acceptance

| Metric | Target |
| --- | --- |
| Unreleased Watchdog-owned resources after bounded shutdown | 0 in supported integrations |
| Late overwrite of newer session state | 0 in suite |
| Orphan reconnect after logical settle | Diagnosed; not silent |

Baselines: released Watchdog, PR #27 tip, native SDK, session-scoped cancellation.

---

## Solution 3 — Safe recovery of ambiguous mutating ops (highest ambition; after 1–2)

**Problem:** Timeout observation is compatible with {not received, pending, committed, failed}. Retries without contracts trade liveness for duplicates.

### 3.1 Belief sets (not LLM confidence)

\(B\) = possible worlds. New reliable evidence eliminates contradictions. Show impossibility boundary in product when \(B\) still contains both “zero writes” and “one write” under identical timeout observation ([LIMBO](https://arxiv.org/abs/2609.29095) / [#3394](https://github.com/modelcontextprotocol/modelcontextprotocol/issues/3394) as prior art — not invention).

### 3.2 `RecoveryContract` + stable operation identity

Effect read|write|unknown; optional atomic idempotency (retention, scope); status lookup consistency; boundedExecutionMs; provenance declared|configured|verified. `idempotentHint` alone never authorizes auto-retry. Logical op id ≠ JSON-RPC request id; **do not** hash tool+args as op identity (legitimate repeats collide).

### 3.3 Opt-in execution adapter (`src/integration/executionAdapter.ts`)

Independent probe cannot see host tool calls. One supported client + one transport first; observe-by-default; mutation recovery requires explicit policy opt-in; preserve auth/capabilities.

### 3.4 Deterministic `chooseRecovery` (probe-core `recovery/`)

Priority: verifiedCommitted → reconcile-success; authoritative non-execution + no pending can commit → retry; valid atomic idempotency → retry-same-operation-key; trusted status lookup → query; else **abstain** with reason. Bound by op identity, auth, retention, retry budget, evidence.

**Bounded policy solver** (\(V_h(B)\)) only if measured cases show the decision table insufficient — otherwise table wins.

### 3.5 Recovery acceptance

| Metric | Target |
| --- | --- |
| Duplicate external effects under trusted atomic idempotency | 0 in tested histories |
| False success | 0 |
| Unresolved | Explicit, never counted success |
| Verified completion | Beat never-retry where contracts allow |

Baselines: no retry, always retry, exp backoff, provider idempotency, hand-authored safe recovery, Watchdog recovery. Oracle = independent SQLite (or equivalent) effect ledger — not Watchdog opinion.

---

## Experimental system (proves solutions; evaluator ≠ Watchdog)

```text
packages/reliability-bench/
  fixtures/  fault-injection/  client-adapters/  scenarios/  oracle/
reproductions/{tool-inventory-drift,cancellation-leaks,ambiguous-execution}/
reports/   # ledger + summaries; bulky traces gitignored OK
```

```mermaid
flowchart LR
  runner[experiment_runner] --> clients[real_MCP_clients]
  runner --> fault[fault_injection]
  fault --> server[controlled_MCP_server]
  server --> ledger[independent_effect_ledger]
  clients --> traces[protocol_traces]
  ledger --> eval[independent_evaluator]
  traces --> eval
  eval --> compare[baseline_comparison]
```

**Adversarial categories:** inventory (drop/storm/partial page/cursor loop/same-count replace/authz change); schema (refs, conditionals, enums); lifecycle (stop-during-connect, reconnect-during-ping, late response after settle, disconnect storm); execution (lost ack, delayed commit, dup delivery, crash-after-commit); identity (identical args distinct ops, expired idempotency key); observation (missing traces, incomparable sessions).

**Scale (proposed, not claimed results):** 1k+ catalog mutation sequences; 10k+ deterministic lifecycle schedules; 1k+ mutation histories; 3–5 pinned real clients. Zero observed ≠ zero possible — broader claims need explicit invariants.

Reuse PR #27 scoring only where it stays honest (`selectiveCorrect` only with expectedCauseId); replace skeleton scenarios with live D/F runners.

---

## Where code lives (revised architecture)

```text
src/
  monitor.ts, extension.ts, verifyRecovery.ts, incidents.ts
  runtime/          # NEW: sessionScope, requestLifecycle, catalogScheduler
  integration/      # NEW optional: executionAdapter
packages/
  probe-core/src/
    diagnostics/ schema/   # existing
    inventory/ lifecycle/ recovery/   # NEW pure algorithms
  reliability-bench/       # experiments only — NOT a second product core
```

| Layer | Owns |
| --- | --- |
| probe-core | Compare, witnesses, SM transitions, chooseRecovery |
| src/runtime | Network, timers, concurrency, resource ownership |
| src/integration | Opt-in host call observation |
| reliability-bench | Faults, adapters, independent eval |
| extension + CLI | UX, actionable diagnosis |

No competing abstractions; reuse existing files over duplicates.

---

## Public contributions (after new evidence only)

Minimal repro packs under `reproductions/<name>/` (README, fixture, run, versions, failing/passing traces, analysis). Targets (leads — recheck): Codex [#33266](https://github.com/openai/codex/issues/33266), Claude [#105049](https://github.com/anthropics/claude-code/issues/105049), TS SDK [#2739](https://github.com/modelcontextprotocol/typescript-sdk/issues/2739)/[#2615](https://github.com/modelcontextprotocol/typescript-sdk/issues/2615), spec [#3394](https://github.com/modelcontextprotocol/modelcontextprotocol/issues/3394), Observatory scenarios. Issues-only for Codex/Inspector; TS discuss-first. Follow maintainer AI-disclosure rules.

---

## Immediate implementation order (dependency order, not phases)

1. Pin released Watchdog + PR #27 tip as separate baselines (`reproductions/pins.json`).
2. One dynamic MCP fixture with controllable catalog + independent event log.
3. Reproduce mid-session tool change against unmodified Watchdog.
4. Reproduce notification during in-flight discovery.
5. Implement session ownership + generation fencing (`src/runtime`).
6. Complete pagination in discovery.
7. Notification-driven reconcile + periodic anti-entropy (Solution 1).
8. Validated schema witnesses on existing diff infra → Overview/CLI.
9. Fair race vs poll-only and notify-only; keep/kill ledger.
10. Client reproductions + upstream packs where justified.
11. Same harness → lifecycle faults (Solution 2 complete).
12. Same harness → ambiguous mutations (Solution 3).

No giant architecture doc required before code. Continuous loop continues after each keep: harden with adversarial cases, then next unbroken scenario.

## Explicit non-goals

Phases/week theater · plan-as-breakthrough · new `reliability-core` · LIMBO/Cordon/Temporal clone · inventing lost-response · universal exactly-once · host-cache mind-reading · major SDK migration bundled with catalog rewrite · policy solver before decision-table failure · new extension runtime deps without asking · claiming upstream bugs without independent repro.

## Execution checklist (Issue A)

- [ ] Pin baselines in `reproductions/pins.json`
- [ ] Dynamic catalog fixture + independent event log
- [ ] Reproduce mid-session tool change + notify-during-discovery vs unmodified Watchdog
- [ ] `SessionScope` + generation fencing in `src/runtime`
- [ ] Catalog reconcile engine in `probe-core/inventory` + monitor wire-up
- [ ] Schema witnesses → Overview/CLI dual-truth
- [ ] Fair race vs poll-only / notify-only; keep/kill ledger
- [ ] Lifecycle harness + causal events; storm metrics vs 0.5.18
- [ ] Recovery contracts + `chooseRecovery`; optional execution adapter; SQLite oracle
- [ ] Upstream repro packs only with new independent evidence
