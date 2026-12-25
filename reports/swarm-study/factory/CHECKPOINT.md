# Swarm Observatory factory checkpoint

goal: Swarm Observatory factory on the Cloud VM
current_M: M013
status: passed
next_single_action: Investigation A cost of delegation
done: >
  G000 through M016 and fixture calibration M011, M012, and M013 gates
  exited 0. Scripted fixtures ran on this machine for amplification,
  isolation, and fault injection. Each calibration packet records
  machineId cursor-cloud-agent-vm, generated measurements from that run,
  a fixture transcript, and process samples. Packets are labelled
  calibration. M013 reclamation counts only the killed owner. Siblings
  the harness still holds are listed in retained and are excluded from
  the surviving owned-process count. Investigation A has not started.
  Issue A board under reports/factory/ was not edited.
evidence: >
  reports/swarm-study/factory/gates.json
  reports/swarm-study/factory/gates/M011.json
  reports/swarm-study/factory/gates/M012.json
  reports/swarm-study/factory/gates/M013.json
  reports/swarm-study/factory/scoreboard.json
  reports/swarm-study/factory/CHECKPOINT.md
  reproductions/swarm-study/calibration/amplification.json
  reproductions/swarm-study/calibration/isolation.json
  reproductions/swarm-study/calibration/fault-injection.json
  packages/reliability-bench/src/swarm/calibrate.ts
