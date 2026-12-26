# Swarm Observatory factory checkpoint

goal: Swarm Observatory factory on the Cloud VM
current_M: M018
status: passed
next_single_action: Coordinator acceptance of M018; M019 not started
done: >
  G000 through M016, fixture calibration M011–M013, Investigation A,
  Investigation B, Investigation C, M014, M015, M022, M010, M017, M024,
  Station 3, M023, and M018 gates exited 0. M018 generates
  docs/engineering/swarm-study/RESULTS.md, reports/swarm-study/summary.json,
  four figures with their CSVs, six views, and the Gemini CLI private
  filesystem leak witness from files that pass swarm:verify and the
  Station 3 recompute. Every cited run id is in the verified ledger (44
  runs: 27 PASS, 7 FAIL, 10 INCONCLUSIVE). Claim statuses are the
  recomputed ledger: SWARM-001, 003, 009, 011 supported; SWARM-002, 005,
  006, 007, 010, 012, 013 inconclusive; SWARM-004 and 008 unmeasured. The
  report carries the M023 rejections and weakenings and marks machine
  identity proven only for station3-rerun-gemini-cli-30015. swarm:report
  regenerates every output in memory and fails on any byte difference,
  stray file, or unverified run id. Ledger reasons, hosts, labels, and
  RESULTS.md carry no undefined or null placeholder text; a run without a
  schedule id is named by its seed. Nothing was promoted. No live model
  request was sent. Interpretation and publication wait for Vaibhav. M019
  has not started. Issue A board under reports/factory/ was not edited.
evidence: >
  reports/swarm-study/factory/gates.json
  reports/swarm-study/factory/gates/M018.json
  docs/engineering/swarm-study/RESULTS.md
  reports/swarm-study/summary.json
  reports/swarm-study/figures/
  reports/swarm-study/views/
  reports/swarm-study/witnesses/gemini-cli-filesystem-private-leak.json
  packages/reliability-bench/src/swarm/reportM018.ts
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
