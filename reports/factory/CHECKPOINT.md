# Factory checkpoint

goal: Issue A first vertical slice (#28) + Product Catalog Guard & E2E Validation
current_M: A1-reconciliation-and-release-gate
status: first_milestone_8of9_historical_repro_not_reproduced
done: >
  Completed 8/9 first-milestone criteria for Issue #28 vertical slice plus Workstreams A-D
  and Validation V1-V3/E2E proofs. Open gate (1/9): historical Codex 0.153.4 #43642 failure
  did NOT reproduce once the fixture was fixed to shared catalog truth (thread-scoped status
  converged 3/3 in MCP-002; superseded per-process runs preserved under reports/raw/superseded/).
  Verified work:
  (1) Direct model-facing wire capture (ModelCaptureServer: OpenAI /v1/responses,
  Anthropic /v1/messages, Gemini streamGenerateContent) at zero API spend with RunProvenance
  and protocol-revision tracking (2024-11-05..2025-11-25 + 2026-07-28 subscriptions/listen);
  (2) Current pinned CLI binaries: Codex 0.174.0 DEFAULT Scenario B FAIL vs
  --enable mcp_tool_list_changed PASS across B/C/D/E (plus MCP-004 startup_prewarm abort FAIL 5/5);
  Claude Code 2.1.337 Scenario B FAIL 3/3 & Scenario E (removed_tool_resurrection) FAIL 3/3,
  while idle Scenario C, D, and mid_tool_use PASS cleanly; Gemini CLI 0.72.0 PASS across B/C/D/E;
  (3) Modeled TypeScript SDK 1.32.2 stdio schedules (B-G, 6/6 classes Guard OFF FAIL -> Guard ON PASS
  + live callTool), plus reference state machine, 6 invariants, mutation kills, and independent
  ajv schema witness oracle;
  (4) Harness equal-budget bake-off (30 seeded campaigns x 400 execs/method over frozen known=2
  vs heldOut=4 corpora with 95% CIs and 0% guarded FPs; @modelcontextprotocol/conformance 0.1.16
  reported separately as complementarySpecCheck);
  (5) Production CatalogGuardBridge (packages/probe-core/src/guard/catalogGuard.ts), CLI
  `mcp-watchdog guard`, opt-in reversible VS Code McpServerDefinitionProvider + `.vscode/mcp.json`
  / `.cursor/mcp.json` routing, V1-V3 clean-profile VSIX smoke (VS Code 1.149.0 + Cursor 3.33.23),
  V2 Light/Dark EH UI screenshots, and correlated E2E Monitor + Guard proof packets.
evidence: >
  reports/raw/live-differential-model-facing.json
  reports/raw/live-all-classes-stdio.json
  reports/raw/equal-budget-bakeoff.json
  reports/raw/four-way-mitigation.json
  reports/validation/vsix-clean-profile-smoke.json
  reports/validation/e2e-monitor-journey.json
  reports/validation/e2e-guard-journey.json
  docs/validation/E2E-JOURNEYS.md
  docs/engineering/SUPPORT-MATRIX.md
  reproductions/MCP-002/pin-compare.json
  reproductions/MCP-003/README.md
  reproductions/MCP-004/README.md
not_proven: >
  (a) Historical Codex 0.153.4 model-facing catalog without shared-status re-probe;
  (b) post-startup idle Scenario C/E on hosts that ignore notifications or retain removed tools;
  (c) live interactive Cursor chat GUI turn and moderated C1-C3 human pilot sessions (awaiting_human_sessions).
upstream_issues: >
  anthropics/claude-code#114451 (2.1.337 Scenarios B & E)
  openai/codex#66039 (0.174.0 --enable mcp_tool_list_changed MCP-004 startup_prewarm abort)
release: v0.6.0 published (GitHub Releases, VS Marketplace, Open VSX)
blocker_class: none_for_repo_PR
next_single_action: Run C1-C3 human pilot sessions and manual Cursor GUI check; monitor upstream responses on #114451 and #66039
branch: main
ci: green_main_74b4fba_v0.6.0_released
