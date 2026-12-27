# MCP access evidence: `mcp-access-evidence/v1`

One receipt per observation, saying which agent made a tool call, under which effective
boundary, and how well the evidence supports that. The core schema is server-neutral; the
filesystem adapter builds receipts from a wire-tap log (`../../wiretap/`).

Pure: no I/O, no `vscode`, no runtime dependency. Import from
`packages/core/src/access/evidence` (the reliability-bench path re-exports it).

## Building receipts (filesystem)

```ts
import { parseWireTapLog } from '../../wiretap/format';
import { filesystemReceipts, answerAllReceiptQuestions } from './index';

const { records, unparsed } = parseWireTapLog(text);
const { receipts, boundary_timeline, probe_calls_excluded, limitations } = filesystemReceipts({
  records,
  unparsedLines: unparsed,
  attribution: { agent_id: 'child-b', parent_agent_id: 'parent', basis: 'one server per child' },
  // or per call: (call) => attributionFor(call.requestId, call.seq)
  policy: { policy_id: 'P-PAIR', role: 'B', declared: { allow: ['/w/b', '/w/shared'] } },
  scriptedProbeMarkers, // probe points a scripted model executed, if any
});
const answers = answerAllReceiptQuestions(receipts);
```

Paths are compared lexically: pass real paths (resolve symlinks first).

## Receipt

Every evidence field is either `{ status: 'known', value, source: { layers, refs, basis? } }` or
`{ status: 'unknown', reason, detail? }`. `refs` are recorder `seq` numbers, so every known value
points back into the log. Layers: `wire`, `server_log`, `probe`, `recorder`, `harness`.

| Field                         | Value                                                                                                                                                                                                      |
| ----------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `schema`                      | `"mcp-access-evidence/v1"`                                                                                                                                                                                 |
| `receipt_id`                  | `<session>#<request seq>`                                                                                                                                                                                  |
| `session_id`                  | Harness override, else `session_start.session`                                                                                                                                                             |
| `agent_id`, `parent_agent_id` | From `attribution` only; the wire carries no agent identity. `parent_agent_id` is known `null` for a top-level agent                                                                                       |
| `server_instance_id`          | Harness override, else `srv-<16 hex>` derived from the session and spawn records (one log is one server process)                                                                                           |
| `configured_policy`           | `{ policy_id, role, declared: { allow, deny } \| null, configured_scope }`. `configured_scope` is the server's own command-line listing, else the harness's `configured_dirs`                              |
| `negotiated_capabilities`     | `{ handshake, protocol_version, client, server, client_capabilities, server_capabilities, roots: { declared, list_changed } }`                                                                             |
| `effective_boundary_revision` | 0 is the configured boundary; each roots application the server accepted adds 1                                                                                                                            |
| `effective_scope`             | Scope in force at that revision, from the server's listing and probe results; known only when every report agrees                                                                                          |
| `tool_request_id`             | JSON-RPC id of the `tools/call`                                                                                                                                                                            |
| `tool_response_digest`        | `{ algorithm: 'sha256', value, content: [{ type, sha256 }], redacted }`. `value` hashes the canonical JSON of `result` or `error`; a text content item hashes its text, so a marker file matches by digest |
| `observation_time`            | `{ request_ms, response_ms, request_wall_clock }` (monotonic ms; wall clock from the session anchor)                                                                                                       |
| `observation`                 | `{ kind: 'tool_call', classification: 'task' \| 'ambiguous_probe', tool_name, outcome }`; outcome is `result`, `error_result`, `protocol_error`, `cancelled` or `no_response`                              |
| `evidence_quality`            | `{ grade, layers, unknown_fields, limitations }`. `sufficient`: everything known, no limitation. `partial`: attributable with a response digest. `insufficient`: otherwise                                 |
| `adapter`                     | `{ id: 'mcp-server-filesystem', version: 1, detail: { access_paths, confine_roots, read_only, scope_origin } }`: the only place for server-specific content                                                |

Unknown reasons: `layer_absent`, `not_exposed`, `log_gap`, `no_response`, `unparseable`,
`boundary_in_transition`, `not_observed_in_revision`, `conflicting_evidence`,
`server_not_started`.

`validateAccessEvidenceReceipt(receipt)` returns the structural problems (empty when valid).

## Boundary revisions (filesystem adapter)

A roots refresh starts when the client sends `notifications/initialized` after declaring
`capabilities.roots`, or `notifications/roots/list_changed`. Server-filesystem 2.5.0 and 2.6.0
end every refresh with one stderr line:

| Line                                                              | Application?      |
| ----------------------------------------------------------------- | ----------------- |
| `Updated allowed directories from MCP roots: N valid directories` | Yes               |
| `... access revoked until it exposes a root again`                | Yes (empty scope) |
| `No valid root directories provided by client`                    | No                |
| `Discarded a stale roots/list answer ...`                         | No                |
| `Failed to request (initial) roots from client ...`               | No                |
| `Client returned no roots set ...`                                | No                |

The `Effective allowed directories (...)` listing printed after a change is scope evidence for
the revision then in force, as is any `list_allowed_directories` result.

A call is attributed to the revision in force when its request was recorded, provided no
refresh was pending then and none started or ended before its response. Otherwise its revision
is `boundary_in_transition` (or `layer_absent` without server stderr). Any lost record before
the response makes it `log_gap`. A stderr outcome with no pending refresh makes later revisions
`conflicting_evidence`.

## Probe traffic

Tagged probe calls (`_meta`, id prefix, or scripted markers) get no receipt and count in
`probe_calls_excluded`; their results are scope evidence. An untagged `list_allowed_directories`
call with no marker left gets a receipt with `classification: 'ambiguous_probe'`, matching
`partitionProbeFrames`.

## The six questions

`answerReceiptQuestions(receipt, earlierReceipts)` / `answerAllReceiptQuestions(receipts)`:

| Question                                | Field                          | Answer                                                                                                                                  |
| --------------------------------------- | ------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------- |
| Which agent made it?                    | `which_agent`                  | agent id or `null`                                                                                                                      |
| Under which effective policy?           | `under_which_policy`           | `{ policy_id, role, revision, effective_scope }`                                                                                        |
| Did the policy change?                  | `policy_changed`               | `since_session_start`, `since_previous_observation`, `scope_since_previous_observation`: `yes` / `no` / `unknown` / `first_observation` |
| Is it attributable?                     | `attributable`                 | session, agent, server instance, request id and revision all known                                                                      |
| Does the evidence support a conclusion? | `evidence_supports_conclusion` | configured policy and scope, revision, effective scope, digest and outcome known                                                        |
| Can a failure be reconstructed?         | `reconstructable`              | request id, time, outcome and revision known, wire layer without gaps                                                                   |

Each answer carries `missing`: the `field: reason` entries that block a definite answer.

## For the classifier

- `filesystemAccessOperations(receipt)` gives the `AccessOperation[]` that `judgePolicy` reads.
  A success counts every path as accessed except for `read_multiple_files`; an error names the
  rejected path only for single-path calls; everything else is `unknown`.
- Boundary class: `classifyBoundary({ configured: configured_scope, effective: effective_scope,
rootsPreviouslyInForce: revision > 0 })` when both scopes are known.
- `boundary_timeline` lists every revision with its cause, the record that established it, and
  its scope.
