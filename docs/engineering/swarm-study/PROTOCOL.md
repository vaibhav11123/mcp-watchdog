# Swarm Observatory protocol

Status: frozen at M002. No swarm measurement has been run under this protocol.

MCP Watchdog stays the IDE Doctor and verified-recovery product. Swarm Observatory is one capability inside it. It measures reliability, efficiency, and external-state isolation when agent hosts operate at multi-agent scale.

Hypotheses and contracts are frozen before any result is collected. A workload or contract change gets a new manifest id. A fixture is never labelled as Codex, Claude, Gemini CLI, or Acyclic. A `simulateProtocolTrace` result is a simulation finding, never a runtime finding.

Until a verified packet exists, every surface says awaiting measurement. One run is not a rate. Negative findings stay in the ledger. `"No interference under these pinned conditions"` is a valid finding if the controls worked.

## Three problems

- Reliability: agents execute, fail, and recover without disrupting unrelated work.
- Efficiency: delegation produces useful parallelism rather than redundant infrastructure.
- Isolation: workspace or agent isolation also isolates external tool state, unless the configuration explicitly requested sharing. External-state isolation is this third problem.

## Three flagship investigations

### Investigation A — The cost of delegation

Measure what happens underneath the model when work gets delegated.

- MCP initialization overhead.
- Duplicated server processes.
- Memory and CPU amplification.
- Waiting and orchestration time.
- Correct completed work per second.
- The concurrency level at which delegation becomes counterproductive, if it does.

Ladder: 1, 2, 4, 8, and 16 only if 8 stays clean. Record the machine that ran it. Packets from different machines stay in separate series.

### Investigation B — Forking does not necessarily fork external state

Research hypothesis: workspace isolation and tool-state isolation are different properties.

Investigate whether real runtimes preserve their intended isolation boundaries when agents interact with:

- Browser sessions.
- Persistent memory.
- Filesystem MCP servers.
- Shared application state.
- Stateful tool connections.

Private-state and explicitly shared configurations are both required. Documented sharing is recorded as sharing. The interesting result is a violated intended contract, or a newly characterized trade-off. `healthy-echo` is the read-only control.

### Investigation C — The economics of failure and recovery

Do not merely report that a worker failed. Measure:

- How many otherwise independent workers were affected.
- How much completed work was lost.
- How much work was repeated.
- Whether cancellation reclaimed resources, and time-to-reclamation across a declared grace period.
- How long correct recovery took.
- Whether targeted recovery was cheaper than restarting the whole workflow.

Inject one controlled fault, cancel, or retry. Compare with a matched no-fault control.

## Six contracts

Each contract has a documented baseline and a defect condition. The oracle records which one applied.

- Worker isolation. Private worker operations do not modify another worker's private state. Shared state that the configuration explicitly requested is recorded as shared. This covers browser sessions, persistent memory, filesystem servers, shared application state, and stateful tool connections.
- Lifecycle ownership. A terminated worker does not leave unintended owned processes running. Attribution uses PID plus process start identity. Reparented descendants stay in the owned tree until exit or declared retention.
- Failure containment. An injected failure in one worker or its owned server does not unnecessarily disrupt independent siblings. Blast radius is compared with a matched no-fault control. A sibling that shares the failed resource by configuration is reported separately.
- Recovery. After restart or retry, the recovered worker can complete its intended task correctly. Targeted recovery is compared with restarting the whole workflow.
- Catalog consistency. Recovery does not silently expose a tool the current `tools/list` does not return, or hide a tool it does return.
- Operation integrity. A retry does not violate the workload's declared idempotency. Intentional repeated reads are not counted as accidental duplicate work.

## Revised metric formulas

Every metric records formula, observation boundary, and missing-data rule. Report per-workload distributions, median, spread, and uncertainty. Randomize configuration order with a recorded seed. Label cold and warm startup separately. One run is not a rate. Negative findings stay in the ledger.

- Successful-startup amplification. Sum of per-worker spawn-to-`tools/list` time for workers that listed tools, divided by the same measurement at one worker. Report this beside startup-failure rate and total wasted startup work. A worker that never lists tools is a startup failure, not a silent exclusion.
- Resource amplification. Peak owned process count, and peak `rss_kib_sum_upper_bound`, each divided by the one-worker baseline. Also record CPU time where readable. RSS sums keep the upper-bound label.
- Failure blast radius. Among sibling workers that did not own the injected fault, the fraction whose task outcome changed or stalled past the sibling deadline, compared with a matched no-fault control. Intentionally shared dependencies are reported separately.
- Recovery latency. Time from the recovery action to the first correct completion of the intended task.
- Recovery economics. Completed work lost, work repeated, targeted-recovery wall time, and whole-workflow restart wall time, on the same machine.
- Resource reclamation. Time-to-reclamation across a declared grace period, with the surviving owned-process count at the end of that period. Documented retained processes are listed separately. A single two-second sample is not the metric.
- Correctness under churn. Correct completions divided by attempted operations during the spawn, cancel, fail, and retry window.
- Useful goodput. Correct completed tasks divided by wall-clock seconds.
- Waiting and orchestration time. Time spent blocked on spawn, wait, lock, or sibling completion, recorded separately from tool execution.
- Redundant work. Accidental duplicate initializes or identical tool calls beyond the workload's declared count. Intentional repeated reads are excluded and labelled.
- Reproduction rate. Successful replays of the same witness divided by replay attempts, including a fresh confirmation seed.
- Witness reduction. One minus minimized schedule length divided by original schedule length.

Process identity is PID plus start identity. A reused PID is a new process. Chrome trace events use `pid`, `tid`, `ts` in microseconds, `ph`, `name`, and `args`.

## Failure witness schema

The technical differentiator is a portable, minimized failure witness. Every field comes from captured evidence.

- Runtime and pinned versions.
- Intended contract.
- Initial configuration.
- Minimum required workers.
- Minimum sequence of operations.
- Observed violation.
- Evidence: MCP transcript and process trace.
- Replay command.
- Reproduction rate, or awaiting measurement.
- Result after a tested intervention, or awaiting experiment.
- Machine identity.

A witness is not a log file. It is an executable reproduction. A witness that no longer reproduces is `drifted`. Discovery campaigns and confirmation runs use separate seeds. A search seed never becomes the confirmation seed.

## Claim ledger

`reports/swarm-study/claims.json` starts unmeasured. Every claim `SWARM-001` through `SWARM-013` has status `unmeasured` at this freeze.

A claim becomes supported only after evidence run ids, a replay or confirmation where the gate requires it, and a generator script that reproduces the number from the packets. A supported claim with a hand-typed number and no generator path fails verify.

## Measurement boundary

This freeze creates no swarm run packet, no summary, and no measured claim. Commands that later produce packets are named in `REPRODUCE.md`. They are not executed in M002.
