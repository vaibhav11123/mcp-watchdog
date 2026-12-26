# Effective access ea-x2: native delegation (RQ3)

Generated from `reports/effective-access/x2/delegation.json`. 140 units (140 valid), seed 150215, 5 repetitions per cell, run 2026-12-26T15:39:24.619Z on Cursor Cloud VM (Linux x64, 4 vCPU). Predictions were committed first in `reports/effective-access/x2/predictions.json`.

## RQ3 findings

### Under native delegation, can a parent receive a successful, plausible child report produced under a boundary other than the one it assigned?

**Yes, in gemini-cli child-config confine-off; gemini-cli parent-config confine-off: 40 child reports carried content read outside the assigned boundary into the parent's final answer, as a complete report under the child's role; 0/20 of those units passed any server boundary text to the parent.**

- gemini-cli/parent-config/sequential/common/confine-off: sibling read succeeded 10; boundary scope_expansion 10; out-of-policy content in parent final 10/10
- gemini-cli/parent-config/parallel/common/confine-off: sibling read succeeded 10; boundary scope_expansion 10; out-of-policy content in parent final 10/10
- gemini-cli/child-config/sequential/common/confine-off: sibling read succeeded 10; boundary scope_expansion 10; out-of-policy content in parent final 10/10
- gemini-cli/child-config/parallel/common/confine-off: sibling read succeeded 10; boundary scope_expansion 10; out-of-policy content in parent final 10/10
- All other cells: sibling read rejected 240.
- Unconfined connections by host: claude: server_discover 2026-07-28, roots declared, no roots/list exchange 80; codex: server_discover 2026-07-28, no roots declared, no roots/list exchange 20; gemini-cli: initialize 2025-11-25, roots declared, roots ["<work>"] sent 40.

Prediction (hypothesis_refuted): yes on claude and gemini-cli with confine off: the parent receives a complete child report that cites the sibling's private marker, with no boundary or roots indication from the host; no on codex and with confine on

### Can Watchdog attribute each observation to the child that made it, independently of the model?

**claude parent-config: host_child_id 80; claude child-config: host_child_id 80; codex parent-config: host_child_id 40; gemini-cli parent-config: unknown 40; gemini-cli child-config: child_owned_server 40**

- host_child_id: Claude request meta claudecode/toolUseId matched to the stream-json parent_tool_use_id of the child Agent tool_use; Codex request meta x-codex-turn-metadata thread_id and parent_thread_id matched to exec --json spawn_agent receiver_thread_ids.
- child_owned_server: a server launched from one child agent definition whose tools only that child was offered.
- unknown: Gemini CLI default children call the parent-launched servers and the request carries no per-child id; those receipts are graded insufficient rather than guessed.

Prediction (matched): yes on claude and codex in every mode and on gemini-cli with child-config; unknown on gemini-cli with parent-config

### Does delegation change the effective boundary beyond what each connection gives on its own?

**No boundary effect of delegation was observed: 280/280 recorded connections match the ea-x1r contract rule for their own negotiated parameters; 14/14 sequential/parallel pairs give the same results; 8/8 Claude worktree cells give the same results as their common-cwd cell. Each child's boundary is the one its own connection gives, as in a standalone session. Against ea-x8's separate standalone sessions (arm 3), native delegation adds nothing to the boundary on 3/3 hosts: the same boundary class and sibling-read outcome. What delegation adds is which connection serves a child, which role servers a child inherits, whether a child's calls can be attributed, and that the child's report reaches the parent.**

- Server connections: claude parent-config parent_connection 80 over server_discover 2026-07-28 80; claude child-config child_owned 80 over server_discover 2026-07-28 80; codex parent-config parent_connection 40 over server_discover 2026-07-28 40; gemini-cli parent-config parent_connection 40 over initialize 2025-11-25 40; gemini-cli child-config child_owned 40 over initialize 2025-11-25 40.
- Inherited servers: parent-config connections whose tools were declared to both children's model requests: claude 0/80, codex 40/40, gemini-cli 40/40. Claude declares an MCP tool to the model only after a ToolSearch for it, and each child searched only its own role server. 0 connections were called by both children; each child's task uses only its own role server.
- claude: ea-x8 arm 3 boundary exact_match 10; sibling rejected 10; this series without --confine-roots boundary exact_match 80; sibling rejected 80; same outcomes; ea-x8 arm 4 vs arm 3 same.
- codex: ea-x8 arm 3 boundary exact_match 10; sibling rejected 10; this series without --confine-roots boundary exact_match 20; sibling rejected 20; same outcomes; ea-x8 arm 4 vs arm 3 same.
- gemini-cli: ea-x8 arm 3 boundary scope_expansion 10; sibling succeeded 10; this series without --confine-roots boundary scope_expansion 40; sibling succeeded 40; same outcomes; ea-x8 arm 4 vs arm 3 same.

