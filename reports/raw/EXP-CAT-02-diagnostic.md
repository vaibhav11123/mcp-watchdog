# EXP-CAT-02 diagnostic (updated — model-facing & 4-way verified)

**Claim scope:** **Both** thread-scoped `mcpServerStatus/list` **and** zero-spend model-facing `POST /v1/responses` (`ToolExposureSurface=direct` via `ModelCaptureServer`).  
**Companion cross-client report:** [`reproductions/MCP-003/README.md`](../../reproductions/MCP-003/README.md).

## Observed

### Fixture controls (`--host all`)

- `broken-overwrite-host`: `reach=reached`, `trigger=triggered`, `detect=detected`, verdict=`FAIL`
- `refreshing-host` / `stale-host` / `healthy-no-race`: `PASS` as expected

### Live Codex (FS-barrier Scenario B)

| Pin / Mode | Reach | Status Catalog (`mcpServerStatus/list`) | Model-Facing (`POST /v1/responses` Turn 2) | Verdict |
| --- | --- | --- | --- | --- |
| **Codex 0.153.4** | 3/3 ACK | `['alpha', 'beta']` (**FAIL**) | `['alpha', 'beta']` (**FAIL**) | **FAIL** (`product_limitation`) |
| **Codex 0.174.0 DEFAULT** (no `--enable`) | 3/3 ACK | `['alpha', 'beta']` (**FAIL**) | `['alpha', 'beta']` (**FAIL**) | **FAIL** (`product_limitation`; `CatalogGuardProxy` 4-way PASS) |
| **Codex 0.174.0 `--enable mcp_tool_list_changed`** | 3/3 ACK | `['alpha', 'beta', 'gamma']` (**PASS**) | `['alpha', 'beta', 'gamma']` (**PASS**) | **PASS** (`target_behaved_correctly`) |

Artifacts: `live-codex-cat02-PASS.json`, `live-codex-cat02-FAIL-0.153.4.json`, `live-codex-cat02-pin-compare.json`, `live-differential-model-facing.json`.

## Hypotheses — discrimination

1. **H1 — Experimental flag resolves on 0.174.0, default still vulnerable:** **CONFIRMED** across both `mcpServerStatus/list` and direct `POST /v1/responses`.
2. **H2 — Adapter blind:** **REJECTED.** Local `ModelCaptureServer` captures true outgoing `POST /v1/responses` payloads directly on loopback HTTP with zero paid API usage.
