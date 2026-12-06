# Factory checkpoint

goal: Issue A first vertical slice (#28) — model-facing multi-client reproduction, auto-discovery, 4-way Watchdog Guard, equal-budget bake-off
current_M: MCP-004-prewarm-abort-status-catalog
status: first_milestone_8of9_historical_repro_not_reproduced
done: >
Completed 8/9 first-milestone criteria for Issue #28 vertical slice. Not met: historical
Codex 0.153.4 reproduction (status catalog converges 3/3 under the shared-truth fixture; MCP-002).
Completed:
(1) Direct model-facing wire capture (ModelCaptureServer: OpenAI /v1/responses,
Anthropic /v1/messages, Gemini streamGenerateContent) at zero API spend;
(2) Current Codex 0.174.0 DEFAULT FAIL vs
--enable mcp_tool_list_changed PASS across B, C, and D (plus Guard ON B/D PASS);
(3) Cross-client differential matrix + live tools/call gamma end-to-end round-trips:
Claude Code 2.1.139 (FAIL B/C/mid_tool_use; Guard ON Scenario B + live gamma call PASS),
Gemini CLI 0.72.0 (PASS B/C/D; Guard ON B/C/D + live gamma call PASS),
TS SDK 1.32.2 (naive FAIL -> Guard PASS), MCP Conformance 0.1.16 (3/3 server checks PASS, 0/26 race scenarios);
(4) 4-way CatalogGuardProxy mitigation verified live on Codex 0.174.0 DEFAULT,
Claude Code 2.1.139, and TS SDK 1.32.2 + all 6 failure classes verified live over real spawned child stdio (--all-classes-stdio: 6/6 Guard OFF FAIL -> Guard ON PASS + live callTool) + 0/21 violations on invariant sweep;
(5) Equal-budget bake-off (400 execs/method): coverage_guided + differential
find 6/6 invariant failure classes vs conformance 0/6, handwritten 2/6,
random 3/6, state_machine 4/6, minimized via ddmin;
(6) Standalone MCP-001, MCP-002, and MCP-003 packs verified.
evidence: >
reports/raw/live-differential-model-facing.json
reports/raw/live-all-classes-stdio.json
reports/raw/equal-budget-bakeoff.json
reports/raw/four-way-mitigation.json
reproductions/MCP-002/pin-compare.json
reproductions/MCP-002/README.md
reproductions/MCP-003/README.md
reproductions/MCP-004/README.md
not_proven: post-startup idle Scenario C on passive proxy when downstream client has zero list_changed listener (honest boundary: host_ignores_post_startup_list_changed)
blocker_class: none_for_repo_PR
next_single_action: Merge MCP-004 model-turn PR after green CI -> Vaibhav decides on the openai/codex report (draft in reproductions/MCP-004/UPSTREAM-ISSUE.local.md)
branch: feat/mcp-004-model-facing
ci: local_green_awaiting_PR_CI
