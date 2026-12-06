# Factory checkpoint

goal: EXP-CAT-02 stale-overwrite → pack + adoption (or bounded negative + next race)
current_M: M003
status: passed
done: M001 scoreboard; M002 experiment-card.yaml; M003 bootstrap --host all exit 0
evidence: reproductions/MCP-002/experiment-card.yaml; reports/factory/scoreboard.json; reproductions/MCP-001/last-run.json
not_proven: pins locked; gold unit; host-facing; gates; pack; adoption
blocker_class: none
next_single_action: M004 PR merge + CI green; then M005 pins
branch: factory/M001-S0-card
ci: pending
