# EXP-CAT-02 diagnostic (M017)

**Mode:** diagnostic (no method-win claim)  
**Fixture evidence:** experimental-control hosts via `npm run reliability-bench -- --card EXP-CAT-02-stale-overwrite`

## Observed

- `broken-overwrite-host`: reach=reached, trigger=triggered, detect=detected, verdict=FAIL
- `refreshing-host`: trigger=not_triggered (correct refresh), detect=missed/not applicable for FAIL expect
- Live Codex: `hostFacingCatalog=unsupported` when resolved without observe path → would be INCONCLUSIVE

## Two hypotheses (for live Codex / CAT-02)

1. **H1 — Target fixed:** current Codex no longer publishes stale-after-fresh under Scenario B.
2. **H2 — Adapter blind:** we cannot observe the model-facing catalog, so Trigger/Detect cannot be scored on live hosts.

## Discriminating measurement

Run pinned hist `0.153.4` vs current with the same saved schedule **once** `hostFacingCatalog` is not `unsupported`. If hist triggers and current does not → bounded negative on current. If both cannot be observed → roadblock `unsupported_host_signal`, fix adapter (Reach/observe) before claiming FAIL/PASS.

## Failing gate on live path today

**Reach/observe:** `unsupported_host_signal` until Codex host-facing observe lands.

## Nominated lever (M018)

Fixture path already Trigger+Detect on `broken-overwrite-host`. Implement Watchdog-side **publication guard** ablation (`applyCatalogPublication` with `epoch_plus_generation`) and unit-prove it rejects stale generations — hold schedule fixed; do not tune thresholds.
