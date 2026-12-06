# Codex model-facing / thread catalog observe

- Updated: 2026-12-06
- Pins verified: `codex-cli 0.174.0` (both default config & `--enable mcp_tool_list_changed`) and `codex-cli 0.153.4`

## Summary

Initial `codex-catalog-observe` confirmed `app-server` `mcpServerStatus/list` observes host inventory (`['alpha', 'beta', 'gamma']`) while offering no dedicated ClientRequest for the model prompt's tool array.

This surface gap is now closed via `packages/reliability-bench/src/mock/modelCaptureServer.ts` (`ModelCaptureServer`), which binds a local loopback OpenAI Responses API (`/v1/responses`) with an isolated `CODEX_HOME` (`[model_providers.mock_provider]`) and directly records `body.tools` (`ToolExposureSurface=direct`, zero API spend):

- **Codex `0.153.4` (Scenario B):** `POST /v1/responses` Turn 1 & Turn 2 expose `['alpha', 'beta']` (**FAIL** — `gamma` missing).
- **Codex `0.174.0` DEFAULT (no flag, Scenario B):** `POST /v1/responses` Turn 1 & Turn 2 expose `['alpha', 'beta']` (**FAIL** — `mcp_tool_list_changed` disabled by default; **4-way Watchdog Guard PASS** restores `['alpha', 'beta', 'gamma']`).
- **Codex `0.174.0` `--enable mcp_tool_list_changed` (Scenarios B & C):** `POST /v1/responses` Turn 2 exposes `['alpha', 'beta', 'gamma']` (**PASS**).

Full multi-client capture report (Codex, Claude Code `2.1.139`, Gemini CLI `0.72.0`, TS SDK `1.32.2`, MCP Conformance `0.1.16`): [`reports/raw/live-differential-model-facing.json`](./raw/live-differential-model-facing.json) and [`reproductions/MCP-003/README.md`](../reproductions/MCP-003/README.md).
