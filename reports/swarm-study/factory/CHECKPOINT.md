# Swarm Observatory factory checkpoint

goal: Swarm Observatory factory on the Cloud VM
current_M: InvB
status: passed
next_single_action: Investigation C failure containment and recovery
done: >
  G000 through M016, fixture calibration M011–M013, Investigation A,
  and Investigation B gates exited 0. Investigation B scored browser
  sessions, persistent memory, filesystem servers, shared application
  state, and stateful tool connections on Claude, Codex, and Gemini CLI,
  with healthy-echo as the read-only control. Private and explicitly
  shared configurations were both run. Documented sharing was recorded
  as sharing. Playwright counts 1, 2, and 4 ran on this machine.
  Gemini CLI private filesystem isolation failed: the sibling read the
  writer marker. Claude and Codex private filesystem readers were denied.
  Acyclic doctor failed platform-certification. Packets record machineId
  cursor-cloud-agent-vm. A fixture is not labelled as a runtime.
  Investigation C has not started. Issue A board under reports/factory/
  was not edited.
evidence: >
  reports/swarm-study/factory/gates.json
  reports/swarm-study/factory/gates/InvB.json
  reports/swarm-study/factory/scoreboard.json
  reports/swarm-study/factory/CHECKPOINT.md
  reports/swarm-study/investigation-b.json
  reproductions/swarm-study/investigation-b/claude.json
  reproductions/swarm-study/investigation-b/codex.json
  reproductions/swarm-study/investigation-b/gemini-cli.json
  reproductions/swarm-study/investigation-b/acyclic.json
  packages/reliability-bench/src/swarm/investigateB.ts
