# Reliability solve plan — flagship contribution

**Status:** First vertical slice **complete, 9/9 gates resolved** (historical Codex #43642 check resolved in [`MCP-002`](../../reproductions/MCP-002/): at `0.153.4` the thread-scoped status catalog converges 3/3 under the shared-truth fixture; `v0.6.0` shipped with `CatalogGuardBridge`, protocol-revision coverage, `INV-1`..`INV-6` mutation suite, V1–V3/E2E proofs; upstream findings filed in [`anthropics/claude-code#114451`](https://github.com/anthropics/claude-code/issues/114451) and [`openai/codex#66039`](https://github.com/openai/codex/issues/66039)). Tracking: **[Issue A (#28)](https://github.com/vaibhav11123/mcp-watchdog/issues/28)**, closed with the [shipped summary](https://github.com/vaibhav11123/mcp-watchdog/issues/28#issuecomment-8100873844). Baseline PR: [#29](https://github.com/vaibhav11123/mcp-watchdog/pull/29).

**Baselines:** Watchdog v0.5.18 @ `6503120`; honesty tip [PR #27](https://github.com/vaibhav11123/mcp-watchdog/pull/27) (supersedes #26 evidence fixes). Race against both.

## Flagship: automated cross-layer MCP failure discovery and recovery verification

Catalog reconciliation, session lifecycle, and contract-bounded recovery are **not three equal products**. They are mechanisms under one capability that serious MCP / agent-infra engineers would use, investigate, or build upon:

**Watchdog generates adversarial execution sequences, discovers reliability violations, localizes the responsible component, minimizes the failure history, and verifies supported recovery actions** — across real clients/SDKs, with independent ground truth.

| Ordinary direction | Flagship direction |
| --- | --- |
| Monitor known failures | Discover previously unknown failures |
| Classify errors | Establish causal evidence (incl. counterfactual interventions) |
| Generate diagnostic logs | Generate minimal executable reproductions |
| Recommend fixes | Verify that fixes resolve the original failure |
| Test our implementation | Test interoperability across real implementations |

**Optimize the project for this outcome:** an issue in an important AI-infra repo where a maintainer independently runs our reproduction, understands a failure they could not explain, and uses it to fix the bug — not for an enormous Watchdog repository.

**Progress / strong metrics (not vanity):** previously unknown failures discovered; upstream adoption of findings or regression tests; independently verified interop coverage; diagnostic precision / recall / abstention; safely completed ops vs baselines; developers who resolve real incidents; minutes for an independent engineer to reproduce a finding. Weak: test counts, PR counts, download counts, doc length.

**HARD FREEZE:** stop expanding the feature set and stop lengthening this document for its own sake. The plan is strong as a **proposal**; it is not yet a **demonstrated** contribution. Remaining work below closes fundamental gaps that could invalidate the whole approach — then execute the **first vertical slice** (§First milestone). One real counterexample > another rewrite.

**vs MCP Failure Observatory / conformance:** matrices and protocol suites already exist. Watchdog must beat simpler baselines under equal budget (§Compete discovery) or simplify.

---

## Fundamental gaps (must close — not more features)

| Gap | Severity | Required change |
| --- | --- | --- |
| Independent correctness oracle underspecified | Critical | Multi-layer history check; Watchdog diagnosis never ground truth |
| Real-client automation not demonstrated | Critical | Working adapters **before** full framework |
| Fault generation too abstract | Critical | Concrete exploration algorithms + discovery metrics |
| Deterministic replay not guaranteed | Critical | Record scheduling decisions, not only RNG seeds |
| No proven advantage vs existing tools | High | Equal-budget comparison vs conformance / handwritten / random |
| Real-world workloads insufficient | High | Full agent workflows A–C, not only single RPCs |
| Watchdog production reliability | High | Soak/fault self-tests; isolation of upstream binaries |
| No independent external validation | High | Maintainer/user reproduction of findings |
| Continuous testing security & cost | High | Disposable envs; no repo secrets; execution budgets |

### Independent oracle that cannot lie (Jepsen principle)

Filesystem “final contents look right” **misses duplicate execution** (write → lost ack → retry → same bytes twice). Collect **histories** under fault injection; check correctness criteria **independently** of Watchdog’s diagnosis.

| Layer | Evidence |
| --- | --- |
| Protocol | Actual requests/responses (sanitized) |
| Execution | Independent server-side operation ledger |
| External state | Filesystem, DB rows, Git objects |
| Host | Observed tool registry / actual invocation (when instrumented) |
| Resources | Processes, sockets, timers, memory |

Missing layers → **inconclusive**, never invent success. Borrow Jepsen’s history-check idea; do not rebuild Jepsen.

### How we discover new bugs (algorithms, not slogans)

Implement **four generators** and compare under equal budgets:

| Approach | Purpose |
| --- | --- |
| Random event generation | Simple baseline |
| State-machine-guided | Valid but unusual histories |
| Coverage-guided | Prefer unexplored transitions/combos |
| Differential-guided | Prefer scenarios where real impls diverge |

Retain sequences that expose new transitions, divergences, or invariant hits. Example: known `Discover → Notify → Stale response` vs generated `Discover → Notify → Reconnect → New discovery → Old response → Commit`.

**Discovery metrics:** unique confirmed failures / 1k executions; / compute-hour; time-to-first-discovery; % successfully re-reproduced; complexity reduction after minimize.

### Deterministic vs real-implementation modes

A RNG seed alone does **not** replay third-party binaries (threads, OS scheduling, timers, callbacks, model decisions). FoundationDB-style exact sim needs a controlled environment we do **not** have over Codex/Claude.

| | Deterministic mode | Real implementation mode |
| --- | --- | --- |
| Target | Watchdog core + controllable adapters | Actual client binaries + servers |
| Scheduling | Controlled clock + barriers | Recorded external event ordering |
| Replay | Exact where supported | Statistical + **trace-guided** replay |
| Purpose | Exhaustive correctness of our core | Real interop failure discovery |

Every failure stores **seed + scheduling decisions** (barrier script), e.g. wait for `tools/list` → capture A → register B → deliver notify → release discovery response → reconnect → release delayed response. Barriers drive repro; sleeps do not.

### Finding classification (avoid bad upstream issues)

Spec language (e.g. servers *should* send list_changed) does **not** alone prove every client must refresh model-facing catalogs within a deadline. Classify each finding:

| Classification | Required evidence |
| --- | --- |
| Protocol violation | Exact negotiated-revision requirement violated |
| Implementation defect | Documented/established behavior contradicted |
| Interoperability problem | Individually valid components fail when combined |
| Product limitation | Expected behavior unsupported |
| Inconclusive | Insufficient evidence |

Always cite negotiated protocol revision + applicable requirement.

### End-to-end agent workloads (not only RPCs)

| Workload | Inject | Measure |
| --- | --- | --- |
| A — Dynamic coding env | Catalog changes during discovery | Task completion, missing-tool duration, unnecessary restarts, final code correctness |
| B — Interrupted app workflow | Response loss after confirmed commit | Duplicates, completed tasks, unsafe retries, unresolved ops |
| C — Long-running session | Reconnect storms, delayed responses | Resource leaks, completion, recovery latency, stale session state |

### Equal-budget discovery bake-off (falsify ourselves)

Held-out historical bugs whose sequences are **not** fed to the generator. Same budget for: official MCP conformance (applicable suite) · handwritten integration tests · random fault injection · Watchdog guided discovery. Question: more distinct reliability failures, fewer executions, more useful repros? If no → simplify/change algorithm.

### Watchdog must survive its own failures (release gate)

Wrapper must not add latency leaks, orphan children, backpressure blocks, lost messages on full buffers, or kill MCP on Watchdog crash. Soak 24h/72h; forced terminations; high concurrency; large messages; slow consumers; full buffers; multi-server failures. Measure p50/p95/p99 overhead, CPU, peak mem, process count, message integrity. Continuous upstream runs: disposable envs; **no** repo credentials / personal files / unrelated secrets; hard execution budgets.

### Recoverability — what we can actually control

| Failure | Watchdog may |
| --- | --- |
| Stale Watchdog inventory | Reconcile directly |
| Stale third-party host inventory | Trigger **supported** refresh + verify; else diagnose only |
| Watchdog request leaking resources | Dispose owned session resources |
| Third-party SDK leaking resources | Diagnose + propose upstream patch |
| Confirmed duplicate-write risk | Block unsupported auto-retries |
| Unknown external execution | Abstain or status-lookup reconcile |

No honest promise of automatic host recovery without an exposed refresh/control surface.

---

## First engineering milestone (execute this; defer the rest)

**Do not** build full multi-client infra, recovery engine, interactive explorer, and continuous monitoring before this vertical slice works.

Acceptance (verified on `MCP-002`, `MCP-003`, `reports/raw/live-differential-model-facing.json`, `reports/raw/equal-budget-bakeoff.json`, `reports/raw/four-way-mitigation.json`):

- [x] Execute **two** actual MCP client implementations (verified real CLI binaries **Codex `0.174.0`**, **Claude Code `2.1.337`**, **Gemini CLI `0.72.0`**, plus historical **`Codex 0.153.4`** status check in `MCP-002` and `@modelcontextprotocol/sdk` `1.32.2` modeled schedules; complementary `@modelcontextprotocol/conformance` `0.1.16` baseline)
- [x] Independently reproduce a historical upstream failure — resolved as a bounded negative for Codex #43642 @ `0.153.4`: under the shared-truth fixture with ack-proven Scenario B ordering, the thread-scoped status catalog converges 3/3 ([`reproductions/MCP-002/`](../../reproductions/MCP-002/), [`bounded-negative-live-codex.md`](../../reproductions/MCP-002/bounded-negative-live-codex.md)). The earlier per-process-fixture FAIL is superseded and kept for audit in [`reports/raw/superseded/2026-12-06-per-process-fixture/`](../../reports/raw/superseded/2026-12-06-per-process-fixture/). Closed with [Issue A (#28)](https://github.com/vaibhav11123/mcp-watchdog/issues/28).
- [x] Run the experiment on **current** releases (Codex `0.174.0` default vs `--enable mcp_tool_list_changed` + `MCP-004` prewarm abort, Claude Code `2.1.337` Scenarios B & E FAIL / C, D, `mid_tool_use` PASS, Gemini CLI `0.72.0` B/C/D/E PASS, TS SDK `1.32.2` modeled B–G across `2024-11-05`..`2026-07-28`, Conformance `0.1.16`)
- [x] Record and replay event ordering (seed + barrier schedule + full `RunProvenance` + protocol revision/`subscriptions/listen`: `reports/raw/live-codex-cat02-<version>-schedule-seed{1,2,3}.json`, `replay_rate: 1.0`)
- [x] Generate previously unexplored variations automatically (all four generators implemented: `random`, `state_machine`, `coverage_guided`, `differential` across 6 modeled invariant classes + single-condition mutation kills in `test/unit/reliability-bench/guardMutations.test.ts` + independent `ajv` witness oracle in `test/unit/schema-witness-oracle.test.ts`)
- [x] Minimize at least one confirmed failure (`ddmin` preserves `failureFingerprint` cleanly across all 6 modeled classes + minimal Scenario B/E schedules)
- [x] Verify a mitigation or candidate fix (4-way verified `CatalogGuardBridge` in `packages/probe-core/src/guard/catalogGuard.ts`: off FAIL → Guard ON PASS → Guard removed FAIL → unrelated PASS across `Codex 0.174.0 DEFAULT`, `Claude Code 2.1.337`, and `TS SDK 1.32.2`, plus opt-in reversible VS Code `McpServerDefinitionProvider` & `.vscode/mcp.json` / `.cursor/mcp.json` product routing verified end-to-end)
- [x] Produce a standalone `MCP-NNN` reproduction another engineer can run (`reproductions/MCP-001/`, `MCP-002/`, `MCP-003/`, `MCP-004/`)
- [x] Measure Watchdog contribution vs baselines in the deterministic harness (`30` seeded campaigns × `400` execs/method over frozen `known: 2` vs `heldOut: 4` corpora with 95% CIs and `0%` guarded FPs; `@modelcontextprotocol/conformance` `0.1.16` reported separately under `complementarySpecCheck`, never ranked against race generators)

Inspiration (principles, not clones): FoundationDB deterministic sim · Jepsen independent histories · MCP Conformance version-aware checks · Observatory inspectable evidence.

---

## Continuous testing against real MCP implementations (flagship operations)

**Hard rule:** install and execute **actual released** Codex / Claude Code / official SDKs / Inspector — not mocks that pretend to be them. Pin historical + current stable + upstream tip where available. Prefer local/protocol experiments without paid LLM calls; reserve authenticated Codex/Claude Code runs for verifying **model-facing** tool availability.

### Real client / SDK targets

| Target | Investigate | Priority |
| --- | --- | --- |
| OpenAI Codex | Stale catalogs, async discovery, reconnect | P0 |
| Anthropic Claude Code | Dynamic discovery, stale schemas, session recovery | P0 |
| Official MCP TypeScript SDK | Cancel, transport lifecycle, pagination | P0 |
| Official MCP Python SDK | Cross-impl consistency + lifecycle | P1 |
| Google Gemini CLI | Dynamic discovery; useful contrast (`refreshTools` on notify in source — compare whether notify-handling alone solves races vs stale async responses) | P1 |
| MCP Inspector | Independent protocol / client behavior | P1 |
| Official Go MCP SDK | Cross-language interop | P2 |

### Upstream leads (documented reports — not Watchdog discoveries; re-verify on current releases)

| Issue | Reported failure | Watchdog test focus |
| --- | --- | --- |
| [Codex #43642](https://github.com/openai/codex/issues/43642) | Tools appear during startup but stay invisible | Discovery ordering + cache invalidation |
| [Claude Code #79826](https://github.com/anthropics/claude-code/issues/79826) (closed as duplicate — still useful seed) | Dynamic tools unavailable until session restart | Catalog reconcile in active session |
| [Claude Code #108596](https://github.com/anthropics/claude-code/issues/108596) | Hosted MCP proxy serves cached catalogs despite refresh; direct HTTP refreshes | Cross-layer cache inconsistency |
| [TS SDK #2739](https://github.com/modelcontextprotocol/typescript-sdk/issues/2739) | Requests pending after response stream ends | Request lifecycle settlement |
| [TS SDK #2615](https://github.com/modelcontextprotocol/typescript-sdk/issues/2615) | Transport reconnect continues after request timeout | Resource ownership / cancellation |

Also: Codex [#33266](https://github.com/openai/codex/issues/33266), Claude [#105049](https://github.com/anthropics/claude-code/issues/105049), spec [#3394](https://github.com/modelcontextprotocol/modelcontextprotocol/issues/3394).

### Worked procedure: discover a Codex bug (#43642)

1. Install reported-affected Codex **`0.153.4`** and current stable; configure against an MCP aggregator whose backend registration we control (shared backend identity with any Watchdog probe).
2. Barrier-control Scenario B: `tools/list` starts → capture catalog A → register backend tool → emit `tools/list_changed` → return old catalog A → observe whether Codex re-lists / refreshes model-facing tools.
3. Auto ledger (illustrative columns, not measured claims): server registered new tool? notify reached host boundary? host re-list observed? independent catalog has tool? model-facing refreshed?
4. Counterfactual: reverse notify vs discovery-completion order.
5. Same scenario on Claude Code + Gemini CLI.
6. Automate variations beyond the original report: notify before/during/after discovery; **two discovery responses out of order**; reconnect during discovery; tools change mid-pagination; notify faster than discovery completes. **Last four = where new discoveries are most likely.**
7. Without Watchdog instrumentation once, to rule out observer-induced failure.
8. Minimize → localize → export pack → (only with new evidence) open/update upstream issue. Codex prefers detailed repros/RCA over external PRs; TS SDK accepts small tested fixes after discussion for larger changes.

### Real MCP servers (isolated, disposable data — not arbitrary public production)

| Real server | Test | Independent ground truth |
| --- | --- | --- |
| MCP Filesystem | Interrupted requests, permission changes, write recovery | Actual filesystem contents |
| MCP Memory | Interrupted updates, duplicates | Persisted knowledge graph |
| MCP Git | Process failures mid-op | Git history / working tree |
| MCP Everything | Protocol features, cancel, capabilities | Controlled tool behavior |
| mcpfuse (or equiv aggregator) | Async backend startup / discovery | Actual backend inventories |

Example: allow filesystem write to complete, interrupt ack before client sees it; oracle reads the file to classify never-happened vs committed-ack-lost vs unresolved — **never** use Watchdog’s diagnosis as ground truth. Fault injection only on instances we control.

Reuse [MCP conformance](https://github.com/modelcontextprotocol/conformance) for negotiated-version protocol checks where it fits; do not reimplement the whole suite.

### Auto invariants (spec-version-aware)

| Invariant | Failure class |
| --- | --- |
| Old sessions cannot overwrite new session state | Stale async completion |
| Partial discovery cannot establish tool removal | False catalog drift |
| Completed/cancelled request must not stay logically pending | Lifecycle leak |
| Transport reconnect must respect request ownership | Orphan network activity |
| Health status must be supported by observed evidence | False healthy |
| Recovery must not introduce prohibited extra effects | Duplicate writes |
| Supported reconciliation converges under stable conditions | Permanently stale catalogs |

SDK differences ≠ automatic spec violations (label per differential taxonomy).

### Bench layout + commands (to build — not present today)

```text
packages/reliability-bench/
  adapters/{codex,claude-code,gemini-cli,sdk}/
  servers/  version-matrix/  fault-injection/
  invariants/  scheduler/  minimizer/  oracle/
.github/workflows/upstream-regression.yml
reproductions/  reports/
```

Proposed CLI (interfaces to build):

```bash
watchdog bench run --client codex --version 0.153.4
watchdog bench compare --scenario catalog-race
watchdog bench discover --seeds 1000
watchdog bench minimize --failure <id>
watchdog bench export --failure <id>
```

### Continuous operation (not a one-off bench)

| Trigger | Action |
| --- | --- |
| Every Watchdog PR | Deterministic regression suite |
| Every new SDK release | Protocol + lifecycle invariants |
| Nightly | Check upstream releases; explore new schedules |
| Weekly | Deeper cross-client experiments |
| Voluntary user incident | Convert reproducible incidents → regression tests |

Record exact client/server versions, negotiated protocol, dependency hashes, seed, config, environment. On upstream behavior change: repro previous + new; **repro without instrumentation**; bisect first affected version/commit when source available; minimize; test proposed fix; emit verified regression report.

### Prove a fix (four comparisons)

| Check | Required |
| --- | --- |
| Original affected version | Must reproduce |
| Version with proposed fix | Must pass |
| Fix deliberately removed | Must fail again |
| Unrelated scenarios | Must not regress |

Distinguish achievements: **Detection** (Watchdog found it) · **Mitigation** (helped the app recover) · **Upstream fix** (implementation corrected). Never claim the third because Watchdog’s own health indicator improved.

### Maintainer pack format

```text
reproductions/MCP-001/
  README.md  reproduce.sh  versions.lock
  minimal-server.ts  scenario.json  trace.jsonl
  root-cause.md  regression-test.ts  before-after.json
```

One-command repro; readable without the whole Watchdog tree.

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

- **Primary eng (when executed):** ship the **flagship loop** (generate → execute real clients → invariant check → minimize → localize → verify mitigation → export). Mechanisms (catalog / lifecycle / recovery) land only as they serve that loop. Update private `docs/ops/STATUS.md` / `docs/ops/tasks/todo.md` at execution start. GTM announce HOLD; publish **discoveries**, not feature lists.
- **No new `reliability-core`.** Extend [`packages/probe-core`](../../packages/probe-core) + thin `src/runtime/` + optional `src/integration/`. Extension/CLI + reproduction explorer are the UX.
- Continuous OBSERVE→RACE→SHIP = operating cadence of the flagship; each ship needs measurable improvement vs a **simpler credible alternative** (§Compete) or falsify and drop.
- Static inspection / upstream issues are **leads**, not discoveries. Prefer unknown mechanisms via coverage-guided generation + minimize.
- **Do not** compensate with another package, gateway product, LLM-for-every-error, vanity N, or another plan rewrite.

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

Measure: startup latency, missing-tool duration, failed invocations, recovery success. Prefer **mitigation/prevention** over detection-only when a supported path exists. First meaningful upstream pack = minimized barrier-controlled Scenario B against real clients — **differential** across clients (§Differential).

### Counterfactual localization (catalog and beyond)

Temporal correlation ≠ causation. For competing explanations of “agent misses new tools,” run controlled interventions and record which restore / reintroduce the failure:

| Intervention | What we learn if outcome changes |
| --- | --- |
| Redeliver notification | Notification handling involved |
| Force discovery in controlled client | Whether inventory is stale |
| Bypass gateway | Whether intermediary contributes |
| Swap SDK / client version | Implementation-dependent |
| Reorder events (discovery complete ↔ notify) | Race dependence |

Strong report shape (illustrative, not a claimed Watchdog finding): failure disappears when discovery completion precedes notification; reappears when original ordering is restored.

---

## Solution 1 — Tool-catalog reconciliation (mechanism under flagship)

**Role in flagship:** produce comparable catalog observations, detect/localize drift, and **verify** mitigation postconditions — not “monitoring uptime.”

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

## Solution 2 — Session-scoped request lifecycle (mechanism under flagship)

**Role in flagship:** ownership fences + causal events so generated schedules can attribute lifecycle violations and verify cleanup; coverage-guided generation feeds this layer (§MBT).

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

## Solution 3 — Safe recovery of ambiguous mutating ops (mechanism under flagship)

**Role in flagship:** after discovery/localization, decide and **verify** which recovery actions are safe under cross-layer contracts — vs provider-idempotency / never-retry baselines (§Compete).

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

### Model-based failure discovery (flagship core loop)

```mermaid
flowchart TD
  gen[generate_event_sequences] --> exec[execute_real_MCP_clients]
  exec --> inv{invariant_violated?}
  inv -->|no| cov[update_coverage]
  cov --> gen
  inv -->|yes| min[minimize_failure_history]
  min --> loc[localize_responsible_layer]
  loc --> mit[test_mitigation]
  mit --> exp[export_reproducible_finding]
  exp --> cov
```

**Ops vocabulary (extend as needed):** `connect`, `register_tool`, `remove_tool`, `begin_discovery`, `deliver_notification`, `drop_notification`, `complete_discovery`, `timeout`, `change_credentials`, `disconnect`, `reconnect`, plus cancel / late-response / recovery-dispatch where recovery path is instrumented.

**Explore:** notify during incomplete discovery; reconnect during cancellation; auth change during pagination; timeout then delayed commit; idempotency keys disappearing across layers; server restart during recovery.

**Guide (not pure random):** state-transition coverage; unseen event orderings; SDK/client differentials; unexplored recovery-capability combos; previously found mechanisms as seeds.

**Minimize** on invariant violation (e.g. 187 → 5 events). Demo for frontier infra engineers: the harness finds failures nobody hand-authored — not “we have 10k tests.”

### Differential testing across implementations

Run the **same version-appropriate scenario** across real clients and classify outcomes (proposed matrix — not completed results):

| Scenario | TS SDK | Py SDK | Go SDK | Codex | Claude Code |
| --- | --- | --- | --- | --- | --- |
| Notification during discovery | run | run | run | run | run |
| Late response after cancellation | run | run | run | run | run |
| Reconnection during discovery | run | run | run | run | run |
| Authorization scope changes | run | run | run | run | run |
| Ambiguous write outcome | run | run | run | run | run |

Differences are **investigation leads**, not automatic bugs. Label each finding: protocol violation | implementation defect | permitted difference | ambiguous spec | insufficient observation. Goal: findings implementers find useful.

### Compete against simpler alternatives (required for every kept mechanism)

| Our mechanism | Credible alternative |
| --- | --- |
| Hybrid reconciliation | Fixed polling |
| Stateful failure discovery | Handwritten integration tests / existing fault tools |
| Counterexample generation | Ordinary schema diff |
| Cross-layer diagnosis | Protocol traces + manual debugging |
| Recovery engine | Provider idempotency + manual recovery config |
| Session-scoped ownership | Existing SDK cleanup |

For each: what improves, by how much, added complexity, when the simpler mechanism wins. If equivalent → **use the simpler one** (falsification table applies).

### Acceptance criteria (flagship)

- Newly discovered failures (not only known-issue restatements)
- Verified improvement vs baseline on shared metrics
- External reproducibility (minutes for an independent engineer)
- At least some upstream validation/action as the north-star outcome (ambitious target, not a claim)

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
src/{runtime,integration}/
packages/probe-core/{inventory,lifecycle,recovery,schema,diagnostics}/
packages/reliability-bench/
  adapters/{codex,claude-code,gemini-cli,sdk}/
  servers/ version-matrix/ fault-injection/
  invariants/ scheduler/ minimizer/ oracle/
reproductions/MCP-*/  reports/
.github/workflows/upstream-regression.yml
```

| Layer | Owns |
| --- | --- |
| probe-core | Compare, witnesses, SM transitions, chooseRecovery, consistency property types |
| src/runtime | Network, timers, concurrency, resource ownership, disposal contracts |
| src/integration | Opt-in host traffic observation, journal, mutation policy |
| reliability-bench | Continuous real-client/SDK runs, version matrix, generate/minimize, oracles, export |
| extension + CLI + explorer | UX, dual-truth, inspectable repro packs |

No competing abstractions; reuse existing files over duplicates.

---

## Public contributions — evidence-first reproduction explorer

Ship `reproductions/MCP-NNN/` packs (§Continuous) plus explorer UI. Prefer **evidence useful to maintainers** over PR volume (Codex: issues/repro/RCA; TS SDK: discuss then small tested fixes).

**Publish discoveries, not features.** Report intents (not completed novelty): mid-session catalog races · stateful fault injection · idempotency disappearing across layers · when retries are safe. Each needs repro + source + baselines + failed approaches + limitations. Observatory-style matrices alone are insufficient.

---

## Engineering execution checklist (Issue A)

**Only the first vertical slice (§First milestone) is in scope now.** Later (after that slice works): Claude/Gemini differential, real-server oracles at scale, `upstream-regression` cadence, explorer, lifecycle/recovery engines.

Do not expand this checklist. One new upstream bug with verified RCA + baseline bake-off > twenty Watchdog features or another plan revision.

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

Further plan/feature expansion before the first vertical slice · treating Watchdog diagnosis as oracle · seed-only “reproducibility” without barrier schedules · filing protocol violations without cited requirements · promising host auto-recovery without a control surface · skipping equal-budget bake-off · skipping Watchdog self-soak/isolation gates · phases/week theater · new `reliability-core` · MCP gateway product · LLM diagnose-everything · LIMBO/Cordon/Temporal/Jepsen/FoundationDB clones · mocks-as-Codex · synthetic-only “upstream proof” · Observatory matrix as novelty · fault injection on public production · claiming \(p=0\) from finite tests · claiming upstream fixed because Watchdog UI went green.
