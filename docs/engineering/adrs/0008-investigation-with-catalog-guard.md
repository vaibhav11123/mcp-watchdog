# ADR 0008 — Investigations compose with Catalog Guard

## Status

Accepted (2026-12-27)

## Context

Catalog Guard and Investigate Server both wrap one stdio server entry in
the host's MCP config: Guard runs `dist/cli.js guard -- <cmd>`, an
investigation runs `dist/cli.js record --log-dir <dir> -- <cmd>`. Today each
refuses a server the other wraps (`catalog_guard_active`, and "Stop the
investigation first"). The servers most worth investigating are often the
ones with catalog trouble, which are the ones people guard.

## Decision

The two wrappers compose, with the recorder outermost:

```
host → record → guard → server
```

- The recording shows exactly what the host sent and received, including
  the effect of Catalog Guard. That is the session the user asked about.
- Starting an investigation on a guarded server wraps the existing guarded
  command. Enabling Catalog Guard on a recorded server inserts the guard
  inside the recorder, never outside it.
- Stopping an investigation removes only the recorder layer and keeps
  Catalog Guard. Disabling Catalog Guard removes only the guard layer and
  keeps the recording running.
- Watchdog's own monitor unwraps both layers and probes the original
  server, so its health probes never appear in the host's recording and
  never pass through the guard.
- Each edit keeps the existing preview, backup and in-place single-entry
  restore. A layer Watchdog doesn't recognise is left untouched and the
  action is refused with a reason.

## Consequences

- The refusal reasons `catalog_guard_active` and "Stop the investigation
  first" go away. Unit tests cover all four enable/disable orders and a host
  test covers one round trip.
- The report states that the session was recorded through Catalog Guard,
  so a reader can tell guarded traffic from raw server traffic.
