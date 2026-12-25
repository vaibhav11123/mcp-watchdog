# Swarm Observatory factory checkpoint

goal: Swarm Observatory factory on the Cloud VM
current_M: M006
status: passed
next_single_action: M007 implement swarm:verify fail-closed checks
done: >
  G000 through M006 gates exited 0. Mutation tests now run changed copies of
  the real oracle checkers. Honest-case assertions fail against each named
  non-equivalent mutant. A surviving non-equivalent mutant fails the suite.
  History tests were not weakened. M007 has not started. Issue A board under
  reports/factory/ was not edited.
evidence: >
  reports/swarm-study/factory/gates.json
  reports/swarm-study/factory/gates/M006.json
  reports/swarm-study/factory/scoreboard.json
  reports/swarm-study/factory/CHECKPOINT.md
  test/unit/swarm/oracleMutations.test.ts
  test/unit/swarm/history.checker.test.ts
  packages/reliability-bench/src/swarm/oracleChecks.ts
