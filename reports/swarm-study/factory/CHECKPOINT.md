# Swarm Observatory factory checkpoint

goal: Swarm Observatory factory on the Cloud VM
current_M: M007
status: passed
next_single_action: M008 add remaining swarm CLI commands
done: >
  G000 through M007 gates exited 0. swarm:verify loads claims, packets, the
  ledger, curves, and study texts from disk, and fails closed when those inputs
  are missing. It rejects an unsupported claim, a supported claim with no
  generator path, a reused confirmation seed, a mixed-machine curve, a hidden
  failed run, a pilot labelled as a general effectiveness result, a claim that
  testing proved a third-party runtime cannot fail, and a simulateProtocolTrace
  result labelled as a runtime finding. Authentic failed runs stay visible.
  M008 has not started. Issue A board under reports/factory/ was not edited.
evidence: >
  reports/swarm-study/factory/gates.json
  reports/swarm-study/factory/gates/M007.json
  reports/swarm-study/factory/scoreboard.json
  reports/swarm-study/factory/CHECKPOINT.md
  packages/reliability-bench/src/swarm/verify.ts
  scripts/swarm-verify.ts
  test/unit/swarm/verify.test.ts
  reports/swarm-study/claims.json
  reports/swarm-study/ledger.json
  reports/swarm-study/curves.json
