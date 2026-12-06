# Codex model-facing / thread catalog observe

- Updated: 2026-12-06
- Pins verified: `codex-cli 0.174.0` (both default config & `--enable mcp_tool_list_changed`); historical `codex-cli 0.153.4` thread-scoped status in [`reproductions/MCP-002/`](../reproductions/MCP-002/)

## Summary

Initial `codex-catalog-observe` confirmed `app-server` `mcpServerStatus/list` observes host inventory while offering no dedicated ClientRequest for the model prompt's tool array.

This surface gap is closed via `packages/reliability-bench/src/mock/modelCaptureServer.ts` (`ModelCaptureServer`), which binds a local loopback OpenAI Responses API (`/v1/responses`) with an isolated `CODEX_HOME` (`[model_providers.mock_provider]`) and directly records `body.tools` (`ToolExposureSurface=direct`, zero API spend):

- **Codex `0.174.0` DEFAULT (no flag, Scenario B):** `POST /v1/responses` Turn 1 & Turn 2 expose `['alpha', 'beta']` (**FAIL** — `mcp_tool_list_changed` disabled by default; **4-way Watchdog Guard PASS** restores `['alpha', 'beta', 'gamma']`).
- **Codex `0.174.0` `--enable mcp_tool_list_changed` (Scenarios B, C, D, E):** `POST /v1/responses` Turn 2 matches oracle (**PASS**). Under overlapping `startup_prewarm` abort (`MCP-004`), both thread-scoped status and next-turn model request stay stale at `[alpha, beta]` (5/5 trigger seeds).
- **Codex `0.153.4` (historical):** Under the corrected shared-truth fixture in `MCP-002`, thread-scoped status converges 3/3 (model-facing catalog not observed on that pin; older per-process FAIL is preserved under `reports/raw/superseded/`).

Full multi-client differential (`codex@0.174.0`, `claude-code@2.1.337`, `gemini-cli@0.72.0`, modeled TS SDK `1.32.2` schedules, complementary `@modelcontextprotocol/conformance@0.1.16`): [`reports/raw/live-differential-model-facing.json`](./raw/live-differential-model-facing.json) and [`reproductions/MCP-003/README.md`](../reproductions/MCP-003/README.md).
