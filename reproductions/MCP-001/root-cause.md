# MCP-001 root cause (harness finding)

## Observed (stale-host adapter)

Under barrier Scenario B, the server registers `gamma` and sends `tools/list_changed` while the initial `tools/list` is held. The completed list returns catalog A (`alpha`, `beta`). The stale-host adapter does not initiate a new `tools/list` after the notification. Independent ledger: `hostRequestedUpdatedCatalog=false`, `clientFacingCatalogRefreshed=false`.

## Mechanism

Host discovery invalidation missing or no-op on `notifications/tools/list_changed` (matches the shape described in Codex #43642 comments / independent protocol check in that issue).

## Harness note (SDK)

`@modelcontextprotocol/sdk` Client `listChanged` defaults `debounceMs=300` and `autoRefresh=true`. The bench sets `debounceMs:0` and drives refresh explicitly so notify is observed inside the barrier window (not after an artificial sleep).

## Classification

`implementation_defect` for the **stale-host stand-in**.  
**Do not** file against Codex until the real `codex@0.153.4` (and current) binary adapters reproduce the same ledger under the same barriers.

## Counterfactual next

Reverse notify vs discovery-completion order; compare refreshing-host and (when available) Gemini CLI `refreshTools` path.
