# ADR 0002 — FailureBench held-out set

## Status

Accepted (experiment)

## Context

Tuning classify/diagnose against the same fixtures used for “proof” inflates accuracy.

## Decision

Maintain `DEV_SCENARIOS` for iteration and `HELD_OUT_SCENARIOS` never tuned in the same commit series. Ground truth comes from the fixture catalog, not from Watchdog output.

## Consequences

Held-out misses enter the quality loop (fix harness or classifier) before marketing claims.
