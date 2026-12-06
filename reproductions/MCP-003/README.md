# MCP-003 — Multi-Client Model-Facing Tool Exposure Divergence & Mitigation

**Card:** [`experiment-card.yaml`](./experiment-card.yaml)  
**Observation surface:** Direct model-facing LLM wire requests (`ToolExposureSurface=direct` via `ModelCaptureServer`, zero API spend):

- OpenAI Codex CLI → `POST /v1/responses` (`body.tools` namespace `mcp__watchdog_test`)
- Anthropic Claude Code → `POST /v1/messages` (`body.tools`) + `system/init`
- Google Gemini CLI → `POST /v1beta/models/...:streamGenerateContent` (`body.tools[].functionDeclarations`)
- Official `@modelcontextprotocol/sdk` → `Client` stdio JSON-RPC catalog (**modeled harness schedule**, not a third-party coding CLI failure)

> **Evidence boundary:** Real third-party CLI results (`codex@0.174.0`, `claude-code@2.1.337`, `gemini-cli@0.72.0`) and modeled TypeScript SDK `B–G` schedules (`official-ts-sdk@1.32.2`) are listed in separate sections below. `codex@0.153.4` is marked `superseded: true` in `before-after.json` (starts multiple MCP server processes; its thread-scoped status result under the shared-truth fixture is tracked in [`MCP-002`](../MCP-002/)).

## 1. Empirical Real-Client Matrix (Pinned Binaries, Verified 2026-12-06)

| Client & Version | Scenario | `tools/list` RPCs | Protocol Rev | Model-Facing Turn 1 → Turn 2 | Verdict | Classification |
| --- | --- | --- | --- | --- | --- | --- |
| **Codex 0.174.0 DEFAULT** (no `--enable`) | B (startup race) | 1 | `2025-06-18` | `[alpha, beta]` → `[alpha, beta]` | **FAIL** | `product_limitation` (`mcp_tool_list_changed` off by default) |
| **Codex 0.174.0 `--enable mcp_tool_list_changed`** | B, C, D, E | 2 / 2 / 3 / 2 | `2025-06-18` | B: `[alpha,beta,gamma]` · C: `[alpha,beta]` → `[alpha,beta,gamma]` · D: `[alpha,beta]` → `[alpha,beta,delta,gamma]` · E: `[alpha,beta]` → `[alpha]` | **PASS** | `target_behaved_correctly` (see [`MCP-004`](../MCP-004/) for prewarm-abort race) |
| **Codex 0.174.0 `--enable + Guard ON`** | B, D | 3 / 4 | `2025-11-25` | B: `[alpha,beta,gamma]` · D: `[alpha,beta]` → `[alpha,beta,delta,gamma]` | **PASS** | `0` regressions under Guard |
| **Claude Code 2.1.337** (`--print stream-json`) | **B** (startup in-flight) | **1** | `2025-11-25` | `[alpha, beta]` → `[alpha, beta]` (`gamma` missing) | **FAIL** | `implementation_defect` (0 follow-up `tools/list` after startup `list_changed`; 3/3 seeds) |
| **Claude Code 2.1.337** (`--print stream-json`) | C, D, `mid_tool_use` | 2 / 3 / 2 | `2025-11-25` | C: `[alpha,beta]` → `[alpha,beta,gamma]` · D: `[alpha,beta]` → `[alpha,beta,delta,gamma]` · `mid_tool_use`: `[alpha,beta]` → `[alpha,beta,gamma]` | **PASS** | `target_behaved_correctly` (idle/post-startup refresh succeeds after ~1.05s debounce) |
| **Claude Code 2.1.337** (`--print stream-json`) | **E** (`removed_tool_resurrection`) | **2** | `2025-11-25` | `[alpha, beta]` → `[alpha, beta]` (`beta` still exposed even though `tools/list#2` returned `[alpha]`) | **FAIL** | `implementation_defect` (3/3 seeds + persisted through Turn 3) |
| **Gemini CLI 0.72.0** | B, C, D, E | 2 / 2 / 3 / 2 | `2025-11-25` | B: `[alpha,beta,gamma]` · C: `[alpha,beta,gamma]` · D: `[alpha,beta,delta,gamma]` · E: `[alpha]` | **PASS** | `target_behaved_correctly` |
| **Gemini CLI 0.72.0 + Guard ON** | B, C (`invokeGamma`), D | 3 / 2 / 4 | `2025-11-25` | B: `[alpha,beta,gamma]` · C: `[alpha,beta,gamma]` · D: `[alpha,beta,delta,gamma]` | **PASS** | `0` regressions under Guard |

### E / F / G Real-Client Observability Boundary (`efgObservability`)

- **E (`removed_tool_resurrection`):** Tested directly at the model boundary (`POST /v1/responses`, `POST /v1/messages`, `streamGenerateContent`) across all three pinned real CLIs: **Codex 0.174.0** (`--enable`) PASS, **Gemini 0.72.0** PASS, **Claude Code 2.1.337** **FAIL** (`3/3` seeds).
- **F (`zombie_response_after_reconnect`) & G (`false_removal_partial_discovery`):** Retained strictly as **`modeled_harness_schedule`** in the TypeScript SDK stdio harness below. An external stdio server cannot cleanly force client-initiated reconnect epoch overlap (F) or client partial-pagination cancellation (G) in closed/third-party CLI binaries without crashing the transport.

## 2. Watchdog Catalog Guard — 4-Way Real-Client Mitigation & Live `tools/call`

