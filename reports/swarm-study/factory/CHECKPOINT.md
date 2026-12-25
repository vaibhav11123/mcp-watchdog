# Swarm Observatory factory checkpoint

goal: Swarm Observatory factory on the Cloud VM
current_M: InvA
status: passed
next_single_action: Investigation B isolation versus tool state
done: >
  G000 through M016, fixture calibration M011–M013, and Investigation A
  gates exited 0. Investigation A measured the cost of delegation on
  calibrated fixtures, Claude native, Codex native, and Gemini CLI.
  Runnable packets record per-rung process identities, process trees,
  and capture turns or fixture transcripts. Acyclic doctor --json was
  rerun on this machine: ok false, failing check platform-certification.
  Spawn was probed through acyclic mcp tools/list and returned no tools.
  Packets record machineId cursor-cloud-agent-vm and generated
  measurements from those runs. A fixture is not labelled as a runtime.
  Investigation B has not started. Issue A board under reports/factory/
  was not edited.
evidence: >
  reports/swarm-study/factory/gates.json
  reports/swarm-study/factory/gates/InvA.json
  reports/swarm-study/factory/scoreboard.json
  reports/swarm-study/factory/CHECKPOINT.md
  reports/swarm-study/investigation-a.json
  reproductions/swarm-study/investigation-a/fixture.json
  reproductions/swarm-study/investigation-a/claude.json
  reproductions/swarm-study/investigation-a/codex.json
  reproductions/swarm-study/investigation-a/gemini-cli.json
  reproductions/swarm-study/investigation-a/acyclic.json
  packages/reliability-bench/src/swarm/investigateA.ts
