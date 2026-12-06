# MCP-001 — Notify during in-flight `tools/list` (Codex #43642 Scenario B)

**Status:** Methodology-hardened experimental-control harness on `main` (see hardening PR).  
**Upstream lead:** [openai/codex#43642](https://github.com/openai/codex/issues/43642).  
**Next pack:** MCP-002 — released Codex binaries on the same barriers.

## What this pack proves

Barrier-controlled race with an **observe-only** ledger:

1. Client starts `tools/list` (first list held; snapshot-at-start).
2. Server registers `gamma` and emits `notifications/tools/list_changed`.
3. Concurrent refresh lists see the **live** catalog; the held list still returns catalog A.
4. Host catalog commits are recorded as observed (oracle never suppresses stale overwrites).
5. Reconciliation policies discover catalogs through a separate MCP probe (not injected server truth).

## Experimental-control hosts (SDK)

| Adapter | Role | Behavior |
| --- | --- | --- |
| `stale-host` | Negative control | Receives `list_changed`, does not refresh |
| `refreshing-host` | Positive control | Refreshes on notify; discards older in-flight results |
| `broken-overwrite-host` | Defect injection | Refreshes, then applies stale in-flight completion over the newer catalog — **oracle must detect** |

These programme known behaviors so the harness can be validated. Independent third-party clients land in MCP-002.

## Reproduce

```bash
npm run test:unit -- test/unit/reliability-bench/catalogRace.test.ts
npm run reliability-bench -- --host all
# or: --host stale-host | refreshing-host | broken-overwrite-host
```

## Oracle

- Immutable protocol events (`client.tools_list.response`, notifies, server register).
- Separate `host.catalog.commit` stream (observed state).
- Expected catalog computed independently; compared to observed.
- `stale_discovery_overwrite` when a commit containing `gamma` is followed by one without it.

## Schedule

`schedule.json` records wait/signal/note steps. `replaySchedule()` re-executes wait/signal against a live `BarrierSet`. Host settle uses barriers (`notify_received`, `refresh_*`, `catalog_committed`) with timeouts that classify missing events — not sleeps that invent order.

## Policy baselines (MCP probe)

| Policy | How it discovers | Decision gate |
| --- | --- | --- |
| A1 notify-only | On notify → one MCP `tools/list` | Empirical + drop-notify fault |
| A2 poll-only | Always MCP `tools/list` | `narrow` (anti-entropy component) |
| A3 hybrid | On notify → MCP `tools/list` | **`measure`** until fault-injection comparison completes |

Metrics: protocol request count, discovery latency, stale catalog duration, false removals.

## Pack layout

- `README.md` · `scenario.json` · `versions.lock` · `../pins.json`
- `reproduce.sh`
- `schedule.*.json` · `observation.*.json` · `last-run.*.json`
- `root-cause.md`
- `../../reports/keep-kill-ledger.jsonl`
