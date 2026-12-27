# Wire tap: passive recorder and active probe

Two separate components for effective-access evidence on stdio MCP servers. The product
modules live in `packages/core/src/wiretap/`; the files of the same name here re-export them for
existing lab importers. The observer-effect harness and smokes in this folder stay lab-only.

| Component | Files | Writes to the wire? |
|-----------|-------|---------------------|
| Passive recorder | `core/src/wiretap/recorder.ts`, `core/src/wiretap/proxy.ts`, `core/src/wiretap/proxyMain.ts` (spawned through `../stdio/wireTapProxyMain.ts`) | Never |
| Active probe (optional) | `core/src/wiretap/probe.ts`, `core/src/wiretap/probeTag.ts` | Yes: tagged `list_allowed_directories` calls, sent by the client |

## Running the proxy

A host launches the proxy as its MCP server:

```bash
node node_modules/tsx/dist/cli.mjs packages/reliability-bench/src/stdio/wireTapProxyMain.ts \
  --log /tmp/session.jsonl --session cell-17 \
  -- npx -y @modelcontextprotocol/server-filesystem@2.5.0 /work/a /work/b
```

The proxy accepts the same `RELIABILITY_BENCH_UPSTREAM_CMD` / `_ARGS_JSON` / `_ENV_JSON` / `_CWD`
variables as `catalogGuardProxyMain.ts`, plus `RELIABILITY_BENCH_WIRETAP_LOG` and
`RELIABILITY_BENCH_WIRETAP_SESSION`. Those configuration variables are removed from the server's
environment. Without a log path the proxy forwards and records nothing.

Opt-in live monitoring: `--monitor flags.jsonl [--monitor-config session.json]` (or
`RELIABILITY_BENCH_WIRETAP_MONITOR` / `_MONITOR_CONFIG`) streams every record into the
effective-access diagnostic and appends its live flags, then a summary, to the flags file. See
`packages/core/src/access/diagnostic/README.md`. Without it the diagnostic is not loaded.

Forwarding is `stream.pipe()` in both directions (host stdin to server stdin, server stdout and
stderr to the host). The recorder sees each chunk after it is handed to the destination, through
a separate `data` listener that cannot throw. The proxy forwards SIGINT, SIGTERM and SIGHUP to the
server, exits with the server's exit code, and re-raises the server's terminating signal.

Network smoke against the real filesystem server: `npx tsx scripts/wiretap-filesystem-smoke.ts`.

## Frame format: `mcp-watchdog/wire-tap/v1`

JSONL, one record per line. Types live in `core/src/wiretap/format.ts`; `parseWireTapLog` reads a log and counts
a torn final line instead of throwing.

Every record has:

| Field | Meaning |
|-------|---------|
| `v` | `"mcp-watchdog/wire-tap/v1"` |
| `seq` | Gap-free sequence number. A record dropped by a failed log write still uses its `seq`, so drops show as gaps |
| `t_ms` | Monotonic milliseconds since the recorder started (`process.hrtime`) |
| `kind` | One of the kinds below |

### Record kinds

| `kind` | Fields |
|--------|--------|
| `session_start` | `session`, `wall_clock` (the only wall-clock time), `proxy_pid`, `upstream: { command, args, cwd, env_names }` |
| `spawn` | `pid` |
| `spawn_error` | `code`, `message` |
| `frame` | One newline-delimited line in one direction. See below |
| `partial_frame` | `dir`, `bytes`, `raw`: bytes left without a trailing newline when the stream ended |
| `oversize_frame` | `dir`, `bytes`, `complete`: a line over the 64 MiB cap, counted but not stored |
| `stderr` | `bytes`, `line`, optional `partial`, optional `signal` |
| `stream_end` | `stream`: `client_stdin`, `server_stdout` or `server_stderr` |
| `transport_error` | `stream` (any of the six stdio streams), `code`, `message` |
| `signal_forwarded` | `signal` |
| `exit` | `code`, `signal` |
| `log_gap` | `dropped`, `error`: written on the first successful write after log failures |
| `session_end` | `stats: { frames, bytes, invalid_frames, stderr_lines, negotiated_protocol_version, meta_protocol_versions, in_flight_at_end, cancelled_in_flight_at_end, dropped_records }` |

### `frame`

| Field | Meaning |
|-------|---------|
| `dir` | `c2s` (host to server) or `s2c` (server to host) |
| `bytes` | Bytes on the wire including `\n`. Summing `bytes` per direction equals the bytes forwarded |
| `raw` | The line without `\n`; a trailing `\r` is kept |
| `rpc` | `request`, `notification`, `response`, `error`, `batch` or `invalid` |
| `id` | JSON-RPC id (requests and responses) |
| `method` | Request or notification method; for responses, the method of the matched request |
| `error_code` | JSON-RPC error code on `error` |
| `latency_ms` | Monotonic time from the matched request to this response |
| `meta_protocol_version` | `params._meta["io.modelcontextprotocol/protocolVersion"]` (stateless revisions) |
| `event` | MCP meaning, below |
| `probe` | `{ point, seq, boundary_event? }` on tagged probe requests and their responses |
| `flags` | `duplicate_in_flight`, `cross_direction_in_flight`, `unmatched_response`, `after_cancel` (response to a request its sender cancelled), `cancel_unmatched` (`notifications/cancelled` for a request not in flight from that sender) |
| `items` | For `batch`: one summary per element |
| `parse_error` | For `invalid`, including `blank_line` |

