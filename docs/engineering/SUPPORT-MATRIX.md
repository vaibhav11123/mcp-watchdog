# MCP Watchdog — Support & Verification Matrix

Updated for the Workstream A–D evidence baseline. Watchdog separates **Watchdog's own probe**, **optional stdio Catalog Guard proxy routing**, and **editor/client model-facing tool exposure**.

## 1. Host & Editor Support Matrix

| Host / Client | Monitor Probe | Catalog Guard Routing | Host Catalog Observability | Status & Boundaries |
|---|---|---|---|---|
| **VS Code (`1.105.0` & `1.149.0` stable)** | Supported (`.vscode/mcp.json`, stdio/HTTP/SSE) | Supported via `McpServerDefinitionProvider` & opt-in `.vscode/mcp.json` wrapper (`stdio`) | Observable via `vscode.lm.tools` + `vscode.lm.invokeTool` | Real-host D4 test verified Scenario B (`gamma` visible + callable) and byte-for-byte backup restore. |
| **Cursor (`3.33.x`)** | Supported (`.cursor/mcp.json` / `~/.cursor/mcp.json`, stdio/HTTP/SSE) | Opt-in reversible `.cursor/mcp.json` `stdio` wrapper (`.mcp-watchdog/backups/` restore) | **Unobservable** (`canObserveConnectionState: false`) | Cursor extension host declares `registerMcpServerDefinitionProvider` stub only and does not consume it; Watchdog reports `Host model catalog: Unknown`. |
| **Claude Code CLI (`2.1.337`)** | CLI `doctor`/`fix` (`~/.claude.json`, `.mcp.json`) | Stdio guard CLI wrapper (`node bin/mcp-watchdog.mjs guard -- <cmd>`) | Verified via `ModelCaptureServer` (`POST /v1/messages`) | `2.1.337` fixes idle Scenario C natively; Scenario B (startup in-flight race) still fails natively (`PASS` under Watchdog Guard ON). |
| **OpenAI Codex CLI (`0.174.0`)** | Config inspection (bench harness) | Stdio guard CLI wrapper (`node bin/mcp-watchdog.mjs guard -- <cmd>`) | Thread-scoped status (`mcpServerStatus/list`) + `ModelCaptureServer` (`POST /v1/responses`) | Default config omits `mcp_tool_list_changed`; `--enable mcp_tool_list_changed` passes Scenario B/C status; `MCP-004` tracks the overlapping refresh + `startup_prewarm` race, filed upstream as [`openai/codex#66039`](https://github.com/openai/codex/issues/66039). Historical `#43642` @ `0.153.4`: thread-scoped status converges 3/3 under the shared-truth fixture ([`MCP-002`](../../reproductions/MCP-002/)). |
| **Google Gemini CLI (`0.72.0`)** | Config inspection (bench harness) | Stdio guard CLI wrapper (`node bin/mcp-watchdog.mjs guard -- <cmd>`) | Verified via `ModelCaptureServer` (`streamGenerateContent`) | Passes B/C/D natively and passes with Watchdog Guard ON (zero regressions). |
| **HTTP / SSE Transports** | Supported (`StreamableHTTPClientTransport`, `SSEClientTransport`) | **Unsupported in Guard v1** (explicitly rejected on opt-in) | N/A | Guard v1 wraps `stdio` servers only; HTTP/SSE servers are never wrapped or silently mislabeled. |

## 2. MCP Protocol Revision Matrix

| Revision | Discovery & Notification Path | Tested Coverage | Non-Opt-In / Missing Capability Behavior |
|---|---|---|---|
| `2024-11-05` | `initialize` + `notifications/tools/list_changed` | In-memory SDK Scenario B Guard OFF/ON (`protocolRevisions.test.ts`) | Missing `tools.listChanged` grades `INCONCLUSIVE / capability_or_setup_limitation` |
| `2025-03-26` | `initialize` + `notifications/tools/list_changed` | In-memory SDK Scenario B Guard OFF/ON (`protocolRevisions.test.ts`) | Missing `tools.listChanged` grades `INCONCLUSIVE / capability_or_setup_limitation` |
| `2025-06-18` | `initialize` + `notifications/tools/list_changed` | In-memory SDK Scenario B Guard OFF/ON (`protocolRevisions.test.ts`) | Missing `tools.listChanged` grades `INCONCLUSIVE / capability_or_setup_limitation` |
| `2025-11-25` | `initialize` + `notifications/tools/list_changed` | In-memory SDK Scenario B/C/D + spawned `stdio` `@modelcontextprotocol/sdk@1.32.2` | Missing `tools.listChanged` grades `INCONCLUSIVE / capability_or_setup_limitation` |
| `2026-07-28` | `server/discover` (`CacheableResult`), `subscriptions/listen`, `notifications/subscriptions/acknowledged` (`_meta["io.modelcontextprotocol/subscriptionId"]`) | Reference wire harness Scenario B/C + violation injectors (`notify_before_ack`, `wrong_subscription_id`, `unsolicited_when_unsubscribed`) | Client without `subscriptions/listen` opt-in grades `INCONCLUSIVE / capability_or_setup_limitation` |

## 3. Proxy Guarantees vs Non-Guarantees

- **Guaranteed:** Watchdog's Catalog Guard prevents a generation-stale in-flight `tools/list` response from publishing downstream when a newer invalidation arrived in the proxy; forwards `tools/*`, `prompts/*`, `resources/*`, `logging`, `completions`, notifications, and `AbortSignal` cancellations transparently (`strict_tools_only` rejects non-tool servers at startup instead of dropping capabilities); scrubs secrets in forwarded stderr; exits cleanly without orphan processes.
- **Not Guaranteed:** A downstream proxy cannot force a closed-source host/editor to act on an idle `notifications/tools/list_changed` notification if that host ignores notifications by design. Where the host's model tool list is unobservable, Watchdog reports `Unknown`.
