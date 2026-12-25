# Swarm Observatory factory checkpoint

goal: Swarm Observatory factory on the Cloud VM
current_M: M004
status: passed
next_single_action: M005 resolve host tools Agent, spawn_agent, and Acyclic spawn
done: >
  G000, P000, M000, M021, M001, M002, T000, M003, and M004 gates exited 0.
  Process identity is PID plus start identity. A reused PID after exit is not
  attributed to the original worker. Reparented descendants stay in the owned
  tree. Linux sampler is the default path. MCP transcripts, worker identity,
  and lifecycle events are recorded. lint, format:check, compile, and test:unit
  exited 0. Issue A board under reports/factory/ was not edited.
evidence: >
  reports/swarm-study/factory/gates.json
  reports/swarm-study/factory/gates/M004.json
  reports/swarm-study/factory/scoreboard.json
  reports/swarm-study/factory/CHECKPOINT.md
  packages/reliability-bench/src/swarm/processIdentity.ts
  test/unit/swarm/process.identity.test.ts
