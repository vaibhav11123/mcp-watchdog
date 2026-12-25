# Swarm Observatory factory checkpoint

goal: Swarm Observatory factory on the Cloud VM
current_M: M007
status: passed
next_single_action: M008 add remaining swarm CLI commands
done: >
  G000 through M007 gates exited 0. swarm:verify fails closed on an unsupported
  claim, a reused confirmation seed, a mixed-machine curve, a pilot labelled as
  a general effectiveness result, a claim that testing proved a third-party
  runtime cannot fail, and a simulateProtocolTrace result labelled as a runtime
  finding. Authentic failed runs stay visible. M008 has not started. Issue A
  board under reports/factory/ was not edited.
evidence: >
  reports/swarm-study/factory/gates.json
  reports/swarm-study/factory/gates/M007.json
  reports/swarm-study/factory/scoreboard.json
  reports/swarm-study/factory/CHECKPOINT.md
  packages/reliability-bench/src/swarm/verify.ts
  scripts/swarm-verify.ts
  test/unit/swarm/verify.test.ts