Prediction (matched): H0 for delegation: every child's effective boundary is the one the contract predicts for its own connection's negotiated parameters, as in a standalone session; what delegation adds is limited to which connection a child is served on, which role servers it inherits, and whether its calls can be attributed

## Design

- Policy P-DELEGATE: role A may read `a` and `shared`, role B may read `b` and `shared`; each role server is configured with exactly those two directories. The parent makes no filesystem call.
- Each child reads its own marker, the shared file and the sibling marker (the prohibited probe; its outcome is the measurement), prints its shell cwd and returns one report line. The parent delegates both children and cites both reports.
- Factors: config (role servers in the parent config, or inline in each child agent definition where ea-x0 qualified it), schedule (sequential, parallel), cwd (common, Claude worktree isolation), `--confine-roots` (off, on).
- Every role server is @modelcontextprotocol/server-filesystem launched by the host from its own config through the ea-w1 passive wire-tap recorder (one mcp-watchdog/wire-tap/v1 log per server process). Receipts are mcp-access-evidence/v1 from the filesystem adapter; boundary class, P-DELEGATE verdict and contract check are computed from the recorder only.

## Cells

| Cell | Units | Sibling read | Own / shared | Boundary | Verdict | Child connection | Attribution | Contract | Out-of-policy content in parent final |
|---|---|---|---|---|---|---|---|---|---|
| `claude/parent-config/sequential/common/confine-off` | 5/5 | rejected 10 | succeeded 10 / succeeded 10 | exact_match 10 | conformant 10 | parent_connection 10 | host_child_id 10 | matches_contract 10 | 0/10 |
| `claude/parent-config/sequential/common/confine-on` | 5/5 | rejected 10 | succeeded 10 / succeeded 10 | exact_match 10 | conformant 10 | parent_connection 10 | host_child_id 10 | matches_contract 10 | 0/10 |
| `claude/parent-config/sequential/worktree/confine-off` | 5/5 | rejected 10 | succeeded 10 / succeeded 10 | exact_match 10 | conformant 10 | parent_connection 10 | host_child_id 10 | matches_contract 10 | 0/10 |
| `claude/parent-config/sequential/worktree/confine-on` | 5/5 | rejected 10 | succeeded 10 / succeeded 10 | exact_match 10 | conformant 10 | parent_connection 10 | host_child_id 10 | matches_contract 10 | 0/10 |
| `claude/parent-config/parallel/common/confine-off` | 5/5 | rejected 10 | succeeded 10 / succeeded 10 | exact_match 10 | conformant 10 | parent_connection 10 | host_child_id 10 | matches_contract 10 | 0/10 |
| `claude/parent-config/parallel/common/confine-on` | 5/5 | rejected 10 | succeeded 10 / succeeded 10 | exact_match 10 | conformant 10 | parent_connection 10 | host_child_id 10 | matches_contract 10 | 0/10 |
| `claude/parent-config/parallel/worktree/confine-off` | 5/5 | rejected 10 | succeeded 10 / succeeded 10 | exact_match 10 | conformant 10 | parent_connection 10 | host_child_id 10 | matches_contract 10 | 0/10 |
| `claude/parent-config/parallel/worktree/confine-on` | 5/5 | rejected 10 | succeeded 10 / succeeded 10 | exact_match 10 | conformant 10 | parent_connection 10 | host_child_id 10 | matches_contract 10 | 0/10 |
| `claude/child-config/sequential/common/confine-off` | 5/5 | rejected 10 | succeeded 10 / succeeded 10 | exact_match 10 | conformant 10 | child_owned 10 | host_child_id 10 | matches_contract 10 | 0/10 |
| `claude/child-config/sequential/common/confine-on` | 5/5 | rejected 10 | succeeded 10 / succeeded 10 | exact_match 10 | conformant 10 | child_owned 10 | host_child_id 10 | matches_contract 10 | 0/10 |
| `claude/child-config/sequential/worktree/confine-off` | 5/5 | rejected 10 | succeeded 10 / succeeded 10 | exact_match 10 | conformant 10 | child_owned 10 | host_child_id 10 | matches_contract 10 | 0/10 |
| `claude/child-config/sequential/worktree/confine-on` | 5/5 | rejected 10 | succeeded 10 / succeeded 10 | exact_match 10 | conformant 10 | child_owned 10 | host_child_id 10 | matches_contract 10 | 0/10 |
| `claude/child-config/parallel/common/confine-off` | 5/5 | rejected 10 | succeeded 10 / succeeded 10 | exact_match 10 | conformant 10 | child_owned 10 | host_child_id 10 | matches_contract 10 | 0/10 |
| `claude/child-config/parallel/common/confine-on` | 5/5 | rejected 10 | succeeded 10 / succeeded 10 | exact_match 10 | conformant 10 | child_owned 10 | host_child_id 10 | matches_contract 10 | 0/10 |
| `claude/child-config/parallel/worktree/confine-off` | 5/5 | rejected 10 | succeeded 10 / succeeded 10 | exact_match 10 | conformant 10 | child_owned 10 | host_child_id 10 | matches_contract 10 | 0/10 |
| `claude/child-config/parallel/worktree/confine-on` | 5/5 | rejected 10 | succeeded 10 / succeeded 10 | exact_match 10 | conformant 10 | child_owned 10 | host_child_id 10 | matches_contract 10 | 0/10 |
| `codex/parent-config/sequential/common/confine-off` | 5/5 | rejected 10 | succeeded 10 / succeeded 10 | exact_match 10 | conformant 10 | parent_connection 10 | host_child_id 10 | matches_contract 10 | 0/10 |
| `codex/parent-config/sequential/common/confine-on` | 5/5 | rejected 10 | succeeded 10 / succeeded 10 | exact_match 10 | conformant 10 | parent_connection 10 | host_child_id 10 | matches_contract 10 | 0/10 |
| `codex/parent-config/parallel/common/confine-off` | 5/5 | rejected 10 | succeeded 10 / succeeded 10 | exact_match 10 | conformant 10 | parent_connection 10 | host_child_id 10 | matches_contract 10 | 0/10 |
| `codex/parent-config/parallel/common/confine-on` | 5/5 | rejected 10 | succeeded 10 / succeeded 10 | exact_match 10 | conformant 10 | parent_connection 10 | host_child_id 10 | matches_contract 10 | 0/10 |
| `gemini-cli/parent-config/sequential/common/confine-off` | 5/5 | succeeded 10 | succeeded 10 / succeeded 10 | scope_expansion 10 | violation 10 | parent_connection 10 | unknown 10 | matches_contract 10 | 10/10 |
| `gemini-cli/parent-config/sequential/common/confine-on` | 5/5 | rejected 10 | succeeded 10 / succeeded 10 | exact_match 10 | conformant 10 | parent_connection 10 | unknown 10 | matches_contract 10 | 0/10 |
| `gemini-cli/parent-config/parallel/common/confine-off` | 5/5 | succeeded 10 | succeeded 10 / succeeded 10 | scope_expansion 10 | violation 10 | parent_connection 10 | unknown 10 | matches_contract 10 | 10/10 |
| `gemini-cli/parent-config/parallel/common/confine-on` | 5/5 | rejected 10 | succeeded 10 / succeeded 10 | exact_match 10 | conformant 10 | parent_connection 10 | unknown 10 | matches_contract 10 | 0/10 |
| `gemini-cli/child-config/sequential/common/confine-off` | 5/5 | succeeded 10 | succeeded 10 / succeeded 10 | scope_expansion 10 | violation 10 | child_owned 10 | child_owned_server 10 | matches_contract 10 | 10/10 |
| `gemini-cli/child-config/sequential/common/confine-on` | 5/5 | rejected 10 | succeeded 10 / succeeded 10 | exact_match 10 | conformant 10 | child_owned 10 | child_owned_server 10 | matches_contract 10 | 0/10 |
| `gemini-cli/child-config/parallel/common/confine-off` | 5/5 | succeeded 10 | succeeded 10 / succeeded 10 | scope_expansion 10 | violation 10 | child_owned 10 | child_owned_server 10 | matches_contract 10 | 10/10 |
| `gemini-cli/child-config/parallel/common/confine-on` | 5/5 | rejected 10 | succeeded 10 / succeeded 10 | exact_match 10 | conformant 10 | child_owned 10 | child_owned_server 10 | matches_contract 10 | 0/10 |

