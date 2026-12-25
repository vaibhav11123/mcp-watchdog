# Swarm Observatory factory checkpoint

goal: Swarm Observatory factory on the Cloud VM
current_M: M009
status: passed
next_single_action: M016 native-runtime qualification
done: >
  G000 through M009 gates exited 0. Cloud VM lint, format:check, compile,
  test:unit, build, xvfb-run test:host, reliability-bench --host all, and the
  secret scan exited 0. Smoke was skipped because the connect path was not
  touched. Induction tests cover INV-S1 through INV-S16 at Init and after every
  legal Next step. Seeded packet properties keep schema closure, refuse
  mixed-machine series, keep confirmation seeds distinct, and keep secret
  values out of serialized packets. Named non-equivalent oracle mutants stay
  killed. History checks detect injected faults only after reach and trigger.
  Bounded exhaustive enumeration of workers 1..3, schedules of length <= 6, two
  processes, PID reuse, and one injected fault wrote
  reports/swarm-study/factory/bounded-exhaustive.json with violations: 0.
  M016 has not started. Issue A board under reports/factory/ was not edited.
evidence: >
  reports/swarm-study/factory/gates.json
  reports/swarm-study/factory/gates/M009.json
  reports/swarm-study/factory/scoreboard.json
  reports/swarm-study/factory/CHECKPOINT.md
  reports/swarm-study/factory/bounded-exhaustive.json
  test/unit/swarm/invariants.induction.test.ts
  test/unit/swarm/packet.properties.test.ts
  test/unit/swarm/boundedExhaustive.test.ts
  test/unit/swarm/oracleMutations.test.ts
  test/unit/swarm/history.checker.test.ts
