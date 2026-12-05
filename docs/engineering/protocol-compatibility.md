# Protocol compatibility (stdio MCP probes)

Watchdog probes MCP servers over **stdio** (and related host paths). Compatibility claims require:

1. **Observed** listTools / callTool / ping outcomes as `EvidenceResult`, not assumed green after connect.
2. **Schema witnesses** when arguing breaking tool-input changes (`witness.ts`).
3. **Generation** stamps so late replies cannot flip an older probe’s health.

## What “compatible” means here

| Claim | Required proof |
|-------|----------------|
| Server reachable | Connect observed; not alone = healthy |
| Tools discoverable | `discovery` evidence success with tool list |
| Callable | `execution` evidence (auth/ping or tool call) success |
| Schema broke callers | Witness argument outside new language |
| Recovered | Postcondition observation after recovery act |

## Out of scope (do not claim)

- Guaranteeing all MCP transports (HTTP/SSE) behave identically without a probe path that observed them.
- Marketing “always healthy” — dual-truth UI may show host vs probe disagreement; that is intentional.
