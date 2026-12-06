# MCP-003 — Multi-Client Model-Facing Tool Exposure Divergence & Mitigation

**Card:** [`experiment-card.yaml`](./experiment-card.yaml)  
**Observation surface:** Direct model-facing LLM wire requests (`ToolExposureSurface=direct` via `ModelCaptureServer`, zero API spend):
- OpenAI Codex CLI → `POST /v1/responses` (`body.tools` namespace `mcp__watchdog_test`)
- Anthropic Claude Code → `POST /v1/messages` (`body.tools`) + `system/init`
- Google Gemini CLI → `POST /v1beta/models/...:streamGenerateContent` (`body.tools[].functionDeclarations`)
- Official `@modelcontextprotocol/sdk` → `Client` stdio JSON-RPC catalog

## Empirical Differential Matrix (Verified 2026-12-06)

| Client & Version | Scenario | `tools/list` RPCs | Model-Facing Turn 1 → Turn 2 | Verdict | Classification |
| --- | --- | --- | --- | --- | --- |
| **Codex 0.153.4** (historical) | B (startup race) | 2 | `[alpha, beta]` → `[alpha, beta]` | **FAIL** | `product_limitation` |
| **Codex 0.174.0 DEFAULT** (no `--enable`) | B (startup race) | 1 | `[alpha, beta]` → `[alpha, beta]` | **FAIL** | `product_limitation` (`mcp_tool_list_changed` off by default) |
| **Codex 0.174.0 `--enable mcp_tool_list_changed`** | B & C | 2 | B: `[alpha,beta,gamma]` · C: `[alpha,beta]` → `[alpha,beta,gamma]` | **PASS** | `target_behaved_correctly` |
| **Claude Code 2.1.139** (`--print stream-json`) | B (startup), C (idle), `mid_tool_use` | **1** (all 3 scenarios) | `[alpha, beta]` → `[alpha, beta]` (`gamma` missing) | **FAIL** | `implementation_defect` (0 follow-up `tools/list` after `list_changed`) |
| **Gemini CLI 0.72.0** | B, C, D (dual refresh OOO) | 2 / 2 / 3 | B: `[alpha,beta,gamma]` · C: `[alpha,beta,gamma]` · D: `[alpha,beta,delta,gamma]` | **PASS** | `target_behaved_correctly` |
| **TS SDK 1.32.2** (naive `listTools` caller) | B (startup race) | 2 | final `[alpha, beta]` | **FAIL** | `implementation_defect` |
| **MCP Conformance 0.1.16** (official suite) | `server-initialize`, `tools-list`, `tools-call-simple-text` | — | 3/3 server checks PASS; **0/26** client scenarios cover `list_changed` races | **BLIND** | Suite coverage gap |

## Watchdog Catalog Guard — 4-Way Verified Scenario B Mitigation

When Watchdog's generation-fenced `CatalogGuardProxy` (`epoch_plus_generation` fence) fronts the MCP server on Scenario B:

| Target | Leg 1: Guard OFF | Leg 2: Watchdog Guard ON | Leg 3: Guard Removed | Leg 4: Unrelated Stable Ops |
| --- | --- | --- | --- | --- |
| **Codex 0.174.0 DEFAULT** (`POST /v1/responses`) | **FAIL** (`[alpha, beta]`) | **PASS** (`[alpha, beta, gamma]`) | **FAIL** (`[alpha, beta]`) | PASS |
| **Claude Code 2.1.139** (`POST /v1/messages`) | **FAIL** (`[alpha, beta]`) | **PASS** (`[alpha, beta, gamma]`) | **FAIL** (`[alpha, beta]`) | PASS |
| **TS SDK 1.32.2** (`StdioClientTransport`) | **FAIL** (`[alpha, beta]`) | **PASS** (`[alpha, beta, gamma]`) | **FAIL** (`[alpha, beta]`) | **PASS** (`0/21` discovered invariant violations remain) |

**Honest boundary:** Scenario B (mutation + `list_changed` while startup `tools/list` is in flight) is mitigated 4-way at the proxy fence. Post-startup idle `list_changed` (Scenario C) on clients that ignore notifications (`Claude Code 2.1.139 --print`, `Codex 0.174.0 DEFAULT`) cannot be pushed into a host with no refresh handler — Watchdog accurately reports `host_ignores_post_startup_list_changed` (`root-cause.md`).

## Equal-Budget Automated Discovery Bake-off (`400` executions per method)

| Method | Unique Failure Classes Found | Discovery Classes |
| --- | --- | --- |
| `mcp-conformance@0.1.16` | **0** | (0 async catalog-race scenarios) |
| `handwritten` (Scenario B only) | **2** | `host_discovery_invalidation`, `stale_discovery_overwrite` |
| `random` generator | **3** | `false_removal_partial_discovery`, `host_discovery_invalidation`, `zombie_response_after_reconnect` |
| `state_machine` generator | **4** | + `removed_tool_resurrection` |
| `coverage_guided` (Watchdog) | **6** | **All 6:** `stale_discovery_overwrite`, `host_discovery_invalidation`, `stale_refresh_ooo`, `zombie_response_after_reconnect`, `removed_tool_resurrection`, `false_removal_partial_discovery` |
| `differential` (Watchdog) | **6** | **All 6** across multiple client behavioral semantics (`ddmin` minimized) |

## Reproduce

```bash
bash reproductions/MCP-003/reproduce.sh
```

Artifacts: [`before-after.json`](./before-after.json) · [`discovered-failures.json`](./discovered-failures.json) · [`root-cause.md`](./root-cause.md) · [`versions.lock`](./versions.lock).
