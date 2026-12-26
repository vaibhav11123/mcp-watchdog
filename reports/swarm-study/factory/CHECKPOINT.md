# Swarm Observatory factory checkpoint

goal: Swarm Observatory factory on the Cloud VM
current_M: M022
status: passed
next_single_action: M010 field-study split
done: >
  G000 through M016, fixture calibration M011–M013, Investigation A,
  Investigation B, Investigation C, M014, M015, and M022 gates exited 0.
  M022 derived a baseline compare packet from the M015 control and a
  candidate compare packet from the confined intervention, then ran
  swarm:compare. Contract changes, new failures, resource change,
  throughput change, and previousFailureReproduced were recomputed from
  those packets. The previous filesystem_private_leak did not reproduce
  on the candidate. Resource RSS was not present on the M015 packets, so
  resource change is recorded as unmeasured. Packets record machineId
  cursor-cloud-agent-vm. M010 has not started. Issue A board under
  reports/factory/ was not edited.
evidence: >
  reports/swarm-study/factory/gates.json
  reports/swarm-study/factory/gates/M022.json
  reports/swarm-study/factory/scoreboard.json
  reports/swarm-study/factory/CHECKPOINT.md
  reports/swarm-study/compare.json
  reproductions/swarm-study/compare/baseline.json
  reproductions/swarm-study/compare/candidate.json
  packages/reliability-bench/src/swarm/compareM022.ts
