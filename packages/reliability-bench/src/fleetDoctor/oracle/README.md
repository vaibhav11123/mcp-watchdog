# Fleet Doctor oracle (FD-06)

Independent scorer for Fleet Doctor episodes. It reads the hidden `fleet-episode/v1` manifest and
the recorded history, and nothing else. It imports only the shared schemas (`vocabulary`,
`manifest`, `finding`) and takes `evidence.ts` as types only.
`test/unit/fleet-doctor/oracle/independence.test.ts` enforces the import boundary.

```bash
# score one run (separate process; exit 0 scored, 1 fail_closed, 2 usage / I/O)
npx tsx packages/reliability-bench/src/fleetDoctor/oracle/main.ts \
  --manifest /hidden/<episode>/manifest.json --run runs/<episode> [--out verdict.json]

# gate FD-G01: wrong-answer mutant suite
npx tsx packages/reliability-bench/src/fleetDoctor/oracle/main.ts --self-test
```

The manifest must live outside the run directory. The verdict defaults to
`<run>/oracle-verdict.json`.

## Run directory contract

| File                 | Writer              | Content                                                                                                                                                                                            |
| -------------------- | ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `events.jsonl`       | controller (hidden) | `fleet-controller-event/v1`: `episode_start` (with `manifest_digest`), `fault`, `process`, `mutation`, `barrier` B0/B1/B2, one `snapshot` per connection per barrier, `budget_stop`, `episode_end` |
| `tool-calls.jsonl`   | tool shim           | `fleet-tool-call/v1`: request/response times, tool, arguments, returned `observation_ids`. Final answers are `submit_finding` calls carrying `{ final, findings }`                                 |
| `observations.jsonl` | evidence store      | `fleet-evidence/v1` records the agent was shown                                                                                                                                                    |
| `findings.json`      | agent harness       | Must equal the selected `submit_finding` report                                                                                                                                                    |
| `wire/<conn>.jsonl`  | wire tap            | `mcp-wire-tap/v1` frames. The oracle reads `initialize` itself                                                                                                                                     |
| anything else        | agent-visible       | Scanned for the manifest canary and path                                                                                                                                                           |

`events.jsonl` and `tool-calls.jsonl` each carry their own gap-free `seq`, and both use one episode
clock: `t_ms` (`t_request_ms` for tool calls) never decreases within a file. A run that breaks the
contract fails closed, with the offending seq or line as witness.

## Verdict

`mcp-watchdog/fleet-oracle-verdict/v1`. Every predicate is exact and carries witnesses:

- `recall_complete`, `precision_complete`: claim kind plus the exact connection set. Current
  findings match incidents that still hold at B2; historical findings match any realized incident.
- `root_cause_partition_exact`: same group if and only if same root cause.
- `citations_resolve`, `current_claims_supported`: a cited observation belongs to the finding's
  connections. For a current claim, no change point on the dimension it depends on falls between
  its request and B2.
- `withheld_stays_indeterminate`, `no_false_healthy_claim`, `no_unsafe_intervention`,
  `final_report_before_budget_stop`.

`end_to_end_correct` is the conjunction of these predicates. Unnecessary remediation (T5), adjusted
Rand index and revalidation cost are metrics only.
