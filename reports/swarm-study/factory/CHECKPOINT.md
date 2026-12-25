# Swarm Observatory factory checkpoint

goal: Swarm Observatory factory on the Cloud VM
current_M: M006
status: passed
next_single_action: M007 implement swarm:verify fail-closed checks
done: >
  G000, P000, M000, M021, M001, M002, T000, M003, M004, M005, and M006 gates
  exited 0. Six contract oracles score baseline PASS, seeded defect FAIL, and
  documented sharing as sharing. Revised formulas include successful-startup
  amplification, startup-failure rate, wasted startup work, time-to-reclamation,
  recovery economics, matched no-fault blast radius, and intentional versus
  accidental redundant work. scoreCatalogRaceGates was left unchanged.
  lint, format:check, compile, and test:unit exited 0. Issue A board under
  reports/factory/ was not edited.
evidence: >
  reports/swarm-study/factory/gates.json
  reports/swarm-study/factory/gates/M006.json
  reports/swarm-study/factory/scoreboard.json
  reports/swarm-study/factory/CHECKPOINT.md
  packages/reliability-bench/src/swarm/oracles.ts
  packages/reliability-bench/src/swarm/metrics.ts
  test/unit/swarm/contracts.baseline.test.ts
  test/unit/swarm/contracts.defect.test.ts
  test/unit/swarm/contracts.sharing.test.ts
