# Swarm Observatory factory checkpoint

goal: Swarm Observatory factory on the Cloud VM
current_M: M024
status: passed
next_single_action: Station 3 verify
done: >
  G000 through M016, fixture calibration M011–M013, Investigation A,
  Investigation B, Investigation C, M014, M015, M022, M010, M017, and
  M024 gates exited 0. M024 rechecked catalogs and limits on 2026-12-26
  and recorded every live route. Groq, OpenRouter, and Gemini API were
  no_secret because the named keys were absent. OpenRouter catalog fetch
  pinned z-ai/glm-5.3:free. Ollama stayed not_run because P000 did not
  load a model. Key presence is boolean only. Live results do not replace
  the M017 capture-server packet. Packets record machineId
  cursor-cloud-agent-vm. Station 3 and M023 have not started. Issue A
  board under reports/factory/ was not edited.
evidence: >
  reports/swarm-study/factory/gates.json
  reports/swarm-study/factory/gates/M024.json
  reports/swarm-study/factory/scoreboard.json
  reports/swarm-study/factory/CHECKPOINT.md
  reports/swarm-study/factory/live-routes.json
  packages/reliability-bench/src/swarm/liveRoutesM024.ts
