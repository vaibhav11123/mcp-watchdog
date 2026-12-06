# MCP-002 — Codex #43642 Scenario B (Status Catalog + Model-Facing Capture)

**Card:** [`experiment-card.yaml`](./experiment-card.yaml)  
**Observation surface:** **BOTH** thread-scoped `mcpServerStatus/list+threadId` **and** zero-spend model-facing `POST /v1/responses` (`ToolExposureSurface=direct` via `ModelCaptureServer`).  
**Companion pack (current multi-client model-facing matrix):** [`../MCP-003/`](../MCP-003/).

## Empirical Summary (Codex 0.153.4 vs 0.174.0)

| Pin / Mode | Reach | Status Catalog (`mcpServerStatus/list`) | Model-Facing (`POST /v1/responses` Turn 2) | Replay & Minimize | Evidence |
| --- | --- | --- | --- | --- | --- |
| **Codex 0.153.4** (historical) | 3/3 ACK | `['alpha', 'beta']` (**FAIL** — missing `gamma`) | `['alpha', 'beta']` (**FAIL** — missing `gamma`) | `replayed` (`ddmin` preserved 4-step schedule) | `reports/raw/live-codex-cat02-FAIL-0.153.4.json` · `reports/raw/live-differential-model-facing.json` |
| **Codex 0.174.0 DEFAULT** (no `--enable`) | 3/3 ACK | `['alpha', 'beta']` (**FAIL** — flag off by default) | `['alpha', 'beta']` (**FAIL** — missing `gamma`) | `replayed` (`4-way Guard PASS` fixes Scenario B) | `reports/raw/live-differential-model-facing.json` |
| **Codex 0.174.0 `--enable mcp_tool_list_changed`** | 3/3 ACK | `['alpha', 'beta', 'gamma']` (**PASS**) | `['alpha', 'beta', 'gamma']` (**PASS**) | `replayed` | `reports/raw/live-codex-cat02-PASS.json` · `reports/raw/live-differential-model-facing.json` |

## Reproduce

```bash
# 1. Offline unit + fixture gold + 4-way SDK proof:
bash reproductions/MCP-002/reproduce.sh
npm run reliability-bench -- --card EXP-CAT-02-stale-overwrite
npm run reliability-bench -- --replay reproductions/MCP-002/schedule.live-hist-seed1.json

# 2. Live historical pin (0.153.4 FAIL):
npm install --prefix .tools/codex-pin-hist @openai/codex@0.153.4
export CODEX_BIN="$PWD/.tools/codex-pin-hist/node_modules/@openai/codex/bin/codex.js"
npm run reliability-bench -- --live-codex EXP-CAT-02-stale-overwrite

# 3. Live current pin (0.174.0 PASS with flag) + model-facing default vs flag compare:
npm install --prefix .tools/codex-pin @openai/codex@0.174.0
export CODEX_BIN="$PWD/.tools/codex-pin/node_modules/@openai/codex/bin/codex.js"
npm run reliability-bench -- --live-codex EXP-CAT-02-stale-overwrite
npm run reliability-bench -- --differential
```

## Schedules & Minimization

- Current PASS schedules: `reports/raw/live-codex-cat02-schedule-seed{1,2,3}.json`
- Historical FAIL schedules: `reports/raw/live-codex-cat02-schedule-0.153.4-seed{1,2,3}.json` & [`schedule.live-hist-seed1.json`](./schedule.live-hist-seed1.json)
- Minimal 4-step Reach sequence: `wait(list_started)` → `signal(register)` → `wait(registered_ack)` → `signal(list_hold_release)`. See [`minimize-replay.md`](./minimize-replay.md).

## Adoption Packet

See [`ADOPTION-PACKET.md`](./ADOPTION-PACKET.md) (local maintainer packet).