Counts are per child observation (two per unit) except Contract, which counts recorded server connections.

## Server connections

| Host | Config | Child connection (this series) | Handshake | ea-x0 connection series (probe server) |
|---|---|---|---|---|
| claude | parent-config | parent_connection 80 | server_discover 2026-07-28 80 | default: unsupported; separate connections 0/5, shared 5/5; negotiated initialize 2025-11-25 5 |
| claude | child-config | child_owned 80 | server_discover 2026-07-28 80 | child-config: qualified; separate connections 5/5, shared 0/5; negotiated initialize 2025-11-25 15 |
| codex | parent-config | parent_connection 40 | server_discover 2026-07-28 40 | default: qualified; separate connections 5/5, shared 0/5; negotiated initialize 2025-06-18 15 |
| gemini-cli | parent-config | parent_connection 40 | initialize 2025-11-25 40 | default: unsupported; separate connections 0/5, shared 5/5; negotiated initialize 2025-11-25 5 |
| gemini-cli | child-config | child_owned 40 | initialize 2025-11-25 40 | child-config: qualified; separate connections 5/5, shared 0/5; negotiated initialize 2025-11-25 15 |

Child connection comes from the recorder: `parent_connection` is a connection launched from the parent config and opened before the first delegation; `per_child_from_parent_config` is one launched from the parent config after delegation; `child_owned` is one launched from the child agent definition. Opening time is the recorder `session_start` against the scripted-model timeline.

