# Interview / onboarding guide (engineering)

Use with [`WALKTHROUGH.md`](../../WALKTHROUGH.md) and [`source-map.md`](./source-map.md).

## Warm-up (5 min)

1. Open Overview vs Extensions README — which is the product UI?
2. Why can Watchdog be green while the editor still looks broken (or the reverse)?

## Core (20 min)

1. Trace one probe: connect → ping → listTools → deriveState. When is `healthy` legal?
2. Show where bare “retry” abstains instead of `spawn.closed`.
3. Explain `verifyRecovery` rejecting before-only green.
4. Produce a schema witness for a tightened numeric range.

## Stretch

1. Add a FailureBench held-out scenario and score a false-healthy prediction.
2. Run `npm run verify-walkthrough` and interpret a Mermaid lint failure.
