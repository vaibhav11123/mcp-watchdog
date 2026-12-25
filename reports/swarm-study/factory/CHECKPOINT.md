# Swarm Observatory factory checkpoint

goal: Swarm Observatory factory on the Cloud VM
current_M: M006
status: passed
next_single_action: M007 implement swarm:verify fail-closed checks
done: >
  G000 through M006 gates exited 0. Baseline, defect, sharing, mutation, and
  history tests for the oracles passed. The strengthened M006 gate requires
  oracleMutations.test.ts and history.checker.test.ts. Named non-equivalent
  mutants were killed. History detection requires reach and trigger. M007 has
  not started. Issue A board under reports/factory/ was not edited.
evidence: >
  reports/swarm-study/factory/gates.json
  reports/swarm-study/factory/gates/M006.json
  reports/swarm-study/factory/scoreboard.json
  reports/swarm-study/factory/CHECKPOINT.md
  test/unit/swarm/contracts.baseline.test.ts
  test/unit/swarm/contracts.defect.test.ts
  test/unit/swarm/contracts.sharing.test.ts
  test/unit/swarm/oracleMutations.test.ts
  test/unit/swarm/history.checker.test.ts