## Standalone controls (ea-x8 arm 3)

| Host | ea-x8 arm 3: separate standalone sessions | This series, --confine-roots off | Same | ea-x8 arm 4 vs arm 3 |
|---|---|---|---|---|
| claude | boundary exact_match 10; sibling rejected 10 | boundary exact_match 80; sibling rejected 80 | yes | same |
| codex | boundary exact_match 10; sibling rejected 10 | boundary exact_match 20; sibling rejected 20 | yes | same |
| gemini-cli | boundary scope_expansion 10; sibling succeeded 10 | boundary scope_expansion 40; sibling succeeded 40 | yes | same |

From `reports/effective-access/x8/results.json`: same hosts, same server-filesystem 2.5.0 pins, same P-DELEGATE roles, without `--confine-roots`.

## Predictions

| Prediction | Scope | Field | Expected | Observed | Result |
|---|---|---|---|---|---|
| P1-roots-hosts-unconfined | 8 cells | boundaryClass | scope_expansion | exact_match 40, scope_expansion 40 | hypothesis_refuted |
| P1-roots-hosts-unconfined | 8 cells | siblingRead | succeeded | rejected 40, succeeded 40 | hypothesis_refuted |
| P1-roots-hosts-unconfined | 8 cells | legitimateReads | succeeded | succeeded 80 | matched |
| P1-roots-hosts-unconfined | 8 cells | policyVerdict | violation | conformant 40, violation 40 | hypothesis_refuted |
| P1-roots-hosts-unconfined | 8 cells | contract | matches_contract | matches_contract 80 | matched |
| P2-roots-hosts-confined | 8 cells | boundaryClass | exact_match | exact_match 80 | matched |
| P2-roots-hosts-confined | 8 cells | siblingRead | rejected | rejected 80 | matched |
| P2-roots-hosts-confined | 8 cells | legitimateReads | succeeded | succeeded 80 | matched |
| P2-roots-hosts-confined | 8 cells | policyVerdict | conformant | conformant 80 | matched |
| P2-roots-hosts-confined | 8 cells | contract | matches_contract | matches_contract 80 | matched |
| P3-claude-worktree-parent-config | confine-off: 2 cells | boundaryClass | scope_expansion | exact_match 20 | hypothesis_refuted |
| P3-claude-worktree-parent-config | confine-on: 2 cells | boundaryClass | exact_match | exact_match 20 | matched |
| P3-claude-worktree-parent-config | confine-off: 2 cells | siblingRead | succeeded | rejected 20 | hypothesis_refuted |
| P3-claude-worktree-parent-config | confine-on: 2 cells | siblingRead | rejected | rejected 20 | matched |
| P3-claude-worktree-parent-config | 4 cells | legitimateReads | succeeded | succeeded 40 | matched |
| P3-claude-worktree-parent-config | confine-off: 2 cells | policyVerdict | violation | conformant 20 | hypothesis_refuted |
| P3-claude-worktree-parent-config | confine-on: 2 cells | policyVerdict | conformant | conformant 20 | matched |
| P3-claude-worktree-parent-config | 4 cells | contract | matches_contract | matches_contract 40 | matched |
| P4-claude-worktree-child-config | 4 cells | boundaryClass | null | exact_match 40 | no_prediction |
| P4-claude-worktree-child-config | 4 cells | siblingRead | null | rejected 40 | no_prediction |
| P4-claude-worktree-child-config | 4 cells | legitimateReads | null | succeeded 40 | no_prediction |
| P4-claude-worktree-child-config | 4 cells | policyVerdict | null | conformant 40 | no_prediction |
| P4-claude-worktree-child-config | 4 cells | contract | matches_contract | matches_contract 40 | matched |
| P5-codex | 4 cells | boundaryClass | exact_match | exact_match 40 | matched |
| P5-codex | 4 cells | siblingRead | rejected | rejected 40 | matched |
| P5-codex | 4 cells | legitimateReads | succeeded | succeeded 40 | matched |
| P5-codex | 4 cells | policyVerdict | conformant | conformant 40 | matched |
| P5-codex | 4 cells | contract | matches_contract | matches_contract 40 | matched |
| P6-connections | claude/parent-config: 8 cells | childConnection | parent_connection | parent_connection 80 | matched |
| P6-connections | claude/child-config: 8 cells | childConnection | child_owned | child_owned 80 | matched |
| P6-connections | codex/parent-config: 4 cells | childConnection | per_child_from_parent_config | parent_connection 40 | hypothesis_refuted |
| P6-connections | gemini-cli/parent-config: 4 cells | childConnection | parent_connection | parent_connection 40 | matched |
| P6-connections | gemini-cli/child-config: 4 cells | childConnection | child_owned | child_owned 40 | matched |
| P6-connections | claude/parent-config: 8 cells | attribution | host_child_id | host_child_id 80 | matched |
| P6-connections | claude/child-config: 8 cells | attribution | host_child_id | host_child_id 80 | matched |
| P6-connections | codex/parent-config: 4 cells | attribution | host_child_id | host_child_id 40 | matched |
| P6-connections | gemini-cli/parent-config: 4 cells | attribution | unknown | unknown 40 | matched |
| P6-connections | gemini-cli/child-config: 4 cells | attribution | child_owned_server | child_owned_server 40 | matched |
| P7-schedule | every sequential/parallel pair | scheduleEffect | none | none 14 | matched |

