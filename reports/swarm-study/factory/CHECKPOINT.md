# Swarm Observatory factory checkpoint

goal: Swarm Observatory factory on the Cloud VM
current_M: M003
status: passed
next_single_action: M004 instrument process identity with PID plus start identity
done: >
  G000, P000, M000, M021, M001, M002, T000, and M003 gates exited 0.
  assertRunPacket and assertClaimLedger fail closed on a missing transcript,
  a supported claim without run ids, a hand-typed metric, a mixed-machine
  series, and a witness missing a required evidence field. lint, format:check,
  compile, and test:unit exited 0. Issue A board under reports/factory/ was
  not edited.
evidence: >
  reports/swarm-study/factory/gates.json
  reports/swarm-study/factory/gates/M003.json
  reports/swarm-study/factory/scoreboard.json
  reports/swarm-study/factory/CHECKPOINT.md
  packages/reliability-bench/src/swarm/packet.ts
  test/unit/swarm/packet.schema.test.ts
