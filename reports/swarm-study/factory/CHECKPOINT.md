# Swarm Observatory factory checkpoint

goal: Swarm Observatory factory on the Cloud VM
current_M: Station3
status: passed
next_single_action: M023 adversarial review
done: >
  G000 through M016, fixture calibration M011–M013, Investigation A,
  Investigation B, Investigation C, M014, M015, M022, M010, M017, M024,
  and Station 3 gates exited 0. M024 holds live Groq, OpenRouter, and
  Gemini API tool-call probes; Ollama stayed not_run. Station 3 derived 43
  run packets under reproductions/swarm-study/station3/runs (27 PASS, 6
  FAIL, 10 INCONCLUSIVE), kept every failed and inconclusive run in the
  ledger, and recomputed the 13 frozen claims into claims-recomputed.json
  without changing the M002 claims.json. swarm:verify passed and rejected
  no run. The Gemini CLI filesystem_private_leak was rerun on fresh seed
  30014 on cursor-cloud-agent-vm through the capture server and
  reproduced. No live model request was sent. M023, M018, and M019 have
  not started. Issue A board under reports/factory/ was not edited.
evidence: >
  reports/swarm-study/factory/gates.json
  reports/swarm-study/factory/gates/Station3.json
  reports/swarm-study/factory/scoreboard.json
  reports/swarm-study/factory/CHECKPOINT.md
  reports/swarm-study/station3-verify.json
  reports/swarm-study/claims-recomputed.json
  reports/swarm-study/ledger.json
  reports/swarm-study/curves.json
  reproductions/swarm-study/station3/rerun-gemini-cli.json
  packages/reliability-bench/src/swarm/station3Verify.ts
