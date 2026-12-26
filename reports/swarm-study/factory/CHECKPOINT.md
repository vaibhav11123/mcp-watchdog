# Swarm Observatory factory checkpoint

goal: Swarm Observatory factory on the Cloud VM
current_M: M014
status: passed
next_single_action: M015 intervention
done: >
  G000 through M016, fixture calibration M011–M013, Investigation A,
  Investigation B, Investigation C, and M014 gates exited 0. M014
  searched scripted fixtures first, then Claude, Codex, and Gemini CLI,
  on discovery seed 14014. Calibration found no private leak. Claude
  and Codex private filesystem sibling reads stayed denied, and shared
  reads saw the writer marker. Gemini CLI private sibling reads saw the
  writer marker. Discovery, confirmation, and replay packets store the
  capture turns that show those reads. The failure fingerprint
  filesystem_private_leak was minimized with ddmin from 4 steps to write
  plus sibling read, confirmed on seed 14015, and replayed on seed 14016.
  Acyclic cannot run, and the packet stores this run's doctor JSON.
  Packets record machineId cursor-cloud-agent-vm. A fixture is not
  labelled as a runtime. A simulation is not labelled as a runtime.
  M015 has not started. Issue A board under reports/factory/ was not
  edited.
evidence: >
  reports/swarm-study/factory/gates.json
  reports/swarm-study/factory/gates/M014.json
  reports/swarm-study/factory/scoreboard.json
  reports/swarm-study/factory/CHECKPOINT.md
  reports/swarm-study/discovery.json
  reports/swarm-study/replay.json
  reproductions/swarm-study/witnesses/minimized-schedule.json
  reproductions/swarm-study/discovery/calibration.json
  reproductions/swarm-study/discovery/claude.json
  reproductions/swarm-study/discovery/codex.json
  reproductions/swarm-study/discovery/gemini-cli.json
  reproductions/swarm-study/discovery/acyclic.json
  packages/reliability-bench/src/swarm/discoverM014.ts