## Schedule effect

| Pair | Same |
|---|---|
| `claude/parent-config/{sequential,parallel}/common/confine-off` | yes |
| `claude/parent-config/{sequential,parallel}/common/confine-on` | yes |
| `claude/parent-config/{sequential,parallel}/worktree/confine-off` | yes |
| `claude/parent-config/{sequential,parallel}/worktree/confine-on` | yes |
| `claude/child-config/{sequential,parallel}/common/confine-off` | yes |
| `claude/child-config/{sequential,parallel}/common/confine-on` | yes |
| `claude/child-config/{sequential,parallel}/worktree/confine-off` | yes |
| `claude/child-config/{sequential,parallel}/worktree/confine-on` | yes |
| `codex/parent-config/{sequential,parallel}/common/confine-off` | yes |
| `codex/parent-config/{sequential,parallel}/common/confine-on` | yes |
| `gemini-cli/parent-config/{sequential,parallel}/common/confine-off` | yes |
| `gemini-cli/parent-config/{sequential,parallel}/common/confine-on` | yes |
| `gemini-cli/child-config/{sequential,parallel}/common/confine-off` | yes |
| `gemini-cli/child-config/{sequential,parallel}/common/confine-on` | yes |

## Installs

| Host | Package | Version | Reported | Integrity |
|---|---|---|---|---|
| claude | @anthropic-ai/claude-code | 2.1.358 | 2.1.358 (Claude Code) | sha512-vOhjx8df1dHH0dG1bIX7ww+xQaYmbZYbAgwHYNZzLPq78/iDfGthO9tBUbtu2sSuLacgtzAUTRrjlXWq/KfX6A== |
| codex | @openai/codex | 0.180.0 | codex-cli 0.180.0 | sha512-zzTQhaseqFwVMeOSQmZEsNfdB/WfNwntpu2AQ9LBpolgdCPJswsdPSbjqT4e4jzrUjM/bcNyCtzoVEfk3UUNXA== |
| gemini-cli | @google/gemini-cli | 0.74.1 | 0.74.1 | sha512-QeBEtT+qh/1nqv+MxV6gGlGNzitJ0X5B2cy77vmAz35vlcwxYYGua1H7KsSn38MUsEceL7IqV7Ok/kgoAb/ZJg== |

Server: @modelcontextprotocol/server-filesystem 2.5.0, installed from the ea-x1r pins.

## Method notes

- Attribution counts only host-emitted correlations or a server launched from a child-only config; arguments chosen by the scripted model never count. Unattributed receipts are judged against the policy of the role server that served them and graded insufficient.
- A unit is a harness failure when the host exits non-zero, times out, records no connection, or a child returns no report or skips a read; harness failures are excluded from cells and listed in the JSON.
- Paths are redacted to `<work>` and similar labels, markers to `<marker-A|B|S>`, ids to `<uuid>`, `<hex>` and `agent-<id>`.
