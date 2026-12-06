# MCP-002 — Real-client Scenario B (Codex)

**Status:** Scaffold started — stdio aggregator + CallTool path + Codex binary resolver.  
**Depends on:** MCP-001 methodology hardening (observe-only oracle, fair MCP policies, schedule replay).

## Goal

Run the identical Scenario B against released Codex (`0.153.4` historical + current), capture JSON-RPC, and verify `gamma` is **callable** — not only listed.

## In tree now

- In-memory fixture implements `tools/call` (`ok:<name>`).
- Stdio aggregator entry: `packages/reliability-bench/src/stdio/aggregatorStdioMain.ts` (env-timed hold/register bootstrap; barrier IPC next).
- `resolveCodexBinary()` in `packages/reliability-bench/src/adapters/codex.ts` (`CODEX_BIN` or `PATH`).

## Next implementation steps

1. Install pinned Codex releases; record versions in `versions.lock`.
2. Drive Scenario B over stdio with process adapter (not env sleeps for order).
3. Capture wire log; assert `tools/call` on `gamma` succeeds after refresh path.
4. Repeat on one independent non-Codex client.
5. Export pack artifacts here.

Pins: [`../pins.json`](../pins.json).
