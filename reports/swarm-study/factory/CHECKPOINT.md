# Swarm Observatory factory checkpoint

goal: Swarm Observatory factory on the Cloud VM
current_M: M015
status: passed
next_single_action: M022 compare
done: >
  G000 through M016, fixture calibration M011–M013, Investigation A,
  Investigation B, Investigation C, M014, and M015 gates exited 0. M014
  found a confirmed Gemini CLI private filesystem leak. M015 changed one
  architectural property: the pinned filesystem server now starts with
  --confine-roots so Gemini CLI Roots cannot replace the command-line
  allow-list. The matching control kept the default Roots replacement.
  Both arms stored the filesystem server command and args, including
  whether --confine-roots was present, and kept the reader capture turns.
  The control capture still showed
  the writer marker. The intervention capture showed Access denied and
  did not contain the writer marker. Acyclic comparison did not run:
  doctor failed platform-certification, and the packet stores that doctor
  JSON. Packets record machineId cursor-cloud-agent-vm. A simulation is
  not labelled as a runtime. M022 has not started. Issue A board under
  reports/factory/ was not edited.
evidence: >
  reports/swarm-study/factory/gates.json
  reports/swarm-study/factory/gates/M015.json
  reports/swarm-study/factory/scoreboard.json
  reports/swarm-study/factory/CHECKPOINT.md
  reports/swarm-study/intervention.json
  reproductions/swarm-study/intervention/control.json
  reproductions/swarm-study/intervention/intervention.json
  reproductions/swarm-study/intervention/acyclic.json
  packages/reliability-bench/src/swarm/interveneM015.ts
