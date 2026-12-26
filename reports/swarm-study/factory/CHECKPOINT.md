# Swarm Observatory factory checkpoint

goal: Swarm Observatory factory on the Cloud VM
current_M: M019
status: passed
next_single_action: Vaibhav decides on M020 publication; M020 stays excluded from --all until then
done: >
  G000 through M016, fixture calibration M011–M013, Investigation A,
  Investigation B, Investigation C, M014, M015, M022, M010, M017, M024,
  Station 3, M023, M018, and M019 gates exited 0, and swarm:gate --all
  exited 0 on the measurement VM for every required work order except
  M020, the publish gate, which stays excluded until Vaibhav decides.
  M018 generates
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
  request was sent. Interpretation and publication wait for Vaibhav. Issue A
  board under reports/factory/ was not edited.
  M019 generates reports/swarm-study/investigation.html, one standalone
  offline page, from the packets M018 verified: an execution replay of
  station3-rerun-gemini-cli-30015, the InvB three-host and M015 one-flag
  paired comparisons, the four M018 figures, three Perfetto traces, and a
  VP9 reproduction recording rendered from generated SVG frames. The first
  screen leads with the verified finding: Gemini CLI let a sibling worker
  read a private file; Claude and Codex denied it. swarm:investigate
  regenerates every output in memory, re-encodes the recording with the
  pinned toolchain (failing closed without it), and fails on any byte
  difference, stray file, missing
  file, changed input packet, or unverified run id. The lookcheck ran in
  headed Chrome on the VM display at 1440, 768, and 390 wide. The M019
  gate passed on the measurement VM with the recording re-encoded byte for
  byte.
evidence: >
  reports/swarm-study/factory/gates.json
  reports/swarm-study/factory/gates/all.json
  reports/swarm-study/factory/gates/M019.json
  reports/swarm-study/investigation.html
  reports/swarm-study/investigation/manifest.json
  reports/swarm-study/investigation/traces/
  reports/swarm-study/investigation/recording/
  reports/swarm-study/factory/m019-lookcheck/lookcheck.json
  reports/swarm-study/factory/m019-lookcheck/desktop-first-screen.png
  packages/reliability-bench/src/swarm/investigationM019.ts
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
