# Root-Cause Analysis & Findings Classification (`MCP-003`)

**Protocol reference:** MCP Specification (`2025-11-25` / `2025-06-18` / `2024-11-05`) `notifications/tools/list_changed` capability and client `tools/list` re-discovery semantics (plus `2026-07-28` `subscriptions/listen` harness coverage in `packages/reliability-bench/src/protocol/revisionHarness.ts`).  
**Observation surface:** Direct local capture of outgoing model inference requests (`ToolExposureSurface=direct` — zero spend, no paid LLM calls, full request payloads inspected).

## 1. Per-Client Classification

### A. OpenAI Codex CLI `0.174.0` (DEFAULT vs `--enable mcp_tool_list_changed`)
- **Finding (DEFAULT config):** Model-facing `POST /v1/responses` `body.tools` and `mcpServerStatus/list` stay frozen at `['alpha', 'beta']` after Scenario B `register + notifications/tools/list_changed`, with `tools/list` RPC count = `1`.
- **Finding (`--enable mcp_tool_list_changed`):** Refreshes on `mcpServerStatus/list` / `turn/start` (`RPC count = 2` on B/C/E, `3` on D), exposing `['alpha', 'beta', 'gamma']` in B/C, `['alpha', 'beta', 'delta', 'gamma']` in D, and `['alpha']` in E (`0` regressions with Watchdog `Guard ON`). Note: `reproductions/MCP-004/` (`EXP-CAT-04`) captures a separate race where a `startup_prewarm` WebSocket abort while `tools/list#2` is in flight cancels `tools/list#2` and freezes the thread catalog even with `--enable mcp_tool_list_changed` and `model = "gpt-5"`.
- **Live `tools/call gamma` round-trip:** Under Watchdog `Guard ON` on `codex@0.174.0 DEFAULT`, Turn 2 exposes `gamma` in `POST /v1/responses`, Codex calls `tools/call gamma` (`events.jsonl`), and Turn 3 receives `ok:gamma` (`gammaInvokedLive: true`).
- **Historical (`0.153.4`):** Marked `superseded: true` in the differential matrix because `0.153.4` starts multiple MCP server processes for `mcpServerStatus/list`. Under the corrected shared-truth fixture in `reproductions/MCP-002/`, thread-scoped status converged in `3/3` seeds (which does not expose the original connection's model-facing tool list).
- **Classification:** `product_limitation` on default config (`mcp_tool_list_changed` remains behind an opt-in flag in `0.174.0`); `target_behaved_correctly` on B/C/D/E when enabled (except the `MCP-004` prewarm-abort race).

### B. Anthropic Claude Code `2.1.337` (`--print --input-format stream-json`)
- **Resolved since `2.1.139`:** Post-startup idle refresh (**Scenario C**), coalesced dual refresh (**Scenario D** after ~1.05s refresh debounce), and **`mid_tool_use`** (`list_changed` emitted inside `tools/call alpha`) now trigger a follow-up `tools/list` (`RPC count = 2`/`3`) and update `POST /v1/messages` cleanly to include `gamma` (and `delta`).
- **Two confirmed remaining defects on `2.1.337` (verified `3/3` seeds each):**
  1. **Scenario B (`stale_discovery_overwrite`, startup in-flight):** When `notifications/tools/list_changed` arrives *while* the startup `tools/list#1` is still in flight, Claude Code `2.1.337` completes `tools/list#1` (`[alpha, beta]`), issues **0 follow-up `tools/list` RPCs** (`toolsListRpcCount = 1`), and keeps `POST /v1/messages` Turn 1 & Turn 2 frozen on `['alpha', 'beta']` (`gamma` never exposed).
  2. **Scenario E (`removed_tool_resurrection`, post-refresh removal):** When `beta` is removed cleanly after Turn 1 and `notifications/tools/list_changed` triggers `tools/list#2` (which **does** execute and returns only `['alpha']`), `POST /v1/messages` on Turn 2 (and Turn 3 after a 2s settle) **still** sends `mcp__watchdog_test__beta` alongside `alpha`.
- **Classification:** `implementation_defect` on Scenario B (missing dirty/re-list bit for in-flight startup `tools/list`) and Scenario E (stale additive merge or retention of removed tools after a successful `tools/list#2` returning `[alpha]`).

### C. Google Gemini CLI `0.72.0`
- **Finding:** Registers `list_changed` before/during startup discovery and serializes updates cleanly:
  - **Scenario B:** Turn 1 & Turn 2 `functionDeclarations` contain `['alpha', 'beta', 'gamma']` (2 RPCs).
  - **Scenario C:** Turn 1 `['alpha', 'beta']` → Turn 2 `['alpha', 'beta', 'gamma']` (2 RPCs).
  - **Scenario D:** Coalesces `delta` notification while refresh #2 is held, triggers refresh #3, and exposes `['alpha', 'beta', 'delta', 'gamma']` (3 RPCs).
  - **Scenario E:** Removes `beta` cleanly after `tools/list#2` returning `['alpha']` (`Turn 2 = ['alpha']`).
- **Classification:** `target_behaved_correctly` (reference passing implementation across B/C/D/E, `0` regressions under Watchdog Guard).

### D. Official `@modelcontextprotocol/conformance 0.1.16`
- **Finding:** Passes 3/3 server baseline checks (`server-initialize`, `tools-list`, `tools-call-simple-text`) against our test server, while listing **0 / 26** client scenarios covering `notifications/tools/list_changed` or concurrent catalog refresh races.
- **Classification:** Complementary protocol spec check (`complementarySpecCheck`), not a concurrency-race generator.

## 2. Mitigation & Honest Recoverability Boundary

- **What Watchdog's production `CatalogGuardBridge` (`packages/probe-core/src/guard/catalogGuard.ts`) solves:**
  - During in-flight discovery (**Scenario B**), when upstream emits `notifications/tools/list_changed` before `tools/list` finishes, the guard detects `generation > startGen`, discards the stale in-flight snapshot, re-lists upstream, and returns `['alpha', 'beta', 'gamma']` to downstream.
  - **Verified live across layers:**
    - **4-way Scenario B proof:** `Codex 0.174.0 DEFAULT`, `Claude Code 2.1.337` (3/3 seeds), and `TS SDK 1.32.2` (`off FAIL → on PASS → removed FAIL → unrelated PASS`), plus live `tools/call gamma` execution across all three real clients (`Codex`, `Claude`, `Gemini`) and zero regressions on compliant `Codex --enable` (B, D) and `Gemini CLI` (B, C, D).
    - **Modeled SDK stdio schedules (`--all-classes-stdio`, `@modelcontextprotocol/sdk@1.32.2`):** All 6 classes (`B`..`G`) reproduce `FAIL` without Guard and `PASS` (with live `callTool` checks) under Guard. In third-party CLI binaries, **E** was reproduced directly on `Claude Code 2.1.337`, while **F** and **G** remain modeled harness schedules (`efgObservability` in `before-after.json`).
- **What cannot be healed at a passive stdio proxy:**
  - Post-startup idle notifications on hosts that ignore `list_changed` (`Codex 0.174.0 DEFAULT`) or host-side additive caches that keep a removed tool after receiving a fresh `tools/list` omitting it (`Claude Code 2.1.337` Scenario E) cannot be repaired solely by a proxy that only filters downstream RPCs (though calling removed `beta` through Watchdog's guard immediately fails cleanly rather than drifting silently).
