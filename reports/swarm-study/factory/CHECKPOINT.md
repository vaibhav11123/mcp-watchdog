# Swarm Observatory factory checkpoint

goal: Swarm Observatory factory on the Cloud VM
current_M: M008
status: passed
next_single_action: M009 Cloud VM build checkpoint
done: >
  G000 through M008 gates exited 0. swarm:preflight, bench, discover, replay,
  verify, compare, report, investigate, and gate are TypeScript entry points
  that fail closed when required inputs are missing. A Node 22 launch of a
  Node 24 reference server is unsupported. swarm:compare reports contract
  changes, new failures, resource change, throughput change, and whether a
  previous failure still reproduces. swarm:replay executes a saved schedule and
  sets replayed only when the fingerprint matches. swarm:bench fails closed
  with not_run until a run packet exists and assertRunPacket accepts its
  transcript, machine id, and generated metrics. Empty packet files cannot
  exit 0. Swarm package scripts use no bash globs. M009 has not started.
  Issue A board under reports/factory/ was not edited.
evidence: >
  reports/swarm-study/factory/gates.json
  reports/swarm-study/factory/gates/M008.json
  reports/swarm-study/factory/scoreboard.json
  reports/swarm-study/factory/CHECKPOINT.md
  packages/reliability-bench/src/swarm/commands.ts
  test/unit/swarm/commands.test.ts
  scripts/swarm-preflight.ts
  scripts/swarm-bench.ts
  scripts/swarm-discover.ts
  scripts/swarm-replay.ts
  scripts/swarm-compare.ts
  scripts/swarm-report.ts
  scripts/swarm-investigate.ts
