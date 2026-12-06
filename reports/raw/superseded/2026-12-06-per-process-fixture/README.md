# Superseded: MCP-002 live Codex runs with a per-process fixture

These files are the live CAT-02 runs from 2026-12-06 02:53–03:05 UTC, kept unchanged for audit.
Current evidence: [`reproductions/MCP-002/`](../../../../reproductions/MCP-002/).

## What these runs reported

- Codex `0.153.4`: thread-scoped status `[alpha, beta]` after release, 3/3 seeds graded FAIL.
- Codex `0.174.0 --enable mcp_tool_list_changed`: `[alpha, beta, gamma]`, 3/3 PASS.

## Why the 0.153.4 FAIL does not stand

The barrier aggregator kept its catalog in process memory. Codex `0.153.4` starts new MCP server processes to answer `mcpServerStatus/list`. In each seed's `agg_debug` notes:

- Three aggregator processes started. Only the first consumed the `register` barrier and added `gamma`.
- The later processes began with `[alpha, beta]`, which was correct for them, and each held its own first `tools/list`.
- All three held responses returned through the fixture's 25 s hold timeout, not through the harness release barrier.

So the status catalog matched the truth of the process that answered it, and the release ordering was not proven. Rerun with shared catalog truth, one global hold, and release/return acks, `0.153.4` passes 3/3.

`ADOPTION-PACKET.withdrawn.md` was a local draft built on these runs. It is withdrawn. Its model-facing rows for `0.153.4` came from the same per-process fixture and are not carried forward.
