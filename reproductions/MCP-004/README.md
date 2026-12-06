# MCP-004 — Codex prewarm abort drops an in-flight catalog refresh (status catalog and next model turn)

**Card:** [`experiment-card.yaml`](./experiment-card.yaml) · **Reproduce:** `bash reproductions/MCP-004/reproduce.sh` · **Codex log excerpts:** [`codex-debug-excerpts.txt`](./codex-debug-excerpts.txt)

**Observation surfaces:** Codex app-server `mcpServerStatus/list { threadId, serverName, detail: "toolsAndAuthOnly" }`, `mcpServer/tool/call`, and the tool list in the next turn's model request (`--model-turn`, one turn, captured on loopback).

## Result

On Codex `0.174.0` with `--enable mcp_tool_list_changed`, when the thread's startup prewarm fails its model connection while the prewarm-owned `tools/list` is in flight, Codex abandons that request and the thread-scoped status catalog stays at the startup snapshot `[alpha, beta]` for the full 15 s window. The fixture oracle holds `[alpha, beta, delta, gamma]`. Codex logs receipt of a later `notifications/tools/list_changed` and still issues no further `tools/list`. Both tools remain directly callable through `mcpServer/tool/call`. The next turn's model request offers only `alpha` and `beta`.

The failure is controlled by one variable: when the prewarm connect fails.

| Arm (prewarm connect)                         | Seeds | Primary verdicts | Replay of each FAIL  | Status at deadline          |
| --------------------------------------------- | ----- | ---------------- | -------------------- | --------------------------- |
| fails while list#2 is held                    | 1–5   | FAIL 5/5         | 5/5 same fingerprint | `alpha, beta`               |
| fails while list#2 is held, no `delta` change | 1–5   | FAIL 5/5         | 5/5 same fingerprint | `alpha, beta`               |
| held open for the whole seed (control)        | 1–5   | PASS 5/5         | —                    | `alpha, beta, delta, gamma` |
| fails after status converged (control)        | 1–5   | PASS 5/5         | —                    | `alpha, beta, delta, gamma` |
| natural (unauthenticated `api.openai.com`)    | 1–10  | PASS 10/10       | —                    | `alpha, beta, delta, gamma` |

Fingerprints: `cat04:delta+gamma:0:none` with `delta`, `cat04:gamma:0:none` without. Every ordering ack present in every gated seed (9 with `delta`, 8 without, including the prewarm-failed ack); no fixture hold timed out; one MCP server process per seed; zero poll-to-poll regressions.

Per-seed traces (clean harness `e6387c9`, `watchdog_dirty: false`):

- [`0.174.0-flag-on-prewarm-fail_during_list2-2026-12-06T05-36-53-882Z.json`](../../reports/raw/live-codex-cat04/0.174.0-flag-on-prewarm-fail_during_list2-2026-12-06T05-36-53-882Z.json)
- [`0.174.0-flag-on-prewarm-fail_during_list2-nodelta-2026-12-06T05-41-25-105Z.json`](../../reports/raw/live-codex-cat04/0.174.0-flag-on-prewarm-fail_during_list2-nodelta-2026-12-06T05-41-25-105Z.json)
- [`0.174.0-flag-on-prewarm-hold-2026-12-06T05-45-59-158Z.json`](../../reports/raw/live-codex-cat04/0.174.0-flag-on-prewarm-hold-2026-12-06T05-45-59-158Z.json)
- [`0.174.0-flag-on-prewarm-fail_after_converge-2026-12-06T05-48-17-482Z.json`](../../reports/raw/live-codex-cat04/0.174.0-flag-on-prewarm-fail_after_converge-2026-12-06T05-48-17-482Z.json)
- [`0.174.0-flag-on-2026-12-06T05-50-35-432Z.json`](../../reports/raw/live-codex-cat04/0.174.0-flag-on-2026-12-06T05-50-35-432Z.json) (natural)

### Next model turn

With `--model-turn`, after the status window the harness starts one turn. The model provider is the same loopback port: WebSocket upgrades go to the prewarm gate (rejected with 401 once failed) and Codex falls back to HTTP `/v1/responses`, where `ModelCaptureServer` records the request's tools. `model = "gpt-5"` as in MCP-003, so MCP tools are sent in the request rather than deferred behind tool search.

