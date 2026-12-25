# Swarm Observatory factory checkpoint

goal: Swarm Observatory factory on the Cloud VM
current_M: M016
status: passed
next_single_action: M011 fixture calibration for amplification
done: >
  G000 through M016 gates exited 0. Native qualification packets exist for
  Claude 2.1.358, Codex 0.180.0, Gemini CLI 0.74.1, and Acyclic 0.1.5.
  Claude, Codex, and Gemini CLI ran through the capture server with mock
  credentials. Each packet records the binary version, observed tool names,
  used tool names, and whether spawn, MCP children, cancel, and process
  identity were observed or unsupported. Cancel is observed only when a
  cancel operation ran or a cancel tool was offered and used. All four
  packets record cancel as unsupported: none of those runs exercised cancel.
  Codex offered multi_agent_v1::close_agent and did not use it. Acyclic MCP
  tools/list returned no tool names, so spawn and cancel are unsupported on
  that binary. No fixture is labelled as a native runtime. M011 has not
  started. Issue A board under reports/factory/ was not edited.
evidence: >
  reports/swarm-study/factory/gates.json
  reports/swarm-study/factory/gates/M016.json
  reports/swarm-study/factory/scoreboard.json
  reports/swarm-study/factory/CHECKPOINT.md
  reproductions/swarm-study/qualification/claude.json
  reproductions/swarm-study/qualification/codex.json
  reproductions/swarm-study/qualification/gemini-cli.json
  reproductions/swarm-study/qualification/acyclic.json
  packages/reliability-bench/src/swarm/qualify.ts
