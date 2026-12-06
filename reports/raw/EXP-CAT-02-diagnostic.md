# EXP-CAT-02 diagnostic

**Claim scope:** thread-scoped `mcpServerStatus/list` only. The model-facing tool list is not observed here.
**Pack:** [`reproductions/MCP-002/`](../../reproductions/MCP-002/).

## Observed

### Fixture controls (`--card EXP-CAT-02-stale-overwrite`)

- `broken-overwrite-host`: `reach=reached`, `trigger=triggered`, `detect=detected`, verdict=`FAIL`
- `refreshing-host` / `stale-host`: `PASS` as expected

### Live Codex (FS-barrier Scenario B, shared-truth oracle, harness `4933b2a`)

| Pin / Mode                                         | Reach (4 acks) | Status after release         | Oracle                       | Verdict      |
| -------------------------------------------------- | -------------- | ---------------------------- | ---------------------------- | ------------ |
| **Codex 0.153.4**                                  | 3/3            | `['alpha', 'beta', 'gamma']` | `['alpha', 'beta', 'gamma']` | **PASS** 3/3 |
| **Codex 0.174.0 `--enable mcp_tool_list_changed`** | 3/3            | `['alpha', 'beta', 'gamma']` | `['alpha', 'beta', 'gamma']` | **PASS** 3/3 |

Artifacts: `live-codex-cat02-0.153.4.json`, `live-codex-cat02-0.174.0.json`, `../../reproductions/MCP-002/pin-compare.json`.

## Hypotheses — discrimination

1. **H1 — status catalog differs between `0.153.4` and `0.174.0`:** not supported. Both converge.
2. **H2 — host spawns extra server connections that a per-process fixture misreports:** supported. `0.153.4` starts new server processes for `mcpServerStatus/list` (4 per seed); `0.174.0` uses one.

Earlier per-process-fixture runs: [`superseded/2026-12-06-per-process-fixture/`](./superseded/2026-12-06-per-process-fixture/).