| Arm (prewarm connect)                         | Seeds | Model request tools (all seeds) | Primary verdicts | Replays         | `tools/list#3` |
| --------------------------------------------- | ----- | ------------------------------- | ---------------- | --------------- | -------------- |
| fails while list#2 is held                    | 1–5   | `alpha, beta`                   | FAIL 5/5         | 5/5 same result | never          |
| fails while list#2 is held, no `delta` change | 1–5   | `alpha, beta`                   | FAIL 5/5         | 5/5 same result | never          |
| fails after status converged (control)        | 1–5   | `alpha, beta, delta, gamma`     | PASS 5/5         | —               | every seed     |

The turn does not trigger a re-list: status after the turn is still `[alpha, beta]` in every FAIL seed. Traces (harness `ce60632`, `watchdog_dirty: false`):

- [`0.174.0-flag-on-prewarm-fail_during_list2-modelturn-2026-12-06T14-35-11-411Z.json`](../../reports/raw/live-codex-cat04/0.174.0-flag-on-prewarm-fail_during_list2-modelturn-2026-12-06T14-35-11-411Z.json)
- [`0.174.0-flag-on-prewarm-fail_during_list2-nodelta-modelturn-2026-12-06T14-43-35-190Z.json`](../../reports/raw/live-codex-cat04/0.174.0-flag-on-prewarm-fail_during_list2-nodelta-modelturn-2026-12-06T14-43-35-190Z.json)
- [`0.174.0-flag-on-prewarm-fail_after_converge-modelturn-2026-12-06T14-40-46-642Z.json`](../../reports/raw/live-codex-cat04/0.174.0-flag-on-prewarm-fail_after_converge-modelturn-2026-12-06T14-40-46-642Z.json)

### Natural occurrence

Without the gate, the isolated `CODEX_HOME` has no model auth, so the prewarm's Responses WebSocket connect to `api.openai.com` fails at a network-dependent moment (no request is authenticated; zero spend). Across the exploratory natural-mode runs ([`exploratory/`](../../reports/raw/live-codex-cat04/exploratory/README.md)) 7 of 41 primary seeds failed with the same fingerprint; with the clean harness 0 of 10 did. Every natural FAIL replay passed, as expected for a timing-dependent trigger. In the 10 debug-logged natural seeds, the two FAILs are exactly the two where the connect failure landed inside the prewarm-owned list#2; in the eight PASS seeds it landed before list#2 or after list#3.

## Upstream issue filed

