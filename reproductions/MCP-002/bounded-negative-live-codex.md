# Bounded result — live Codex Scenario B (`MCP-002`)

**Surface:** thread-scoped `mcpServerStatus/list` only. The model-facing tool list is not observed.

Under ack-proven Scenario B with a shared-truth oracle, neither pinned Codex version leaves the status catalog without `gamma`:

| Pin                                      | Seeds   | Verdict                                                    |
| ---------------------------------------- | ------- | ---------------------------------------------------------- |
| `0.153.4`                                | 1, 2, 3 | PASS (status re-discovers through new server processes)    |
| `0.174.0 --enable mcp_tool_list_changed` | 1, 2, 3 | PASS (single connection re-lists after the stale response) |

Bounds of this negative:

- One race shape (one registration during one held startup `tools/list`), one OS, three seeds per pin.
- `0.174.0` default configuration (flag off) was not run under this harness revision.
- Overlapping refreshes (a second change while a refresh is in flight) are covered by EXP-CAT-04 ([`MCP-004`](../MCP-004/README.md)).
