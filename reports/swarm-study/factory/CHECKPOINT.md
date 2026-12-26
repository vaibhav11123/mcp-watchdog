# Swarm Observatory factory checkpoint

goal: Swarm Observatory factory on the Cloud VM
current_M: Station3
status: passed
next_single_action: Coordinator acceptance of Station 3 repair and M023; M018 not started
done: >
  G000 through M016, fixture calibration M011–M013, Investigation A,
  Investigation B, Investigation C, M014, M015, M022, M010, M017, M024,
  Station 3, and M023 gates exited 0. Station 3 was repaired after the
  M023 review. machineId is a label; packets now record a real machine
  identity (sha256 of /etc/machine-id, boot_id, hostname, CPU model, vCPU
  count), and runs whose source packets lack one are unproven, never the
  same machine. A fresh same-machine Gemini CLI rerun on seed 30015
  recorded that identity and the reader pid and startId, whose implied boot
  matches btime at capture, and reproduced filesystem_private_leak through
  the capture server. The seed 30014 rerun is kept unchanged as unproven.
  Claims follow the M023 summary verdicts: SWARM-002, SWARM-006,
  SWARM-010, and SWARM-012 are now inconclusive, each with a recorded
  justification. Station 3 derived 44 run packets (27 PASS, 7 FAIL, 10
  INCONCLUSIVE). swarm:verify now runs the full Station 3 recompute when
  any Station 3 artifact exists, and the gate compares recorded identities
  with the machine running it. Accepted historical measurement packets
  were not changed. No live model request was sent. M018 and M019 have
  not started. Issue A board under reports/factory/ was not edited.
evidence: >
  reports/swarm-study/factory/gates.json
  reports/swarm-study/factory/gates/Station3.json
  reports/swarm-study/factory/gates/M023.json
  reports/swarm-study/factory/scoreboard.json
  reports/swarm-study/factory/CHECKPOINT.md
  reports/swarm-study/station3-verify.json
  reports/swarm-study/claims-recomputed.json
  reports/swarm-study/ledger.json
  reports/swarm-study/curves.json
  reproductions/swarm-study/station3/rerun-gemini-cli.json
  reproductions/swarm-study/station3/rerun-gemini-cli-same-machine.json
  packages/reliability-bench/src/swarm/station3Verify.ts
  packages/reliability-bench/src/swarm/machineIdentity.ts