- **Codex CLI `0.174.0 --enable mcp_tool_list_changed` (`startup_prewarm` abort):** [`openai/codex#66039`](https://github.com/openai/codex/issues/66039)

## Frozen environment

| Item                   | Value                                                                                                                                                                    |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Watchdog SHA (harness) | `e6387c982488cf558610b953dae2a08baa00054f` (status arms), `ce60632a1ed7784b9cce843c7f9fdbd51f7121de` (model-turn arms); `watchdog_dirty: false` in every headline report |
| Codex                  | `@openai/codex@0.174.0` (npm, `.tools/codex-pin`)                                                                                                                        |
| App-server flags       | `-c analytics.enabled=false --enable mcp_tool_list_changed`                                                                                                              |
| Model provider (gated) | `model_provider = "watchdog_prewarm_gate"`, `base_url = http://127.0.0.1:<port>/v1`, `wire_api = "responses"`, no auth                                                   |
| MCP SDK                | `@modelcontextprotocol/sdk@1.32.2`                                                                                                                                       |
| Node / OS              | `v22.23.3` / `darwin/arm64`                                                                                                                                              |
| Seeds                  | Fresh app-server process, fresh `CODEX_HOME`, fresh barrier dir, fresh loopback port per seed                                                                            |
| Convergence deadline   | 15 s of `mcpServerStatus/list` polling (250 ms rate limit), plus a 3 s settle window after convergence                                                                   |

## Scenario and ordering

The stdio fixture (`packages/reliability-bench/src/stdio/barrierAggregatorMain.ts`) keeps catalog truth in a shared `catalog.json` (the independent oracle) and writes an acknowledgement for every ordering step. The prewarm gate (`packages/reliability-bench/src/scenarios/prewarmGate.ts`) accepts Codex's Responses WebSocket upgrade on loopback and holds it; it never records headers or bodies. Sleeps are only timeouts.

1. Codex's first `tools/list` (owned by `session_init.mcp_manager_init`) is held; ack `list_started`.
2. Harness: `register` → fixture adds `gamma`, ack `registered_ack`, sends `list_changed`.
3. Harness: `list_hold_release` → acks `list_hold_released_ack`, `held_list_returned` (`[alpha, beta]`).
4. Codex's second `tools/list` (owned by `startup_prewarm`) is held; ack `list2_started`.
5. Gate: upgrade already held → harness sends 401 → socket close observed (`prewarmFailed`).
6. Harness: `register_delta` → fixture adds `delta`, ack `delta_registered_ack`, sends `list_changed`. (Skipped in the no-delta arm.)
7. Harness: `list2_hold_release` → acks `list2_hold_released_ack`, `held_list2_returned`.
8. Poll status to the deadline; call `gamma` and `delta`.

**Expected:** status reaches the oracle by the deadline (the controls do, in 0–22 ms after the poll loop starts).
**FAIL rule:** every ordering ack present, no hold timeout, oracle contains the expected tools, and status lacks one at the deadline, regresses, or a tool is not callable. A missing ack or hold timeout grades `INCONCLUSIVE`.

### Seed 1, trigger arm (ms from seed start)

```text
   537  harness  thread/start returned
   785  prewarm  WebSocket upgrade received, held
   876  fixture  tools/list#1 start (held)                 alpha,beta
   877  fixture  register gamma + list_changed
   923  fixture  tools/list#1 return (held snapshot)       alpha,beta
   930  fixture  tools/list#2 start (held)
   954  prewarm  401 sent (harness signal)
   955  prewarm  socket closed
   973  fixture  register delta + list_changed
   995  fixture  tools/list#2 return (held snapshot)       alpha,beta,gamma
         (no tools/list#3)
 16122  harness  last status poll                          alpha,beta  (60 polls, all alpha,beta)
 16135  harness  tools/call gamma -> ok:gamma
 16137  harness  tools/call delta -> ok:delta
```

In every control seed, Codex issues `tools/list#3` 1–5 ms after the list#2 return and status converges. In every FAIL seed there is no `tools/list#3`.

### Codex's own log for the same shape

From [`codex-debug-excerpts.txt`](./codex-debug-excerpts.txt) (`RUST_LOG=debug`, gated seed 1 from an exploratory run of the same arm):

```text
05:08:59.840368 INFO  [startup_prewarm] tools/list span new
05:08:59.844526 ERROR failed to connect to Responses WebSocket stage=Unknown
05:08:59.848969 INFO  [startup_prewarm] tools/list span close
05:08:59.849244 INFO  cancelled id=3 reason="request abandoned by the caller"
05:08:59.864688 INFO  MCP server tool list changed
```

In the debug-logged FAIL seeds, every later `mcpServerStatus/list` runs `mcp.runtime.refresh_if_dirty` through `refresh_wait`/`refresh_hold` (`operation="reconcile"`) and returns in microseconds without a `tools/list`.

## Minimization

- **Second registration not needed.** Dropping `delta` (no overlapping change) still fails 5/5: status stays `[alpha, beta]` while the oracle holds `[alpha, beta, gamma]`. The overlapping-refresh race that EXP-CAT-04 set out to test is not the cause; the abort of the prewarm-owned refresh is.
- **Timing is the trigger.** Same configuration with the connect held open, or failed after convergence, passes 10/10.
- Not minimized further: the startup hold on list#1 is what makes list#2 prewarm-owned in this harness; a variant without it was not run.

## Scope

- Surfaces: thread-scoped status catalog, direct tool calls, and the tool list of one subsequent model request with `model = "gpt-5"`. With Codex's default model, `tool_search_always_defer_mcp_tools` (on by default in `0.174.0`) keeps MCP tools out of the first request; that deferred path was not observed.
- One Codex version (`0.174.0`), flag on, one OS. With the flag off the host never starts list#2 (INCONCLUSIVE 3/3, exploratory), so this shape is unreachable there.
- The natural trigger here is an unauthenticated prewarm. Any prewarm connect failure (offline, proxy, transient network error) with the same timing has the same shape; that was not exercised beyond the loopback 401.
