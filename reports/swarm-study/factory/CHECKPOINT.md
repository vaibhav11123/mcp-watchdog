# Swarm Observatory factory checkpoint

goal: Swarm Observatory factory on the Cloud VM
current_M: InvC
status: passed
next_single_action: M014 discovery and confirmation
done: >
  G000 through M016, fixture calibration M011–M013, Investigation A,
  Investigation B, and Investigation C gates exited 0. Investigation C
  injected one controlled fault on Claude, Codex, and Gemini CLI and
  compared each fault run with a matched no-fault control. Independent
  siblings completed after the fault. The shared sibling failed after
  the owner HTTP work server was killed. Blast radius was 0 versus
  control 0 on every qualified runtime. Pre-fault completion lines
  remained on disk after the kill, so lost work was 0. Whole-workflow
  restart repeated 4 completions. Time-to-reclamation was 250 ms across
  a 2000 ms grace period that started at the fault. Retained sibling
  identities were sampled during that grace window and listed
  separately from the reclaim set. Targeted recovery was cheaper than
  restarting the whole workflow on this machine. The Gemini CLI cancel
  probe captured 16 offered tools and none was a cancel tool, so cancel
  is unsupported. Claude cancel is unsupported after a 12-tool list.
  Codex close_agent ran after spawn_agent. Acyclic doctor failed
  platform-certification. Packets record machineId
  cursor-cloud-agent-vm. A fixture is not labelled as a runtime.
  M014 has not started. Issue A board under reports/factory/ was not
  edited.
evidence: >
  reports/swarm-study/factory/gates.json
  reports/swarm-study/factory/gates/InvC.json
  reports/swarm-study/factory/scoreboard.json
  reports/swarm-study/factory/CHECKPOINT.md
  reports/swarm-study/investigation-c-fault.json
  reports/swarm-study/investigation-c-control.json
  reproductions/swarm-study/investigation-c/claude.json
  reproductions/swarm-study/investigation-c/codex.json
  reproductions/swarm-study/investigation-c/gemini-cli.json
  reproductions/swarm-study/investigation-c/acyclic.json
  packages/reliability-bench/src/swarm/investigateC.ts
