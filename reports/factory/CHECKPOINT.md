# Factory checkpoint

goal: EXP-CAT-02 stale-overwrite → pack + adoption (or bounded negative + next race)
current_M: M021
status: partial
done: >
  M001–M020 complete on fixtures: card, pins, gold, hostFacing capability + INCONCLUSIVE,
  gate types/emit, --card CLI, pilot rates, diagnostic note, publication-guard ablation (keep),
  minimize skip documented, MCP-002 pack + bounded-negative-live-codex, MCP-003 next card queued.
evidence: >
  reports/factory/scoreboard.json; reports/pilot/EXP-CAT-02-diagnostic.json;
  reports/raw/gold-*.json; reports/raw/EXP-CAT-02-diagnostic.md;
  reproductions/MCP-002/; test/unit/reliability-bench/gates.test.ts
not_proven: live Codex Trigger/Detect; maintainer adoption A/B/C; schedule minimizer
blocker_class: unsupported_host_signal (live); need_human (adoption)
next_single_action: >
  Maintainer adoption attempt with reproductions/MCP-002/reproduce.sh OR
  resolve CODEX_BIN and implement host-facing observe; meanwhile MCP-003 card frozen at M001-ready.
branch: factory/M001-S0-card
ci: pending