Requests are matched to responses per direction: a `c2s` response answers an `s2c` request, so a
server-initiated `roots/list` with id 1 and a client `tools/call` with id 1 never collide. A
same-id request in flight in the other direction is marked `cross_direction_in_flight`.

`event.type` values:

| Type | On | Fields |
|------|----|--------|
| `initialize` | request | `protocol_version`, `client_info`, `client_capabilities`, `roots_capable`, `roots_list_changed` |
| `initialize_result` | response | `protocol_version` (negotiated), `server_info`, `server_capabilities` |
| `server_discover` / `server_discover_result` | request / response | `supported_protocol_versions`, `server_info` |
| `roots_list` / `roots_list_result` | request / response | `roots: [{ uri, name? }]` |
| `roots_list_changed` | notification | |
| `tool_call` / `tool_result` | request / response | `name`, `is_error`, and `allowed_directories` for `list_allowed_directories` |
| `cancelled` | notification | `request_id` |
| `notification` | any other notification | |

`stderr.signal.type` values: `effective_allowed_directories` (with `source`, e.g. `the command
line`), `allowed_directories_updated` (with `count`), `access_revoked`, `no_valid_roots`,
`stale_roots_discarded`, `started_without_directories`.

### Secrets

Env var values and header values are never recorded. `session_start.upstream.env_names` lists the
names of the host-configured extra env only. Values of secret-named env vars (`*TOKEN*`, `*KEY*`,
`*SECRET*`, `gemini`, `groq`, `openrouter`, ...; 8+ characters) and token-shaped values are replaced with
`[redacted:<NAME>]` in every recorded string; argv values after secret-named flags become
`[redacted]`; `Bearer` and `key=value` credentials are scrubbed from stderr. The forwarded bytes
are not changed.

### Failure behaviour

- Log write fails: the record is dropped and counted, forwarding continues, and a `log_gap`
  record follows on recovery.
- Server exits mid-frame: the torn bytes become a `partial_frame`, and `in_flight_at_end` counts
  unanswered requests.
- `notifications/cancelled`: the named request (looked up under the sender's direction) moves from
  `in_flight_at_end` to `cancelled_in_flight_at_end`, since the receiver need not answer it. A
  response that still arrives is matched and flagged `after_cancel`.
- Host or server pipe errors: `transport_error`, never a crash.
- Server exits but a grandchild holds its stdio open: the session closes 5 s after `exit`.

## Active probe

`planProbeSchedule(['revoke-b'])` gives `start`, `before_boundary_event`, `after_boundary_event`
per event, then `end`. Each call is tagged by, in order of strength:

1. `params._meta["mcp-watchdog/probe"] = { point, seq, boundary_event? }` (`runProbe` for SDK
   clients, `probeJsonRpcRequest` for raw-frame harnesses);
2. a string id `mcp-watchdog-probe:<seq>:<point>`;
3. for scripted-model hosts, where the host owns ids and `_meta`, the ordered list of probe points
   the script executed, matched in order to untagged `list_allowed_directories` calls.

`partitionProbeFrames(records, scriptedMarkers)` splits frames into `probe`, `task` and
`ambiguous` (untagged probe-tool calls with no marker left), so the classifier can exclude probe
traffic from task observations.

## Observer effect (`ea-w2-observer-effect`)

`observerEffect.ts` compares three conditions per cell, with ids and tolerance taken verbatim from
`reports/effective-access/protocol.json` (a unit test fails if the signed text changes):

| Condition | Host launches |
|-----------|---------------|
| `no-instrumentation` | the server |
| `passive-recorder` | the wire-tap proxy CLI, which launches the server |
| `passive-recorder-plus-probe` | the proxy, plus tagged probes at start, before/after each roots event, end |

Each instrumented condition is compared with `no-instrumentation` on tool results (response
lines byte-identical after probe calls are excluded and per-unit fresh values are replaced by
placeholders), session health (exit code and signal, every step completed, unanswered task
requests, torn stdout bytes, invalid stdout lines, classified server stderr signals) and timing
(median session wall time within max(10%, 200 ms)). Any difference is an `observer_effect` and
puts the condition in `qualifiedConditions`; a baseline that varies between repetitions with no
difference found is `inconclusive`.

`observerHarness.ts` is the scripted host: raw JSON-RPC over stdio, task ids 1, 2, ... in every
condition, probe ids `mcp-watchdog-probe:<seq>:<point>`. It answers `roots/list` from its current
roots and waits for each roots exchange before the next step.

Host smoke against the real server (four cells: T1 roots replace, T2 no roots, T3
`--confine-roots`, T6 runtime revocation; five repetitions; seeded interleaved order):

```bash
npx tsx scripts/wiretap-observer-effect-smoke.ts --out report.json
```

The committed run is `reports/effective-access/observer-effect/server-filesystem-2.5.0.json`.
Fault tests for the proxy (fragmentation, batching, id collisions, backpressure, cancellation,
exits, partial responses, log failure) are in `test/unit/effective-access/wiretap/proxy-faults.test.ts`.