When Watchdog's generation-fenced `CatalogGuardBridge` (`packages/probe-core/src/guard/catalogGuard.ts`) fronts the MCP server:

| Target | Leg 1: Guard OFF | Leg 2: Watchdog Guard ON | Leg 3: Guard Removed | Leg 4: Unrelated Stable Ops | Live `tools/call gamma` |
| --- | --- | --- | --- | --- | --- |
| **Codex 0.174.0 DEFAULT** (`POST /v1/responses`) | **FAIL** (`[alpha, beta]`) | **PASS** (`[alpha, beta, gamma]`) | **FAIL** (`[alpha, beta]`) | PASS (`--enable` B & D PASS) | **PASS** (`events.jsonl` + Turn 3 `ok:gamma`) |
| **Claude Code 2.1.337** (`POST /v1/messages`, Scenario B) | **FAIL** (`[alpha, beta]`) | **PASS** (`[alpha, beta, gamma]`, 3/3 seeds) | **FAIL** (`[alpha, beta]`) | PASS (B=stable, C/D PASS) | **PASS** (`events.jsonl` + Turn 3 `ok:gamma`) |
| **Gemini CLI 0.72.0** (`streamGenerateContent`, Scenario C) | — (PASS native) | **PASS** (`[alpha, beta, gamma]`) | — | PASS (B & D PASS) | **PASS** (`events.jsonl` + Turn 3 `ok:gamma`) |

**Honest boundary:** Scenario B (mutation + `list_changed` while startup `tools/list` is in flight) is mitigated 4-way at the proxy fence. Post-startup idle/removal handling (Scenario E on Claude `2.1.337`, or Scenario C on clients that ignore idle notifications like `Codex 0.174.0 DEFAULT`) cannot force a host client to rebuild its internal model-facing registry if the host ignores or mishandles post-refresh removals (`root-cause.md`).

## 3. Modeled Harness Schedules — TS SDK `1.32.2` Stdio Controls (`--all-classes-stdio`)

These six tests use the TypeScript SDK client (`@modelcontextprotocol/sdk@1.32.2`) over real spawned child stdio processes against Watchdog's barrier aggregator. They validate Watchdog's guard and reference invariants (`INV-1`..`INV-6`); they are **not** six confirmed failures in Codex/Claude/Gemini.

| Failure Class | Modeled Schedule | Guard OFF (TS SDK Stdio) | Watchdog Guard ON (TS SDK Stdio) | Live `callTool` Check |
| --- | --- | --- | --- | --- |
| `stale_discovery_overwrite` | B | **FAIL** (`[alpha,beta]`) | **PASS** (`[alpha,beta,gamma]`) | `gamma:ok(stdio)` |
| `host_discovery_invalidation` | C | **FAIL** (`[alpha,beta]`) | **PASS** (`[alpha,beta,gamma]`) | `ok:gamma` |
| `stale_refresh_ooo` | D | **FAIL** (`[alpha,beta,gamma]`) | **PASS** (`[alpha,beta,delta,gamma]`) | `ok:delta` |
| `removed_tool_resurrection` | E | **FAIL** (`[alpha,beta]`) | **PASS** (`[alpha]`) | `err:unknown tool: beta` |
| `zombie_response_after_reconnect` | F | **FAIL** (`[alpha,beta]`) | **PASS** (`[alpha,beta,gamma]`) | `ok:gamma` |
| `false_removal_partial_discovery` | G | **FAIL** (`[alpha]`) | **PASS** (`[alpha,beta,gamma]`) | `ok:gamma` |

## 4. Equal-Budget Harness Bake-off (`30` Campaigns × `400` Execs/Method, Held-Out vs Known)

Within the deterministic harness over frozen corpora (`known` = 2 classes, `heldOut` = 4 classes, seeds `1001..1030`):

| Generator | Mean Confirmed Classes (95% CI) | Mean Held-Out Classes / 4 (95% CI) | Replay Rate | Watchdog-Guarded False Positives |
| --- | --- | --- | --- | --- |
| `handwritten` | 2.00 (`[2.00, 2.00]`) | 0.00 (`[0.00, 0.00]`) | 1.00 | `0%` |
| `random` | 3.40 (`[3.16, 3.64]`) | 2.37 (`[2.13, 2.61]`) | 1.00 | `0%` |
| `state_machine` | 5.27 (`[5.00, 5.53]`) | 3.63 (`[3.46, 3.81]`) | 1.00 | `0%` |
| `coverage_guided` | 5.57 (`[5.39, 5.75]`) | 3.60 (`[3.42, 3.78]`) | 1.00 | `0%` |
| `differential` | 4.60 (`[4.27, 4.93]`) | 2.90 (`[2.65, 3.15]`) | 1.00 | `0%` |

**Complementary Spec Check (`complementarySpecCheck`, not ranked against race generators):** `@modelcontextprotocol/conformance@0.1.16` passed `3/3` server baseline scenarios (`server-initialize`, `tools-list`, `tools-call-simple-text`) and lists `0/26` client scenarios exercising async `list_changed` races.

## Upstream issue filed

- **Claude Code `2.1.337` (Scenarios B & E):** [`anthropics/claude-code#114451`](https://github.com/anthropics/claude-code/issues/114451)

## Reproduce

```bash
bash reproductions/MCP-003/reproduce.sh
```

Artifacts: [`before-after.json`](./before-after.json) · [`discovered-failures.json`](./discovered-failures.json) · [`root-cause.md`](./root-cause.md) · [`versions.lock`](./versions.lock).
