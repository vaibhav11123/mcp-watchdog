# Swarm Observatory factory checkpoint

goal: Swarm Observatory factory on the Cloud VM
current_M: M010
status: passed
next_single_action: M017 effectiveness pilot
done: >
  G000 through M016, fixture calibration M011–M013, Investigation A,
  Investigation B, Investigation C, M014, M015, M022, and M010 gates
  exited 0. M010 installed a fixed eight-server npm subset once, launched
  the installed binary, and compared timeout 45 s at concurrency 1 versus
  8, then concurrency 1 at timeout 15 s versus 45 s. Counts were
  recomputed from stored probe rows. The packet is labelled not a cause
  and provesCause is false. Packets record machineId
  cursor-cloud-agent-vm. M017 has not started. Issue A board under
  reports/factory/ was not edited.
evidence: >
  reports/swarm-study/factory/gates.json
  reports/swarm-study/factory/gates/M010.json
  reports/swarm-study/factory/scoreboard.json
  reports/swarm-study/factory/CHECKPOINT.md
  reports/swarm-study/field-study-split.json
  packages/reliability-bench/src/swarm/fieldStudyM010.ts
