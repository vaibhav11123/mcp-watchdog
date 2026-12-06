# MCP-002 — Codex Scenario B, thread-scoped status catalog

**Card:** [`experiment-card.yaml`](./experiment-card.yaml) · **Summary:** [`pin-compare.json`](./pin-compare.json) · **Reproduce:** `bash reproductions/MCP-002/reproduce.sh`

**Observation surface:** Codex app-server `mcpServerStatus/list { threadId, serverName, detail: "toolsAndAuthOnly" }` only.
The model-facing tool list is **not observed** by this pack.

## Result

Both pinned Codex versions converge to the fixture truth under ack-proven Scenario B ordering, 3/3 seeds each.

| Codex pin | App-server flags                                            | Seeds    | Status after release | Converged after release | MCP server processes per seed |
| --------- | ----------------------------------------------------------- | -------- | -------------------- | ----------------------- | ----------------------------- |
| `0.153.4` | `-c analytics.enabled=false`                                | 3/3 PASS | `alpha, beta, gamma` | 226–230 ms              | 4                             |
| `0.174.0` | `-c analytics.enabled=false --enable mcp_tool_list_changed` | 3/3 PASS | `alpha, beta, gamma` | 0–1 ms                  | 1                             |

Per-seed traces: [`reports/raw/live-codex-cat02-0.153.4.json`](../../reports/raw/live-codex-cat02-0.153.4.json), [`reports/raw/live-codex-cat02-0.174.0.json`](../../reports/raw/live-codex-cat02-0.174.0.json).

## Frozen environment

| Item                   | Value                                                                                               |
| ---------------------- | --------------------------------------------------------------------------------------------------- |
| Watchdog SHA (harness) | `4933b2aa5b242bdbd2e85a4268a0477a36ba271f`                                                          |
| Codex                  | `@openai/codex@0.153.4`, `@openai/codex@0.174.0` (npm, `.tools/codex-pin-hist`, `.tools/codex-pin`) |
| MCP SDK                | `@modelcontextprotocol/sdk@1.32.2`                                                                  |
| Node / OS              | `v22.23.3` / `darwin/arm64`                                                                         |
| Codex config           | Isolated `CODEX_HOME` per seed; one stdio server `watchdog_agg`; no model auth (zero spend)         |
| Seeds                  | 1, 2, 3 — fresh app-server process, fresh `CODEX_HOME`, fresh barrier dir each                      |
| Convergence deadline   | 15 s of `mcpServerStatus/list` polling after the held response returns                              |

## Scenario and ordering

The fixture (`packages/reliability-bench/src/stdio/barrierAggregatorMain.ts`) keeps catalog truth in a shared `catalog.json`, so every server process the host spawns reports the same truth. That file is the independent oracle. Every ordering step below is an acknowledgement written by the fixture; sleeps are only timeouts.

1. Host issues its first `tools/list`; fixture snapshots `[alpha, beta]`, holds the response, writes `list_started`.
2. Harness writes `register`; fixture adds `gamma` to shared truth, writes `registered_ack`, sends `notifications/tools/list_changed`.
3. Harness takes a mid-hold status snapshot (3 s cap).
4. Harness writes `list_hold_release`; fixture writes `list_hold_released_ack` (not the 25 s hold timeout), returns the stale `[alpha, beta]`, writes `held_list_returned`.
5. Harness polls status until it contains `gamma` or the deadline passes, then calls `gamma` via `mcpServer/tool/call`.

**Expected:** status contains `gamma` by the deadline, matching the oracle `[alpha, beta, gamma]`.
**FAIL rule:** all four acks present, oracle contains `gamma`, status never does. Missing acks or an oracle without `gamma` grade `INCONCLUSIVE`.

### Seed 1 server events (ms from seed start)

`0.174.0` — one server process; the stale response returns after `gamma` exists, and the host re-lists 14 ms later:

```text
  608  pid A  tools/list#1 start (held)   alpha,beta
 8377  pid A  register gamma              alpha,beta,gamma
11398  pid A  release (barrier)
11399  pid A  tools/list#1 return (stale) alpha,beta
11413  pid A  tools/list#2 return         alpha,beta,gamma
11424  pid A  tools/call gamma
```

`0.153.4` — `mcpServerStatus/list` starts new server processes and lists from them:

```text
  728  pid A  tools/list#1 start (held)   alpha,beta
 8490  pid A  register gamma              alpha,beta,gamma
 8852  pid B  tools/list#1 return         alpha,beta,gamma   (mid-hold status)
 8854  pid C  tools/list#1 return         alpha,beta,gamma   (mid-hold status)
 8890  pid A  tools/list#1 return (stale) alpha,beta
 9123  pid D  tools/list#1 return         alpha,beta,gamma   (post-release status)
 9124  pid A  tools/call gamma
```

## Scope

Observed:

- Thread-scoped status catalog on both pins, against shared fixture truth.
- `gamma` callable through `mcpServer/tool/call` on both pins.

Not observed:

- The model-facing tool list on either pin.
- On `0.153.4`, the catalog held by the thread's original server connection (pid A). Its status call re-discovers through new connections, so status there reflects fresh discovery rather than that connection's state.

## Controls

- `npx vitest run test/unit/reliability-bench/` — includes a two-process test proving shared truth, a single global hold, and release/return acks.
- `npm run reliability-bench -- --card EXP-CAT-02-stale-overwrite` — fixture hosts: `broken-overwrite-host` FAIL, `refreshing-host` PASS, `stale-host` PASS.

## Superseded evidence

An earlier run (2026-12-06, per-process fixture) graded `0.153.4` as FAIL. It is preserved with an explanation in [`reports/raw/superseded/2026-12-06-per-process-fixture/`](../../reports/raw/superseded/2026-12-06-per-process-fixture/).
