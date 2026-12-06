# Root-Cause Analysis & Findings Classification (`MCP-003`)

**Protocol reference:** MCP Specification (`2025-11-25` / `2025-06-18`) `notifications/tools/list_changed` capability and client `tools/list` re-discovery semantics.  
**Observation surface:** Direct local capture of outgoing model inference requests (`ToolExposureSurface=direct` — zero spend, no paid LLM calls, full request payloads inspected).

## 1. Per-Client Classification

### A. OpenAI Codex CLI `0.174.0` (DEFAULT vs `--enable mcp_tool_list_changed`)
- **Finding (DEFAULT config):** Model-facing `POST /v1/responses` `body.tools` and `mcpServerStatus/list` stay frozen at `['alpha', 'beta']` after Scenario B `register + notifications/tools/list_changed`, with `tools/list` RPC count = `1`.
- **Finding (`--enable mcp_tool_list_changed`):** Refreshes lazily on `mcpServerStatus/list` / `turn/start` (`RPC count = 2` on B/C, `3` on D), exposing `['alpha', 'beta', 'gamma']` in B/C and `['alpha', 'beta', 'delta', 'gamma']` in Scenario D (PASS across B, C, and D, and 0 regressions with Watchdog `Guard ON`).
- **Live `tools/call gamma` round-trip:** Under Watchdog `Guard ON` on `codex@0.174.0 DEFAULT`, Turn 2 exposes `gamma` in `POST /v1/responses`, Codex calls `tools/call gamma` (`events.jsonl`), and Turn 3 receives `ok:gamma` (`gammaInvokedLive: true`).
- **Historical (`0.153.4`):** Rejects `--enable mcp_tool_list_changed` on `app-server` (`Unknown feature flag`). It starts new MCP server processes for `mcpServerStatus/list`; see `reproductions/MCP-002/` for its status-catalog result under the shared-truth fixture.
- **Classification:** `product_limitation` on default config (`mcp_tool_list_changed` remains behind an experimental flag in `0.174.0`, leaving default installations vulnerable to Scenario B/C stale catalogs); `target_behaved_correctly` when flag enabled.

### B. Anthropic Claude Code `2.1.139` (`--print --input-format stream-json`)
- **Finding:** Across all three dynamic scenarios — **Scenario B** (startup hold + notify), **Scenario C** (post-startup idle notify between Turn 1 and Turn 2), and **`mid_tool_use`** (`server.sendToolListChanged()` awaited inside `tools/call alpha`) — Claude Code `2.1.139` (`--bare` or standard `--print --input-format stream-json`) NEVER issues a second `tools/list` RPC (`RPC count = 1` across every run).
- **Impact at model boundary:** `system/init` and every `POST /v1/messages` request (`req 1`, `req 2`, `req 3`) remain permanently frozen on startup `['alpha', 'beta']` — `gamma` is completely invisible to the model.
- **Classification:** `implementation_defect` in headless/Agent-SDK `stream-json` MCP notification handling (matches upstream symptom pattern `anthropics/claude-code#62844`, verified here directly on `POST /v1/messages` payloads in `2.1.139`).

### C. Google Gemini CLI `0.72.0`
- **Finding:** Registers `list_changed` before/during startup discovery and serializes updates via `isRefreshingTools` + `pendingToolRefresh`:
  - **Scenario B:** Turn 1 & Turn 2 `functionDeclarations` contain `['alpha', 'beta', 'gamma']` (2 RPCs).
  - **Scenario C:** Turn 1 `['alpha', 'beta']` → Turn 2 `['alpha', 'beta', 'gamma']` (2 RPCs).
  - **Scenario D (dual refresh out-of-order test):** Coalesces `delta` notification while refresh #2 is held, triggers refresh #3 after #2 settles, and exposes `['alpha', 'beta', 'delta', 'gamma']` in Turn 2 (3 RPCs).
- **Classification:** `target_behaved_correctly` (reference passing implementation across B/C/D).

### D. Official `@modelcontextprotocol/conformance 0.1.16`
- **Finding:** Passes 3/3 server baseline checks (`server-initialize`, `tools-list`, `tools-call-simple-text`) against our test server, while listing **0 / 26** client scenarios covering `notifications/tools/list_changed` or concurrent catalog refresh races.
- **Classification:** Coverage gap — protocol conformance green does not detect client or aggregator catalog race failures.

## 2. Mitigation & Honest Recoverability Boundary

- **What Watchdog's `CatalogGuardProxy` (`epoch_plus_generation` fence) solves:**
  - During in-flight discovery (**Scenario B**), when upstream emits `notifications/tools/list_changed` before `tools/list` finishes, the guard detects `generation > startGen`, rejects the stale in-flight snapshot, re-lists upstream, and returns `['alpha', 'beta', 'gamma']` cleanly to downstream.
  - **Verified live across all layers:**
    - **4-way Scenario B proof:** `Codex 0.174.0 DEFAULT`, `Claude Code 2.1.139`, and `TS SDK 1.32.2` (`off FAIL → on PASS → removed FAIL → unrelated PASS`), plus live `tools/call gamma` end-to-end execution across all three real clients (`Codex`, `Claude Code`, `Gemini CLI`) and zero regressions on compliant `Codex --enable` (B, D) and `Gemini CLI` (B, C, D).
    - **All 6 failure classes over real child stdio (`--all-classes-stdio`):** `stale_discovery_overwrite` (B), `host_discovery_invalidation` (C), `stale_refresh_ooo` (D), `removed_tool_resurrection` (E), `zombie_response_after_reconnect` (F), and `false_removal_partial_discovery` (G) all reproduce `FAIL` without Guard and `PASS` (with live `callTool`) under Watchdog Guard (`0/21` remaining discovered invariant violations).
- **What cannot be healed at a passive stdio proxy:**
  - Post-startup idle notifications (**Scenario C**) on a host that silently ignores `notifications/tools/list_changed` (`Claude Code 2.1.139 --print`, `Codex 0.174.0 DEFAULT`) without any active downstream `tools/list` pull. Watchdog classifies this as `host_ignores_post_startup_list_changed` rather than pretending auto-recovery works without host cooperation.
