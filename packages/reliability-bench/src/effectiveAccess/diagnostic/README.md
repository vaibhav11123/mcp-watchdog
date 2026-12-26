# Effective-access diagnostic (`ea-d1`)

Says, from evidence alone, when an observation can no longer be trusted: which boundary
revision each tool call was made under, whether it is outside the declared policy, and whether
the boundary has changed since. Built on the evidence model (`../evidence/`) and the classifier
(`../classifier/`): receipts come from `filesystemReceipts`, labels from `classifyReceipts`, and
run sufficiency from `gateReceipts`. Nothing here re-derives a boundary or a verdict.

Everything exported from `index.ts` is pure (no I/O, no `vscode`, no runtime dependency).
`cli.ts` reads files. The Watchdog-side entry is `src/effectiveAccess.ts`, which re-exports this
module and adds one-line summaries; it is not wired into the extension yet.

| Mode                     | Input                                         | Module       | Supports                                                                                                  |
| ------------------------ | --------------------------------------------- | ------------ | --------------------------------------------------------------------------------------------------------- |
| Offline diagnosis        | Recorded wire-tap logs plus harness config    | `offline.ts` | "Made under boundary revision N; outside the declared policy"; "the boundary changed after it"; `unknown` |
| Live monitoring (opt-in) | Records streamed by the recorder              | `live.ts`    | "Flagged at time T", with latency from the recorded response; timestamp order only                        |
| Enforcement (separate)   | A synchronous point in the proxy or host hook | none         | "Refused" and "before the parent used it"; a separate capability with its own work order                  |

`DIAGNOSTIC_MODES` (`modes.ts`) carries the same table, and `modeSupports(mode, claim)` is true
only for an implemented mode that lists the claim.

## Offline diagnosis

```ts
import { parseWireTapLog } from '../../wiretap/format';
import { diagnoseRun } from './index';

const { records, unparsed } = parseWireTapLog(text);
const report = diagnoseRun([
  {
    label: 'child-b',
    records,
    unparsedLines: unparsed,
    attribution: { agent_id: 'child-b', parent_agent_id: 'parent', basis: 'one server per child' },
    policy: { policy_id: 'P-PAIR', role: 'B', declared: { allow: ['/w/b', '/w/shared'] } },
  },
]);
```

Options: `requiredLayers` and `minimumGrade` pass to the classifier and the gate; `contractFor`
marks differences the server contract predicts as `documented`.

Per observation (`ObservationDiagnosis`):

| Field                                                   | Meaning                                                                              |
| ------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| `revision`, `effective_scope`                           | From the receipt; `null` when unknown                                                |
| `access`, `policy_verdict`, `boundary_class`, `finding` | The classifier's labels; `access` is `not_an_access` for a path-less metadata call   |
| `boundary_grants_prohibited`                            | The scope in force grants a location the policy prohibits, used or not               |
| `boundary_since`                                        | `changed` (with the revision, record and wall clock), `unchanged`, or `unknown`      |
| `status`                                                | `not_an_access`, else `outside_policy` > `superseded` > `unknown` > `holds`          |
| `attributable`, `reconstructable`                       | From the evidence model's six questions                                              |
| `request`, `response`                                   | Record, monotonic time and wall clock                                                |
| `statement`                                             | One sentence, e.g. "read_text_file by child-b was made under boundary revision 1; …" |
| `unknown_reasons`                                       | Why anything above is undecided                                                      |

`boundary_since` compares the scope of the observation's revision with every later revision. It
is `changed` at the first later revision whose scope is known to differ (`change_may_be_earlier`
when an unobserved revision lies between), `unchanged` when every later revision re-applied the
same scope, and `unknown` when a scope was not observed, records were lost after the
observation, or a later roots outcome had no pending refresh. A revocation is a change.

Per session: the boundary timeline, `boundary_changes` (every roots application that follows an
observation under an earlier revision, with the agents and observations it supersedes), the
evidence gate, counts per status, and the session limitations. `diagnoseRun` adds totals; its
`evidence` is `inconclusive` when any session's gate is, and then the run supports no claim.

Removing a required layer makes every access observation `unknown`, as `protocol.json`
(`utilityCriteria.unknownRate.layerRemoved`) requires.

A filesystem call that names no path and calls a tool that touches no file
(`list_allowed_directories`, `FILESYSTEM_METADATA_TOOLS` in the adapter) is `not_an_access`: no
policy applies to it, it carries no access or layer `unknown_reasons`, and it is counted apart from
the four access statuses. A path-less call to any other tool stays `unknown`.

### CLI

```bash
node node_modules/tsx/dist/cli.mjs packages/reliability-bench/src/effectiveAccess/diagnostic/cli.ts \
  --log child-a.jsonl --config child-a.json --log child-b.jsonl --config child-b.json [--text] [--out report.json]
```

Each `--config` (a `DiagnosticSessionConfig`: `label`, `attribution`, `policy`, `sessionId`,
`serverInstanceId`) applies to the `--log` before it. Exit 0 after a diagnosis, whatever it
found; 2 on a usage or input error.

## Live monitoring

```ts
const monitor = new LiveAccessMonitor(config, { onFlag, schedule: (run) => setImmediate(run) });
const sink = createMonitoredSink(createFileSink(logPath), monitor); // give this to the recorder
// … session runs …
const { final, flags, disagreements } = monitor.finish();
```

Each pass runs the offline diagnosis on the records so far. A flag is emitted the first time an
observation has a recorded response (`outside_policy`, `within_policy`, `unknown` or
`not_an_access`), and once per
`boundary_changed`. Flags carry `evidence_record`, `evidence_wall_clock`, `flagged_wall_clock`,
`latency_ms` and `precedence: 'timestamp_order_only'`. `finish()` diagnoses the whole log and
lists every observation where the live flag and the final diagnosis disagree, for the latency and
accuracy experiments (`ea-x5`).

Host-to-server frames never trigger a pass. The monitored sink writes to the log first: a failed
log write is rethrown before the monitor sees the line, so both see the same gap; a monitor
failure is swallowed so recording and forwarding never depend on it.

The wire-tap proxy runs it opt-in:

```bash
node node_modules/tsx/dist/cli.mjs packages/reliability-bench/src/stdio/wireTapProxyMain.ts \
  --log session.jsonl --monitor flags.jsonl --monitor-config child-b.json -- <server cmd> ...
```

It appends one JSON line per flag, then a `summary` line (final counts, boundary changes,
evidence outcome, disagreements) when the session ends. Without `--monitor` the diagnostic is not
loaded and the proxy behaves exactly as before.
