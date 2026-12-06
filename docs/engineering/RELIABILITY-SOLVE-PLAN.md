# Reliability solve plan — three deep capabilities

**Status:** Spec only — execution deferred. Tracking: **[Issue A (#28)](https://github.com/vaibhav11123/mcp-watchdog/issues/28)**. Companion PR: [#29](https://github.com/vaibhav11123/mcp-watchdog/pull/29).

**Baselines:** Watchdog v0.5.18 @ `6503120`; honesty tip [PR #27](https://github.com/vaibhav11123/mcp-watchdog/pull/27) (supersedes #26 evidence fixes). Race against both.

**Progress rule:** Kept mechanisms with independent ground truth — not docs/CI counts alone. This document is the contract for later execution, not a shipped capability.

**Plan freeze:** further expansion of this document has diminishing returns. Remaining refinements below are **engineering rigor for implementation**, not another architecture rewrite. One new minimized repro in a major MCP client beats another ten plan revisions.

**Next valuable step (when executing):** reproduce #43642’s hardest race (notify during in-flight discovery) with barriers → measure detection **and** mitigation → publish evidence.

**Differentiation target (not five products):** (1) cross-layer consistency verification, (2) automated failure discovery + minimize, (3) contract-bounded recovery.

---

## 0. External problem vs Watchdog-local consistency (critical)

Watchdog catalog reconciliation solves consistency within **Watchdog’s own observations**.

Upstream reports (Codex users, etc.) concern consistency within the **host’s model-facing tool catalog**.

These are different systems:

```mermaid
flowchart LR
  server[MCP_server]
  wd[Watchdog_inventory]
  hostProto[Host_protocol_client]
  hostCache[Host_tool_cache]
  modelTools[Model_facing_tools]
  server --> wd
  server --> hostProto
  hostProto --> hostCache
  hostCache --> modelTools
  wd -.->|cannot_directly_observe| hostCache
  wd -.->|cannot_directly_observe| modelTools
```

Even a perfectly synchronized Watchdog catalog does **not** imply Codex/Claude/Inspector stopped using stale tools. Without host-path observation, we risk building an excellent catalog monitor that cannot diagnose the upstream problem we chose.

### 0.1 Observation capability matrix (required for every supported host)

| Observation | Independent probe | Instrumented transport | Host integration |
| --- | --- | --- | --- |
| Server inventory | Yes | Yes | Potentially |
| Host receives notification | No | Yes | Potentially |
| Host reissues discovery | No | Yes | Potentially |
| Updated discovery reaches host | No | Yes | Potentially |
| Model-facing catalog updated | No | No | Where exposed |
| Actual tool invocation | No | Yes | Potentially |

**P0 implementation:** optional **stdio JSON-RPC wrapper** for one supported host that observes traffic **without changing semantics**. Foundation for ambiguous-execution observation later. Default = observe; mutation recovery remains opt-in policy.

Dual-truth product rule unchanged: host inventory / model-facing catalog = `unknown` unless observed via instrumented transport or explicit host export. Never invent.

### 0.2 Instance identity — do not compare two different servers

For stdio, Watchdog’s independent probe can spawn a **separate process** from the host’s. Ten tools in Watchdog’s process vs two in Codex’s can both be correct — the “inconsistency” is introduced by monitoring itself.

| Identity | Must distinguish |
| --- | --- |
| Configuration | Same mcp.json entry / command args |
| Process | OS pid / spawn lineage |
| Server instance | Logical MCP server instance |
| Session | Protocol session / epoch |
| Backend / dataset | Shared controlled backend state (bench) |
| Authorization scope | Principal / cache scope |

**Bench rule:** host and Watchdog probes must share the **same independently controlled backend state** (shared fixture controller), not merely the same config hash. **Product rule:** when equivalence cannot be established, report an **observed difference**, never a **verified inconsistency**.

### 0.3 Stdio wrapper reliability contract

The wrapper is on the live MCP path. A faulty wrapper can cause the failures we claim to solve. Observation-only mode must preserve: JSON-RPC IDs and ordering; bidirectional requests/notifications; backpressure; child termination/exit codes; stdout framing; stderr diagnostics; cancellation; credentials/env boundaries.

**Required comparison:** identical scenarios with vs without wrapper — observable behavior equivalent in observe-only mode modulo measured overhead. Cover large responses, malformed messages, slow consumers, abrupt child death, Watchdog crash. **If observe-only introduces material failures, do not enable active recovery on top of it.**

### 0.4 Outcomes: detection vs mitigation vs prevention

Every major capability must declare which outcome it claims:

| Outcome | Meaning |
| --- | --- |
| Detection | Establishes that a failure occurred |
| Mitigation | Reduces impact via a supported intervention + verified postcondition |
| Prevention | Prevents the failure inside an explicitly supported integration |

Faster detection alone is insufficient if the user still cannot invoke missing tools.

---

## Decision lock

- **Primary eng (when executed):** (1) host-observable async inventory failure as end-to-end driver, (2) catalog reconciliation with multi-property consistency + anti-starvation, (3) session ownership with disposal contracts, then lifecycle harness, then contract-bounded recovery with crash journal. Update private `docs/ops/STATUS.md` / `docs/ops/tasks/todo.md` at execution start. GTM announce HOLD.
- **No new `reliability-core`.** Extend [`packages/probe-core`](../../packages/probe-core) (pure algorithms) + thin `src/runtime/` + optional `src/integration/` (stdio wrapper / execution adapter). Extension/CLI stay the UX surface.
- Continuous OBSERVE→RACE→SHIP remains the operating cadence; each ship is a named algorithm with guarantees below.
- Static inspection findings below are **not** yet runtime-proven bugs. Reproduce before claiming. Upstream issues are **leads** — recheck status/fixes before filing. Prefer discovering **deeper unknown mechanisms** seeded by known issues (§10).
- **Do not** compensate for gaps with another package, research framework, MCP gateway product, LLM-for-every-error, or arbitrary benchmark N without experimental justification.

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

Have already: name fingerprint `detectToolDrift`, `diffTools`, tip `witness.ts` (fragment; unsupported → unknown — shared incomplete validator risk noted in §1.5), soft-stop, incidents/incidentStore, PR #27 FailureBench *skeleton* (labels ≠ live harness).

---

## P0 driver — #43642 hardest race (not “add tools later”)

**Primary seed:** [Codex #43642](https://github.com/openai/codex/issues/43642) — incomplete tool list despite `tools/list_changed` (also #37417, #35583, #33266). Hardest reported shape: a backend becomes available **while the initial `tools/list` is still in flight**, yet the completed response **excludes** that backend’s tools; notification may arrive without a subsequent host re-list. Independent check in-issue: separate JSON-RPC client does re-list after notify. Comment: `on_tool_list_changed` logging-only no-op.

Related leads (recheck): Codex [#33266](https://github.com/openai/codex/issues/33266), Claude [#105049](https://github.com/anthropics/claude-code/issues/105049), Inspector, TS SDK lifecycle.

### Deterministic orderings (sync barriers — no sleep races)

```mermaid
sequenceDiagram
  participant Client
  participant Agg as MCP_aggregator
  Client->>Agg: tools_list_start
  Note over Agg: capture_catalog_A
  Note over Agg: backend_becomes_available
  Agg-->>Client: tools_list_changed
  Agg-->>Client: tools_list_response_old_A
  Note over Client: does_client_discover_again
```

| Scenario | Notification / backend timing |
| --- | --- |
| A | Before initial discovery begins |
| B | **During discovery, before response** (primary #43642 race) |
| C | Immediately after discovery response |
| D | During the next reconciliation |

Drive timing with **explicit synchronization barriers** in the fixture controller (not fixed `sleep`). Shared backend state for host + Watchdog probes (§0.2). Path: `reproductions/tool-inventory-drift/async-aggregator-codex-43642/`.

**E2E questions:** notify reached? re-list issued? full inventory returned? host catalog updated? new tools invocable? Watchdog localizes layer (only if identities comparable)? supported refresh/reconnect verifies postcondition?

### Mitigation candidates (compare, don’t only detect)

| Solution | Tradeoff |
| --- | --- |
| Startup readiness barrier | Delay initial catalog publish until required backends ready (where server integration allows) |
| Verified host refresh | Trigger supported rediscovery/reconnect; verify observable outcome |
| Stable initial catalog | Cooperating servers publish known contracts early; report temporary unavailability honestly |

Measure: startup latency, missing-tool duration, failed invocations, recovery success. Prefer **mitigation/prevention** over detection-only when a supported path exists. First meaningful upstream pack = minimized barrier-controlled Scenario B against real clients.

---

## Solution 1 — Tool-catalog reconciliation engine

**Problem:** Keep an accurate view of a dynamic remote tool catalog under async notifications, misses, reconnects, pagination, and schema change — and **localize** host-side staleness when observation allows — not merely “tool count changed.”

### 1.1 Multi-property observation model (probe-core `inventory/`)

`fresh` ≠ correct. A complete traversal can still splice pages from multiple server versions (A/B/C) into a catalog that **never existed**.

Represent **independent** properties (not a single freshness enum):

| Property | Possible values |
| --- | --- |
| Traversal completeness | `complete` \| `partial` |
| Observation freshness | `within_policy` \| `expired` \| `unknown` |
| Snapshot consistency | `server_guaranteed` \| `apparently_stable` \| `unverified` |
| Authorization comparability | `equivalent` \| `different` \| `unknown` |
| Notification coverage | `subscribed` \| `polling_only` \| `unsupported` \| `unknown` |
| Observation source | `watchdog_probe` \| `host_protocol` \| `host_inventory` \| `unknown` |

```ts
type CatalogObservation = {
  serverId: string;
  sessionEpoch: number;
  principalScope: string;
  protocolVersion: string;
  generation: number;
  observedAt: number;
  completeness: 'complete' | 'partial';
  freshness: 'within_policy' | 'expired' | 'unknown';
  snapshotConsistency: 'server_guaranteed' | 'apparently_stable' | 'unverified';
  authComparability: 'equivalent' | 'different' | 'unknown';
  notificationCoverage: 'subscribed' | 'polling_only' | 'unsupported' | 'unknown';
  source: 'watchdog_probe' | 'host_protocol' | 'host_inventory' | 'unknown';
  catalogHash?: string;
  tools: ToolDefinition[];
};
```

Never call two catalogs “inconsistent” across different user/session/permission scopes (critical for remote MCP; public vs private cache scopes in newer MCP). Completing pagination **does not** imply atomic snapshot consistency.

**Guarantee table (what Watchdog may claim):**

| Server capability | Watchdog may claim |
| --- | --- |
| Stable catalog + successful full discovery + no mid-traversal notify | Complete traversal; consistency at most `apparently_stable` unless server offers snapshot guarantees |
| `list_changed` supported and subscribed | Fast invalidation; still need anti-entropy for loss |
| Mid-pagination mutation without snapshot API | `unverified` / inconclusive; retry; **no** false removals from partial pages |
| Auth/principal change | Re-scope; do not reuse prior catalog across non-equivalent auth |
| Host path not instrumented | Host/model-facing = `unknown`; diagnose Watchdog-side only |

### 1.2 Algorithm: notify invalidation + anti-entropy + generation fence + anti-starvation

**Why:** Pure poll = slow/expensive. Pure notify = lossy. Hybrid with generations rejects ABA stale commits.

```mermaid
flowchart TD
  notify[list_changed_or_capability] --> invalidate[bump_generation_mark_stale]
  invalidate --> sched[coalesce_debounce_single_inflight]
  periodic[bounded_periodic_refresh] --> sched
  reconnect[session_reconnect] --> sched
  dirty[dirty_flag_followup] --> sched
  sched --> fetch[fetchAllToolPages]
  fetch --> epochOk{epoch_current?}
  epochOk -->|no| obsolete[return_obsolete_dispose]
  epochOk -->|yes| genOk{generation_unchanged?}
  genOk -->|no| retryOrStarve{budget_remaining?}
  retryOrStarve -->|yes| retry[return_retry_required]
  retryOrStarve -->|no| unstable[diagnose_unstable_catalog]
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
  // snapshotConsistency remains unverified unless server-guaranteed
  const diff = compareCatalogs(session.lastCommittedCatalog, snapshot);
  commitCatalog(snapshot, diff);
  return 'committed';
}
```

On notification: `catalogGeneration++`; mark stale; `scheduleReconciliation()` (trailing-edge debounce, max wait, bound retries, **one in-flight**, no out-of-order commits).

**Race example (must pass tests):** discover A starts → server→B + notify → A completes late → **reject** → discover B → **commit**.

#### Safety vs liveness (anti-starvation)

Continuous register/notify storms can invalidate forever (start → notify → reject → restart). Separate **safety** from **liveness**:

| Control | Role |
| --- | --- |
| Trailing-edge debounce | Combine bursts |
| Maximum wait before reconcile attempt | Bound scheduling delay \(D\) |
| Bounded discovery retries + per-server request budget | Prevent infinite restart |
| Dirty flag → exactly one follow-up reconcile | Catch changes during successful commit path |
| `unstable-catalog` diagnosis | Report non-convergence instead of pretending |

**Conditional convergence** (under stated assumptions only — stable reachable catalog, successful discovery, enough stability):

\[
T_{\text{convergence}} \leq P + D + R
\]

- \(P\) = maximum fallback polling interval  
- \(D\) = maximum scheduling delay (include pre-existing in-flight work wait)  
- \(R\) = bounded successful discovery time (include retry backoff + rate-limit delays)  

The bound is invalid unless those costs are folded into \(D\) and \(R\). If the server never stabilizes, Watchdog reports **unstable catalog** — it does **not** claim eventual convergence.

**Narrow formal properties** (executable reference model first; TLA+ only if crash/concurrency histories overwhelm it — model the hard algorithms, not the whole extension):

| Property | Guarantee under specified assumptions |
| --- | --- |
| Catalog safety | Invalidated observations cannot overwrite the current catalog |
| Conditional convergence | Stable reachable server → reconciled observation within the defined bound |
| Recovery safety | No permitted recovery action introduces an additional prohibited effect under the modeled contract |

### 1.3 Protocol capability adapter (no major SDK bump in same change)

Stay on declared `@modelcontextprotocol/sdk` 1.x. Small adapter table:

| Capability | Behavior |
| --- | --- |
| Legacy list_changed | Existing notification path |
| Newer subscription-aware MCP | Adapter when available |
| No notifications | Bounded periodic reconcile only |
| Cache scope/expiry hints | Honor with local freshness policy; never treat private/public scopes as globally comparable |

Do **not** couple a major SDK migration with catalog correctness.

### 1.4 Pagination (`fetchAllToolPages`)

Follow cursors; detect loops; page/tool/time budgets; reject conflicting duplicate tool defs in one traversal; invalidate traversal if relevant notify arrives mid-fetch; **never** treat partial inventory as tool removals. Mid-pagination mutation without snapshot consistency → retry / instability / `unverified` — no false atomic catalog claim.

### 1.5 Schema witnesses — independent reference validator (P1)

**Risk:** if witness *generator* and *validator* share the same incomplete JSON Schema interpretation, both can agree on an incorrect “proof.” Tip `witness.ts` fragment validator is necessary but not sufficient alone.

**Pipeline:**

```mermaid
flowchart TD
  schemas[old_and_new_schemas] --> gen[candidate_generator]
  gen --> ref[independent_standards_validator]
  ref --> check{old_accepts_and_new_rejects?}
  check -->|yes| min[minimize_counterexample]
  check -->|no| discard[discard_candidate]
  min --> publish[publish_BREAKING_PROVEN]
```

Requirements:

- Use an **established** JSON Schema validator as the reference oracle (not two copies of our fragment logic). Pin dialect; **disable unapproved remote `$ref` fetches**; distinguish validator errors from incompatibility.
- Verdicts: `BREAKING_PROVEN` \| `COMPATIBLE_PROVEN` (supported fragment inclusion only) \| `INCONCLUSIVE`. No counterexample ≠ general compatibility.
- Generator: boundaries, required/optional flips, enum/const, length bounds; minimize CE.

**Change classes (not all are “proven breaks”):**

| Change | Impact |
| --- | --- |
| Input schema narrowing | Existing valid invocations may break → witness pipeline |
| Output schema widening | Consumers may see unexpected results |
| Tool removal | Workflows become impossible |
| Behavioral change | Same schema, different effects → needs empirical tests |
| Description change | Agent tool selection may change |
| Annotation change | Recovery/safety assumptions may invalidate |

Only claim `BREAKING_PROVEN` where the counterexample pipeline succeeds. Behavioral/description/annotation → separate empirical or advisory paths.

### 1.6 Product surface

Overview / CLI dual-truth: transport state; server catalog (count + completeness/freshness/snapshotConsistency/notificationCoverage); host / model-facing catalog unknown|observed; proven breaking count + concrete sentence; localization of discrepancy when host path instrumented (e.g. “server 10 tools; host last list 2; notify seen; no re-list”). Fix+Verify = refresh where supported then **re-list postcondition**. Soft-stop remains advisory until reconcile commits evidence.

### 1.7 Catalog acceptance targets

| Metric | Target |
| --- | --- |
| Stale-generation commits | 0 in scheduling suite |
| Proven-breaking false positives | 0 on corpus validated by reference oracle |
| Partial page → false removals | 0 |
| Starvation under continuous notify | Bounded; ends in commit, budget exhaust, or `unstable-catalog` |
| Detection latency vs fixed poll | Better at comparable RPC overhead |
| Host invent | Never |

Baselines: released Watchdog, fixed-interval poll, notify-only, hybrid (this engine); plus host-path observation on/off for the #43642-class fixture.

---

## Solution 2 — Session-scoped request lifecycle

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

### 2.2 Disposal / cleanup contract (required semantics)

Defining the interface is insufficient. Exact behaviors:

| Situation | Required behavior |
| --- | --- |
| Connection completes after shutdown | Dispose the obsolete session’s client |
| Client close hangs | Bound shutdown; report `cleanup: unverified` |
| Old retry timer fires | Reject before creating network activity |
| Transport reconnect continues | Cancel/close owning transport where supported |
| Old session publishes discovery | Reject before any shared mutation |
| Cleanup called twice | Disposal idempotent |
| New session starts during cleanup | Old cleanup must not affect the new session |

Add a small **executable state-machine model**; compare randomized implementation schedules against it. **Mutation tests** deliberately remove generation checks, cancellation, and timer cleanup — the suite must fail when those guards are deleted. That is stronger evidence than “N scheduling tests passed.”

### 2.3 Coupled deadlines

Watchdog-owned deadline: settle logical request → cancel where supported → cancel request timers → block request-scoped reconnect → release owned resources → record whether cleanup confirmed. If SDK/server ignores cancel → first-class diagnosis (`cleanup: unverified`), not assumed success.

### 2.4 Separate state machines

| Machine | Example states |
| --- | --- |
| Transport | connecting / open / reconnecting / closed |
| Request | pending / completed / timed_out / cancelled |
| Execution outcome | confirmed_success / confirmed_failure / unknown |
| Recovery | not_attempted / in_progress / verified / unresolved |
| Resource cleanup | pending / released / unverified |

Express: “request timed out; transport closed; server execution unknown.”

### 2.5 Causal recorder (extend `src/incidents.ts`)

`ReliabilityEvent`: eventId, serverId, sessionEpoch, requestId?, parentEventId?, monotonicTimeNs, typed edges (`request.sent`, `request.timeout`, `transport.closed`, `cancel.requested`, `response.received`, `retry.scheduled`, `resource.released`, …). Bounded ring; redact secrets; no cross-process total-order claims.

### 2.6 Adversarial scheduling + lifecycle acceptance

Permute: start, connect-complete, ping-start, timeout, cancel, reconnect, late-response, stop — fake clocks + controllable promises; then child-process/HTTP integration. Invariants: obsolete scope never mutates current state; owned timers terminal; logical request settles ≤1; late completions cannot resurrect invalidated sessions; verifyRecovery cannot use pre-recovery evidence. Reconnect storms: memory/orphans vs 0.5.18.

| Metric | Target |
| --- | --- |
| Unreleased Watchdog-owned resources after bounded shutdown | 0 in supported integrations |
| Late overwrite of newer session state | 0 in suite |
| Orphan reconnect after logical settle | Diagnosed; not silent |
| Mutation tests removing generation/cancel/timer guards | Suite detects regression |

Baselines: released Watchdog, PR #27 tip, native SDK, session-scoped cancellation.

---

## Solution 3 — Safe recovery of ambiguous mutating ops

**Problem:** Timeout observation is compatible with {not received, pending, committed, failed}. Retries without contracts trade liveness for duplicates.

### 3.1 Belief sets (not LLM confidence)

\(B\) = possible worlds. New reliable evidence eliminates contradictions. Show impossibility boundary in product when \(B\) still contains both “zero writes” and “one write” under identical timeout observation ([LIMBO](https://arxiv.org/abs/2609.29095) / [#3394](https://github.com/modelcontextprotocol/modelcontextprotocol/issues/3394) as prior art — not invention).

### 3.2 `RecoveryContract` + stable operation identity

Effect read|write|unknown; optional atomic idempotency (retention, scope); status lookup consistency; boundedExecutionMs; provenance declared|configured|verified. `idempotentHint` alone never authorizes auto-retry. Logical op id ≠ JSON-RPC request id; **do not** hash tool+args as op identity (legitimate repeats collide).

**Host retry vs new intentional op:** a proxy cannot reliably distinguish them without explicit identity or host contract. Identical arguments are insufficient — **abstain** from automatic deduplication when intent is ambiguous.

**Cross-layer contract preservation:** provider `idempotentHint` / RecoveryContract can be lost between Agent harness → Watchdog adapter → MCP gateway → MCP server → external API. Before claiming safe retry, answer: same op identity on every retry? gateway forwards idempotency key? external API enforces atomic dedupe with effects? survives process restart? key can expire while old attempt in flight? auth can change before recovery? original result reconstructible? Add a **cross-layer contract preservation** bench — do not infer end-to-end safety from one layer’s declaration.

### 3.3 Crash-consistent write-ahead operation journal (P1, before enabling mutation recovery)

Independent SQLite effect oracle ≠ Watchdog’s own durable memory across crash.

Failure mode: intercept mutating request → server executes → Watchdog crashes before recording → restart → host retries → Watchdog has no memory of the original op.

```mermaid
sequenceDiagram
  participant Host
  participant Watchdog
  participant Journal
  participant Server
  Host->>Watchdog: logical_operation
  Watchdog->>Journal: persist_operation_identity
  Journal-->>Watchdog: durable_ack
  Watchdog->>Server: forward_operation
  Server-->>Watchdog: result
  Watchdog->>Journal: persist_evidence
  Watchdog-->>Host: return_result
```

Journal must preserve: logical operation identity; provider idempotency key where supported; attempt history; contract version + authorization scope; dispatch/recovery evidence; unresolved state across process restart. Also handle crash **between** journal commit and send. Redact secrets; bound retention.

### 3.4 Opt-in execution adapter (`src/integration/`)

Builds on §0 stdio wrapper. One supported client + one transport first; observe-by-default; mutation recovery requires explicit policy opt-in; preserve auth/capabilities.

### 3.5 Deterministic `chooseRecovery` (probe-core `recovery/`)

Priority: verifiedCommitted → reconcile-success; authoritative non-execution + no pending can commit → retry; valid atomic idempotency → retry-same-operation-key; trusted status lookup → query; else **abstain** with reason. Bound by op identity, auth, retention, retry budget, evidence, journal state after restart.

**Bounded policy solver** (\(V_h(B)\)) only if measured cases show the decision table insufficient — otherwise table wins.

### 3.6 Recovery acceptance

| Metric | Target |
| --- | --- |
| Duplicate external effects under trusted atomic idempotency | 0 in tested histories |
| False success | 0 |
| Unresolved | Explicit, never counted success |
| Verified completion | Beat never-retry where contracts allow |
| Crash mid-flight without journal | Must not enable auto mutation recovery |

Baselines: no retry, always retry, exp backoff, provider idempotency, hand-authored safe recovery, Watchdog recovery. Oracle = independent effect ledger — not Watchdog opinion.

---

## Experimental system (fair protocol; evaluator ≠ Watchdog)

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
  hostWrap[optional_stdio_wrapper] --> traces
  ledger --> eval[independent_evaluator]
  traces --> eval
  eval --> compare[baseline_comparison]
```

### Predeclared evaluation protocol (P1)

Sample counts alone are not methodology. Record for every comparative run:

| Measurement | Why |
| --- | --- |
| Number of independent scenarios | Repeated seeds ≠ independent problem classes |
| Recall and precision | Flagging everything is not useful detection |
| Abstention rate | Unknown must stay visible |
| Verified completion | Blocking everything looks “safe” |
| Confidence intervals | Avoid overinterpreting small N |
| Fault distribution | Results depend on which failures dominate |
| Held-out real implementations | Prevent fixture-only engineering |
| Baseline configurations | Fair comparisons |
| Observer overhead | Instrumentation changes timing/behavior |

**Do not claim formal safety from passing randomized tests alone.** Example: 0 violations in 1000 independent trials ⇒ approximate 95% binomial upper bound \(p \lesssim 3/1000 = 0.003\) (~0.3%), not \(p = 0\).

**Adversarial categories:** inventory (drop/storm/partial page/cursor loop/same-count replace/authz change/async aggregator); schema (refs, conditionals, enums); lifecycle (stop-during-connect, reconnect-during-ping, late response after settle, disconnect storm); execution (lost ack, delayed commit, dup delivery, crash-after-commit, journal crash); identity (identical args distinct ops, expired idempotency key, host retry vs new op); observation (missing traces, incomparable sessions, host path dark).

**Scale (proposed, not claimed results):** 1k+ catalog mutation sequences; 10k+ deterministic lifecycle schedules; 1k+ mutation histories; 3–5 pinned real clients; plus mutation tests of ownership guards. Zero observed ≠ zero possible — broader claims need explicit invariants.

Reuse PR #27 scoring only where honest (`selectiveCorrect` only with expectedCauseId); replace skeleton scenarios with live D/F + #43642 Scenario A–D runners.

### Model-based failure discovery (inside reliability-bench)

Not only hand scenarios. Define ops: `connect`, `register_tool`, `remove_tool`, `begin_discovery`, `deliver_notification`, `drop_notification`, `complete_discovery`, `timeout`, `change_credentials`, `disconnect`, `reconnect`. Generate valid sequences against the real implementation; check independent invariants; **automatically minimize** failing sequences (e.g. 187 events → 5: start discovery → disconnect → reconnect → late old discovery → stale overwrite). This is how we find previously unknown mechanisms, not only confirm #43642.

---

## Real-world deployment feedback loop (P2)

Watchdog already has substantial reported downloads. Optional privacy-preserving workflow:

- Export anonymized incident  
- Review minimal reproduction package  
- Voluntarily submit reproducible failures  
- Test a corrected Watchdog build  
- Confirm whether the original problem resolved  

**No** automatic collection of tool arguments, secrets, or private server responses. Goal: real failure distributions beyond hand-designed scenarios; product adoption of reliability features.

---

## Deeper mechanisms (hypotheses to test — not claimed discoveries)

Known issues are seeds for **previously unknown** failure mechanisms:

| Known initial problem | Deeper investigation hypothesis |
| --- | --- |
| Notification ignored | Notify accepted but older async discovery overwrites the new catalog |
| Request timeout | Timeout + reconnect compose into orphan request lifecycle |
| Unsafe retry | Idempotency identity survives one layer but disappears at another |
| Schema changed | Apparently compatible input changes invalidate prior workflows |
| Server reconnects | Authorization changes cause inappropriate catalog reuse across contexts |

Upstream packs should include minimized counterexample, RCA, and regression test or verified mitigation — not a restatement of the original report.

---

## Where code lives

```text
src/
  monitor.ts, extension.ts, verifyRecovery.ts, incidents.ts
  runtime/          # sessionScope, requestLifecycle, catalogScheduler
  integration/      # optional: stdioObserveWrapper, executionAdapter, opJournal
packages/
  probe-core/src/
    diagnostics/ schema/
    inventory/ lifecycle/ recovery/
  reliability-bench/
reproductions/ reports/
```

| Layer | Owns |
| --- | --- |
| probe-core | Compare, witnesses, SM transitions, chooseRecovery, consistency property types |
| src/runtime | Network, timers, concurrency, resource ownership, disposal contracts |
| src/integration | Opt-in host traffic observation, journal, mutation policy |
| reliability-bench | Faults, adapters, independent eval, predeclared metrics |
| extension + CLI | UX, dual-truth, localization sentences |

No competing abstractions; reuse existing files over duplicates.

---

## Public contributions (after new evidence only)

Minimal repro packs under `reproductions/<name>/`. Targets (leads — recheck): Codex [#43642](https://github.com/openai/codex/issues/43642) / [#33266](https://github.com/openai/codex/issues/33266), Claude [#105049](https://github.com/anthropics/claude-code/issues/105049), TS SDK [#2739](https://github.com/modelcontextprotocol/typescript-sdk/issues/2739)/[#2615](https://github.com/modelcontextprotocol/typescript-sdk/issues/2615), spec [#3394](https://github.com/modelcontextprotocol/modelcontextprotocol/issues/3394), Observatory. Issues-only for Codex/Inspector; TS discuss-first. Follow maintainer AI-disclosure rules.

---

## Engineering execution checklist (Issue A — do this, stop planning)

0. [ ] Reproduce #43642 with **notification-during-discovery** barriers (scenarios A–D); shared backend identity for probes.
1. [ ] Establish comparable server / session / authorization identities; never claim verified inconsistency without them.
2. [ ] Build and validate **observation-only** stdio wrapper (with-vs-without equivalence); no active recovery until it passes.
3. [ ] Implement catalog reconciliation + test an **actual mitigation** (readiness barrier / verified host refresh / stable initial catalog); measure latency + missing-tool duration.
4. [ ] Generate and **minimize** adversarial event sequences (model-based ops); mutation-test ownership guards.
5. [ ] Publish genuinely new upstream evidence (minimized counterexample + RCA), not a restatement of #43642.
6. [ ] Extend the same validated infrastructure into lifecycle storms and contract-bounded ambiguous recovery (journal + cross-layer preservation tests first).

Supporting detail (when the above needs them): multi-property observation, anti-starvation + corrected \(T_{convergence}\), reference-oracle witnesses, session disposal contracts, predeclared bench metrics, crash journal, voluntary user export (P2).

---

## Falsification — when to abandon preferred mechanisms

| Hypothesis | Reject if… |
| --- | --- |
| Hybrid catalog reconcile is better | Basic polling matches detection latency and overhead |
| Semantic witnesses are useful | Coverage too low to justify complexity |
| Lifecycle tracking improves reliability | Adds diagnosis but does not reduce cleanup failures or stale updates |
| Recovery decision engine adds value | Simple provider idempotency matches safety + completion |
| Host instrumentation helps developers | Cannot localize real host failures without unacceptable install/perf cost |

Negative findings are product outcomes. Do not keep sophisticated mechanisms because they sound impressive.

## Explicit non-goals

Phases/week theater · plan-as-breakthrough · further plan expansion · new `reliability-core` · generic workflow engine · separate MCP gateway product · LLM diagnose-everything · LIMBO/Cordon/Temporal clone · inventing lost-response · universal exactly-once · host-cache mind-reading · comparing unequal stdio processes as verified inconsistency · major SDK migration bundled with catalog rewrite · policy solver before decision-table failure · claiming \(p=0\) from finite tests · claiming upstream bugs without independent repro · active recovery on a wrapper that fails observe-only equivalence.
