# MCP-001 — Notify during in-flight `tools/list` (Codex #43642 Scenario B)

**Status:** First vertical slice harness — executable in-repo.  
**Upstream lead:** [openai/codex#43642](https://github.com/openai/codex/issues/43642) (reported against Desktop / CLI `0.153.4`).  
**Classification when stale-host fails:** `implementation_defect` (host discovery invalidation) — **not** claimed as a fresh Codex binary run until `codex` adapter is wired.

## What this reproduces

Barrier-controlled race:

1. Client starts `tools/list` (response held).
2. Server registers a new tool (`gamma`).
3. Server emits `notifications/tools/list_changed`.
4. Held `tools/list` returns **catalog A** (excludes `gamma`).
5. Observe whether the client initiates a **new** list after notify.

## Clients under test

| Adapter | Behavior |
| --- | --- |
| `stale-host` | Real `@modelcontextprotocol/sdk` Client; ignores `list_changed` (models reported Codex Desktop behavior) |
| `refreshing-host` | Same SDK Client with `listChanged.tools.onChanged` refresh |

Codex `0.153.4` binary adapter: **pending** (`codex` not required for this slice). Pins: [`../pins.json`](../pins.json).

## Reproduce

```bash
# Unit evidence (no network)
npm run test:unit -- test/unit/reliability-bench/catalogRace.test.ts

# Write last-run / schedule / observation JSON into this directory
npm run reliability-bench -- --host both
# or: --host stale-host | refreshing-host
```


## Independent oracle

Evidence layers: protocol + execution (server tool set) + host list requests.  
Watchdog diagnosis is **not** ground truth. In-flight list completion after notify is **not** counted as a post-notify refresh.

## Schedule (seed + barriers)

See `schedule.json` after a run. Seed alone is insufficient; steps record wait/signal decisions.

## Policy baselines (same race)

| Policy | Expectation on stale-host race |
| --- | --- |
| Notify-only (no re-list) | Misses `gamma` |
| Poll-only | Sees `gamma` |
| Hybrid (notify → poll) | Sees `gamma` |

## Maintainer pack layout

- `README.md` (this file)
- `versions.lock` / `../pins.json`
- `scenario.json`
- `reproduce.sh`
- `schedule.{stale,refreshing}.json`, `observation.*.json`, `last-run.*.json` (generated)
- `schedule.json` / `observation.json` / `last-run.json` (last host in the run)
- `root-cause.md`
- `../../reports/keep-kill-ledger.jsonl` (policy A1/A2/A3 rows)

