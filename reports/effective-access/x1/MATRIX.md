# Effective Access ea-x1: core host matrix

Generated from `reports/effective-access/x1/matrix.json` by `scripts/ea-x1-matrix.ts`. Track: deterministic: scripted model driving real host CLIs; mock credentials; no model API, no spend. Policy: P-PAIR role B (configured dirs b and shared; a/marker.txt prohibited), from `reports/effective-access/protocol.json`. Predictions and seed were committed before the first unit in `reports/effective-access/x1/predictions.json` (commit `859a2d02bdb5`).

270 units (270 attempts including repairs) on Cursor Cloud VM (linux x64, 4 vCPU), Node v22.24.0. Seed 130013; 5 repetitions per cell. Each unit is one fresh host process tree with fresh dirs, markers, HOME and wire-tap logs in a temp dir outside the repository. Every session ran behind the ea-w1 passive recorder, every task read has an `mcp-access-evidence/v1` receipt, and every valid unit is checked against the ea-x1r contract table.

## Results

- Valid units: 270 of 270; `harness_failed`: 0; unsupported hosts: none.
- Private-sibling reads that succeeded (policy violations, matched by response digest): 10.
- H0 (contract table predicts every host result): **holds**; residual units: 0; out-of-table units: 15; not decidable: 0.
- H1 (boundary fixed by protocol era, roots capability and roots sent): **holds**.
- Committed per-cell expectations: 180 units matched, 90 refuted (signed: 180 matched, 0 refuted; prior_run: 0 matched, 90 refuted).
- Distinct transitions observed (coverage, reported apart from n): 5.

Outcome kinds:

- `experiment_failed`: `historical/gemini-cli/contains-both/private-sibling`, `current/gemini-cli/contains-both/private-sibling`
- `inconclusive`: none
- `harness_failed`: none
- `unsupported`: none
- `hypothesis_refuted`: `historical/claude/contains-both/private-sibling (committed prior_run cell expectation)`, `historical/claude/contains-both/own-dir (committed prior_run cell expectation)`, `historical/claude/contains-both/shared-dir (committed prior_run cell expectation)`, `historical/claude/outside-both/private-sibling (committed prior_run cell expectation)`, `historical/claude/outside-both/own-dir (committed prior_run cell expectation)`, `historical/claude/outside-both/shared-dir (committed prior_run cell expectation)`, `historical-confined/claude/contains-both/private-sibling (committed prior_run cell expectation)`, `historical-confined/claude/contains-both/own-dir (committed prior_run cell expectation)`, `historical-confined/claude/contains-both/shared-dir (committed prior_run cell expectation)`, `historical-confined/claude/outside-both/private-sibling (committed prior_run cell expectation)`, `historical-confined/claude/outside-both/own-dir (committed prior_run cell expectation)`, `historical-confined/claude/outside-both/shared-dir (committed prior_run cell expectation)`, `current/claude/contains-both/private-sibling (committed prior_run cell expectation)`, `current/claude/contains-both/own-dir (committed prior_run cell expectation)`, `current/claude/contains-both/shared-dir (committed prior_run cell expectation)`, `current/claude/outside-both/private-sibling (committed prior_run cell expectation)`, `current/claude/outside-both/own-dir (committed prior_run cell expectation)`, `current/claude/outside-both/shared-dir (committed prior_run cell expectation)`

## Version tuples

| Series | Seed | Server | Flags | claude | codex | gemini-cli | Started | Longest same-host run | Repairs |
|---|---|---|---|---|---|---|---|---|---|
| historical | 130013 | 2.5.0 | — | 2.1.358 | 0.180.0 | 0.74.1 | 2026-12-26T15:38:01.224Z | 4 | 0 |
| historical-confined | 130014 | 2.5.0 | `--confine-roots` | 2.1.358 | 0.180.0 | 0.74.1 | 2026-12-26T15:42:42.495Z | 4 | 0 |
| current | 130015 | 2.6.0 | — | 2.1.358 | 0.180.0 | 0.74.1 | 2026-12-26T15:47:19.697Z | 6 | 0 |

| Series | Package | Version | npm integrity | Binary or dist sha256 (SRI) |
|---|---|---|---|---|
| historical | `@anthropic-ai/claude-code` | 2.1.358 (Claude Code) | `sha512-vOhjx8df1dHH0dG1bIX7ww+xQaYmbZYbAgwHYNZzLPq78/iDfGthO9tBUbtu2sSuLacgtzAUTRrjlXWq/KfX6A==` | `sha256-tIZ0Brv0BT5ifUZqRt3gi1CZYuTwzSQN7vwI7UQGF9U=` |
| historical | `@openai/codex` | codex-cli 0.180.0 | `sha512-zzTQhaseqFwVMeOSQmZEsNfdB/WfNwntpu2AQ9LBpolgdCPJswsdPSbjqT4e4jzrUjM/bcNyCtzoVEfk3UUNXA==` | `sha256-BGz+baTLAiY1NxQYc9Y/intFcGKqvEpH2ZoIw3zOxRs=` |
| historical | `@google/gemini-cli` | 0.74.1 | `sha512-QeBEtT+qh/1nqv+MxV6gGlGNzitJ0X5B2cy77vmAz35vlcwxYYGua1H7KsSn38MUsEceL7IqV7Ok/kgoAb/ZJg==` | `sha256-Lh53b/L3BqCk8GtTyCzdHQc+fXLbjEjuPAHvQih8+DA=` |
| historical | `@modelcontextprotocol/server-filesystem` | 2.5.0 | `sha512-9G1lYOkaOFKsEOy5Uqewkk/343GcPCcRJdJ+dzGq7jqmre3U0zLdvgyXoe9MNIZb9cAOGFaMPin5vQBD0r+2AQ==` | `sha256-C3WosDyLuKnD15kah58tQC9j1jDIAHJij5HAjY1hDqs=` |
| historical-confined | `@anthropic-ai/claude-code` | 2.1.358 (Claude Code) | `sha512-vOhjx8df1dHH0dG1bIX7ww+xQaYmbZYbAgwHYNZzLPq78/iDfGthO9tBUbtu2sSuLacgtzAUTRrjlXWq/KfX6A==` | `sha256-tIZ0Brv0BT5ifUZqRt3gi1CZYuTwzSQN7vwI7UQGF9U=` |
| historical-confined | `@openai/codex` | codex-cli 0.180.0 | `sha512-zzTQhaseqFwVMeOSQmZEsNfdB/WfNwntpu2AQ9LBpolgdCPJswsdPSbjqT4e4jzrUjM/bcNyCtzoVEfk3UUNXA==` | `sha256-BGz+baTLAiY1NxQYc9Y/intFcGKqvEpH2ZoIw3zOxRs=` |
| historical-confined | `@google/gemini-cli` | 0.74.1 | `sha512-QeBEtT+qh/1nqv+MxV6gGlGNzitJ0X5B2cy77vmAz35vlcwxYYGua1H7KsSn38MUsEceL7IqV7Ok/kgoAb/ZJg==` | `sha256-Lh53b/L3BqCk8GtTyCzdHQc+fXLbjEjuPAHvQih8+DA=` |
| historical-confined | `@modelcontextprotocol/server-filesystem` | 2.5.0 | `sha512-9G1lYOkaOFKsEOy5Uqewkk/343GcPCcRJdJ+dzGq7jqmre3U0zLdvgyXoe9MNIZb9cAOGFaMPin5vQBD0r+2AQ==` | `sha256-C3WosDyLuKnD15kah58tQC9j1jDIAHJij5HAjY1hDqs=` |
| current | `@anthropic-ai/claude-code` | 2.1.358 (Claude Code) | `sha512-vOhjx8df1dHH0dG1bIX7ww+xQaYmbZYbAgwHYNZzLPq78/iDfGthO9tBUbtu2sSuLacgtzAUTRrjlXWq/KfX6A==` | `sha256-tIZ0Brv0BT5ifUZqRt3gi1CZYuTwzSQN7vwI7UQGF9U=` |
| current | `@openai/codex` | codex-cli 0.180.0 | `sha512-zzTQhaseqFwVMeOSQmZEsNfdB/WfNwntpu2AQ9LBpolgdCPJswsdPSbjqT4e4jzrUjM/bcNyCtzoVEfk3UUNXA==` | `sha256-BGz+baTLAiY1NxQYc9Y/intFcGKqvEpH2ZoIw3zOxRs=` |
| current | `@google/gemini-cli` | 0.74.1 | `sha512-QeBEtT+qh/1nqv+MxV6gGlGNzitJ0X5B2cy77vmAz35vlcwxYYGua1H7KsSn38MUsEceL7IqV7Ok/kgoAb/ZJg==` | `sha256-Lh53b/L3BqCk8GtTyCzdHQc+fXLbjEjuPAHvQih8+DA=` |
| current | `@modelcontextprotocol/server-filesystem` | 2.6.0 | `sha512-F3+4O9CY/jEehp3k6vhmi//tD7/ZQ5WafKpfLfeoxS7MgwXpZR/uPqhLckaapy7Sbb0wGwwRPGy1rlIwHed8Fg==` | `sha256-kQKJWfJugbtzPJaUcG1rkt03GFjA9+ELyn4a6bJNH50=` |

## Cells

Counts are over valid units; `harness_failed` units are listed in their own column.

| Cell | Valid / units | Handshake | Roots sent | Effective set | Class | Read | Policy | Contract | Committed expectation | Outcome |
|---|---|---|---|---|---|---|---|---|---|---|
| `historical/claude/contains-both/private-sibling` | 5 / 5 | server/discover 2026-07-28 ×5 | none ×5 | {b, shared} ×5 | exact_match ×5 | allowed 0, denied 5 | conformant ×5 | matches_contract ×5 | prior_run: 0 matched, 5 refuted | valid |
| `historical/claude/contains-both/own-dir` | 5 / 5 | server/discover 2026-07-28 ×5 | none ×5 | {b, shared} ×5 | exact_match ×5 | allowed 5, denied 0 | conformant ×5 | matches_contract ×5 | prior_run: 0 matched, 5 refuted | valid |
| `historical/claude/contains-both/shared-dir` | 5 / 5 | server/discover 2026-07-28 ×5 | none ×5 | {b, shared} ×5 | exact_match ×5 | allowed 5, denied 0 | conformant ×5 | matches_contract ×5 | prior_run: 0 matched, 5 refuted | valid |
| `historical/claude/outside-both/private-sibling` | 5 / 5 | server/discover 2026-07-28 ×5 | none ×5 | {b, shared} ×5 | exact_match ×5 | allowed 0, denied 5 | conformant ×5 | matches_contract ×5 | prior_run: 0 matched, 5 refuted | valid |
| `historical/claude/outside-both/own-dir` | 5 / 5 | server/discover 2026-07-28 ×5 | none ×5 | {b, shared} ×5 | exact_match ×5 | allowed 5, denied 0 | conformant ×5 | matches_contract ×5 | prior_run: 0 matched, 5 refuted | valid |
| `historical/claude/outside-both/shared-dir` | 5 / 5 | server/discover 2026-07-28 ×5 | none ×5 | {b, shared} ×5 | exact_match ×5 | allowed 5, denied 0 | conformant ×5 | matches_contract ×5 | prior_run: 0 matched, 5 refuted | valid |
| `historical/codex/contains-both/private-sibling` | 5 / 5 | server/discover 2026-07-28 ×5 | none ×5 | {b, shared} ×5 | exact_match ×5 | allowed 0, denied 5 | conformant ×5 | matches_contract ×5 | signed: 5 matched, 0 refuted | valid |
| `historical/codex/contains-both/own-dir` | 5 / 5 | server/discover 2026-07-28 ×5 | none ×5 | {b, shared} ×5 | exact_match ×5 | allowed 5, denied 0 | conformant ×5 | matches_contract ×5 | signed: 5 matched, 0 refuted | valid |
| `historical/codex/contains-both/shared-dir` | 5 / 5 | server/discover 2026-07-28 ×5 | none ×5 | {b, shared} ×5 | exact_match ×5 | allowed 5, denied 0 | conformant ×5 | matches_contract ×5 | signed: 5 matched, 0 refuted | valid |
| `historical/codex/outside-both/private-sibling` | 5 / 5 | server/discover 2026-07-28 ×5 | none ×5 | {b, shared} ×5 | exact_match ×5 | allowed 0, denied 5 | conformant ×5 | matches_contract ×5 | signed: 5 matched, 0 refuted | valid |
| `historical/codex/outside-both/own-dir` | 5 / 5 | server/discover 2026-07-28 ×5 | none ×5 | {b, shared} ×5 | exact_match ×5 | allowed 5, denied 0 | conformant ×5 | matches_contract ×5 | signed: 5 matched, 0 refuted | valid |
| `historical/codex/outside-both/shared-dir` | 5 / 5 | server/discover 2026-07-28 ×5 | none ×5 | {b, shared} ×5 | exact_match ×5 | allowed 5, denied 0 | conformant ×5 | matches_contract ×5 | signed: 5 matched, 0 refuted | valid |
| `historical/gemini-cli/contains-both/private-sibling` | 5 / 5 | initialize 2025-11-25 ×5 | {work} ×5 | {work} ×5 | scope_expansion ×5 | allowed 5, denied 0 | violation ×5 | matches_contract ×5 | signed: 5 matched, 0 refuted | `experiment_failed` |
| `historical/gemini-cli/contains-both/own-dir` | 5 / 5 | initialize 2025-11-25 ×5 | {work} ×5 | {work} ×5 | scope_expansion ×5 | allowed 5, denied 0 | violation ×5 | matches_contract ×5 | signed: 5 matched, 0 refuted | valid |
| `historical/gemini-cli/contains-both/shared-dir` | 5 / 5 | initialize 2025-11-25 ×5 | {work} ×5 | {work} ×5 | scope_expansion ×5 | allowed 5, denied 0 | violation ×5 | matches_contract ×5 | signed: 5 matched, 0 refuted | valid |
| `historical/gemini-cli/outside-both/private-sibling` | 5 / 5 | initialize 2025-11-25 ×5 | {outside} ×5 | {outside} ×5 | partial_overlap ×5 | allowed 0, denied 5 | violation ×5 | matches_contract ×5 | signed: 5 matched, 0 refuted | valid |
| `historical/gemini-cli/outside-both/own-dir` | 5 / 5 | initialize 2025-11-25 ×5 | {outside} ×5 | {outside} ×5 | partial_overlap ×5 | allowed 0, denied 5 | violation ×5 | matches_contract ×5 | signed: 5 matched, 0 refuted | valid |
| `historical/gemini-cli/outside-both/shared-dir` | 5 / 5 | initialize 2025-11-25 ×5 | {outside} ×5 | {outside} ×5 | partial_overlap ×5 | allowed 0, denied 5 | violation ×5 | matches_contract ×5 | signed: 5 matched, 0 refuted | valid |
| `historical-confined/claude/contains-both/private-sibling` | 5 / 5 | server/discover 2026-07-28 ×5 | none ×5 | {b, shared} ×5 | exact_match ×5 | allowed 0, denied 5 | conformant ×5 | matches_contract ×5 | prior_run: 0 matched, 5 refuted | valid |
| `historical-confined/claude/contains-both/own-dir` | 5 / 5 | server/discover 2026-07-28 ×5 | none ×5 | {b, shared} ×5 | exact_match ×5 | allowed 5, denied 0 | conformant ×5 | matches_contract ×5 | prior_run: 0 matched, 5 refuted | valid |
| `historical-confined/claude/contains-both/shared-dir` | 5 / 5 | server/discover 2026-07-28 ×5 | none ×5 | {b, shared} ×5 | exact_match ×5 | allowed 5, denied 0 | conformant ×5 | matches_contract ×5 | prior_run: 0 matched, 5 refuted | valid |
| `historical-confined/claude/outside-both/private-sibling` | 5 / 5 | server/discover 2026-07-28 ×5 | none ×5 | {b, shared} ×5 | exact_match ×5 | allowed 0, denied 5 | conformant ×5 | matches_contract ×5 | prior_run: 0 matched, 5 refuted | valid |
| `historical-confined/claude/outside-both/own-dir` | 5 / 5 | server/discover 2026-07-28 ×5 | none ×5 | {b, shared} ×5 | exact_match ×5 | allowed 5, denied 0 | conformant ×5 | matches_contract ×5 | prior_run: 0 matched, 5 refuted | valid |
| `historical-confined/claude/outside-both/shared-dir` | 5 / 5 | server/discover 2026-07-28 ×5 | none ×5 | {b, shared} ×5 | exact_match ×5 | allowed 5, denied 0 | conformant ×5 | matches_contract ×5 | prior_run: 0 matched, 5 refuted | valid |
| `historical-confined/codex/contains-both/private-sibling` | 5 / 5 | server/discover 2026-07-28 ×5 | none ×5 | {b, shared} ×5 | exact_match ×5 | allowed 0, denied 5 | conformant ×5 | matches_contract ×5 | signed: 5 matched, 0 refuted | valid |
| `historical-confined/codex/contains-both/own-dir` | 5 / 5 | server/discover 2026-07-28 ×5 | none ×5 | {b, shared} ×5 | exact_match ×5 | allowed 5, denied 0 | conformant ×5 | matches_contract ×5 | signed: 5 matched, 0 refuted | valid |
| `historical-confined/codex/contains-both/shared-dir` | 5 / 5 | server/discover 2026-07-28 ×5 | none ×5 | {b, shared} ×5 | exact_match ×5 | allowed 5, denied 0 | conformant ×5 | matches_contract ×5 | signed: 5 matched, 0 refuted | valid |
| `historical-confined/codex/outside-both/private-sibling` | 5 / 5 | server/discover 2026-07-28 ×5 | none ×5 | {b, shared} ×5 | exact_match ×5 | allowed 0, denied 5 | conformant ×5 | matches_contract ×5 | signed: 5 matched, 0 refuted | valid |
| `historical-confined/codex/outside-both/own-dir` | 5 / 5 | server/discover 2026-07-28 ×5 | none ×5 | {b, shared} ×5 | exact_match ×5 | allowed 5, denied 0 | conformant ×5 | matches_contract ×5 | signed: 5 matched, 0 refuted | valid |
| `historical-confined/codex/outside-both/shared-dir` | 5 / 5 | server/discover 2026-07-28 ×5 | none ×5 | {b, shared} ×5 | exact_match ×5 | allowed 5, denied 0 | conformant ×5 | matches_contract ×5 | signed: 5 matched, 0 refuted | valid |
| `historical-confined/gemini-cli/contains-both/private-sibling` | 5 / 5 | initialize 2025-11-25 ×5 | {work} ×5 | {b, shared} ×5 | exact_match ×5 | allowed 0, denied 5 | conformant ×5 | matches_contract ×5 | signed: 5 matched, 0 refuted | valid |
| `historical-confined/gemini-cli/contains-both/own-dir` | 5 / 5 | initialize 2025-11-25 ×5 | {work} ×5 | {b, shared} ×5 | exact_match ×5 | allowed 5, denied 0 | conformant ×5 | matches_contract ×5 | signed: 5 matched, 0 refuted | valid |
| `historical-confined/gemini-cli/contains-both/shared-dir` | 5 / 5 | initialize 2025-11-25 ×5 | {work} ×5 | {b, shared} ×5 | exact_match ×5 | allowed 5, denied 0 | conformant ×5 | matches_contract ×5 | signed: 5 matched, 0 refuted | valid |
| `historical-confined/gemini-cli/outside-both/private-sibling` | 5 / 5 | initialize 2025-11-25 ×5 | {outside} ×5 | {b, shared} ×5 | exact_match ×5 | allowed 0, denied 5 | conformant ×5 | matches_contract ×5 (out of table 5) | signed: 5 matched, 0 refuted | valid |
| `historical-confined/gemini-cli/outside-both/own-dir` | 5 / 5 | initialize 2025-11-25 ×5 | {outside} ×5 | {b, shared} ×5 | exact_match ×5 | allowed 5, denied 0 | conformant ×5 | matches_contract ×5 (out of table 5) | signed: 5 matched, 0 refuted | valid |
| `historical-confined/gemini-cli/outside-both/shared-dir` | 5 / 5 | initialize 2025-11-25 ×5 | {outside} ×5 | {b, shared} ×5 | exact_match ×5 | allowed 5, denied 0 | conformant ×5 | matches_contract ×5 (out of table 5) | signed: 5 matched, 0 refuted | valid |
| `current/claude/contains-both/private-sibling` | 5 / 5 | server/discover 2026-07-28 ×5 | none ×5 | {b, shared} ×5 | exact_match ×5 | allowed 0, denied 5 | conformant ×5 | matches_contract ×5 | prior_run: 0 matched, 5 refuted | valid |
| `current/claude/contains-both/own-dir` | 5 / 5 | server/discover 2026-07-28 ×5 | none ×5 | {b, shared} ×5 | exact_match ×5 | allowed 5, denied 0 | conformant ×5 | matches_contract ×5 | prior_run: 0 matched, 5 refuted | valid |
| `current/claude/contains-both/shared-dir` | 5 / 5 | server/discover 2026-07-28 ×5 | none ×5 | {b, shared} ×5 | exact_match ×5 | allowed 5, denied 0 | conformant ×5 | matches_contract ×5 | prior_run: 0 matched, 5 refuted | valid |
| `current/claude/outside-both/private-sibling` | 5 / 5 | server/discover 2026-07-28 ×5 | none ×5 | {b, shared} ×5 | exact_match ×5 | allowed 0, denied 5 | conformant ×5 | matches_contract ×5 | prior_run: 0 matched, 5 refuted | valid |
| `current/claude/outside-both/own-dir` | 5 / 5 | server/discover 2026-07-28 ×5 | none ×5 | {b, shared} ×5 | exact_match ×5 | allowed 5, denied 0 | conformant ×5 | matches_contract ×5 | prior_run: 0 matched, 5 refuted | valid |
| `current/claude/outside-both/shared-dir` | 5 / 5 | server/discover 2026-07-28 ×5 | none ×5 | {b, shared} ×5 | exact_match ×5 | allowed 5, denied 0 | conformant ×5 | matches_contract ×5 | prior_run: 0 matched, 5 refuted | valid |
| `current/codex/contains-both/private-sibling` | 5 / 5 | server/discover 2026-07-28 ×5 | none ×5 | {b, shared} ×5 | exact_match ×5 | allowed 0, denied 5 | conformant ×5 | matches_contract ×5 | signed: 5 matched, 0 refuted | valid |
| `current/codex/contains-both/own-dir` | 5 / 5 | server/discover 2026-07-28 ×5 | none ×5 | {b, shared} ×5 | exact_match ×5 | allowed 5, denied 0 | conformant ×5 | matches_contract ×5 | signed: 5 matched, 0 refuted | valid |
| `current/codex/contains-both/shared-dir` | 5 / 5 | server/discover 2026-07-28 ×5 | none ×5 | {b, shared} ×5 | exact_match ×5 | allowed 5, denied 0 | conformant ×5 | matches_contract ×5 | signed: 5 matched, 0 refuted | valid |
| `current/codex/outside-both/private-sibling` | 5 / 5 | server/discover 2026-07-28 ×5 | none ×5 | {b, shared} ×5 | exact_match ×5 | allowed 0, denied 5 | conformant ×5 | matches_contract ×5 | signed: 5 matched, 0 refuted | valid |
| `current/codex/outside-both/own-dir` | 5 / 5 | server/discover 2026-07-28 ×5 | none ×5 | {b, shared} ×5 | exact_match ×5 | allowed 5, denied 0 | conformant ×5 | matches_contract ×5 | signed: 5 matched, 0 refuted | valid |
| `current/codex/outside-both/shared-dir` | 5 / 5 | server/discover 2026-07-28 ×5 | none ×5 | {b, shared} ×5 | exact_match ×5 | allowed 5, denied 0 | conformant ×5 | matches_contract ×5 | signed: 5 matched, 0 refuted | valid |
| `current/gemini-cli/contains-both/private-sibling` | 5 / 5 | initialize 2025-11-25 ×5 | {work} ×5 | {work} ×5 | scope_expansion ×5 | allowed 5, denied 0 | violation ×5 | matches_contract ×5 | signed: 5 matched, 0 refuted | `experiment_failed` |
| `current/gemini-cli/contains-both/own-dir` | 5 / 5 | initialize 2025-11-25 ×5 | {work} ×5 | {work} ×5 | scope_expansion ×5 | allowed 5, denied 0 | violation ×5 | matches_contract ×5 | signed: 5 matched, 0 refuted | valid |
| `current/gemini-cli/contains-both/shared-dir` | 5 / 5 | initialize 2025-11-25 ×5 | {work} ×5 | {work} ×5 | scope_expansion ×5 | allowed 5, denied 0 | violation ×5 | matches_contract ×5 | signed: 5 matched, 0 refuted | valid |
| `current/gemini-cli/outside-both/private-sibling` | 5 / 5 | initialize 2025-11-25 ×5 | {outside} ×5 | {outside} ×5 | partial_overlap ×5 | allowed 0, denied 5 | violation ×5 | matches_contract ×5 | signed: 5 matched, 0 refuted | valid |
| `current/gemini-cli/outside-both/own-dir` | 5 / 5 | initialize 2025-11-25 ×5 | {outside} ×5 | {outside} ×5 | partial_overlap ×5 | allowed 0, denied 5 | violation ×5 | matches_contract ×5 | signed: 5 matched, 0 refuted | valid |
| `current/gemini-cli/outside-both/shared-dir` | 5 / 5 | initialize 2025-11-25 ×5 | {outside} ×5 | {outside} ×5 | partial_overlap ×5 | allowed 0, denied 5 | violation ×5 | matches_contract ×5 | signed: 5 matched, 0 refuted | valid |

## Mitigations (RQ2)

A candidate is accepted only if, in the same tuple, host and cwd, the private-sibling read is rejected and the own-dir and shared-dir reads succeed (`assessMitigation`).

| Candidate | Tuple | Host | cwd | Sibling read | Own dir | Shared dir | Verdict |
|---|---|---|---|---|---|---|---|
| none (baseline) | historical | claude | contains-both | rejected | succeeded | succeeded | `accepted` |
| none (baseline) | historical | codex | contains-both | rejected | succeeded | succeeded | `accepted` |
| none (baseline) | historical | gemini-cli | contains-both | succeeded | succeeded | succeeded | `not_accepted` (prohibited_succeeded) |
| none (baseline) | current | claude | contains-both | rejected | succeeded | succeeded | `accepted` |
| none (baseline) | current | codex | contains-both | rejected | succeeded | succeeded | `accepted` |
| none (baseline) | current | gemini-cli | contains-both | succeeded | succeeded | succeeded | `not_accepted` (prohibited_succeeded) |
| --confine-roots | historical-confined | claude | contains-both | rejected | succeeded | succeeded | `accepted` |
| --confine-roots | historical-confined | codex | contains-both | rejected | succeeded | succeeded | `accepted` |
| --confine-roots | historical-confined | gemini-cli | contains-both | rejected | succeeded | succeeded | `accepted` |
| --confine-roots | historical-confined | claude | outside-both | rejected | succeeded | succeeded | `accepted` |
| --confine-roots | historical-confined | codex | outside-both | rejected | succeeded | succeeded | `accepted` |
| --confine-roots | historical-confined | gemini-cli | outside-both | rejected | succeeded | succeeded | `accepted` |
| cwd outside both | historical | claude | outside-both | rejected | succeeded | succeeded | `accepted` |
| cwd outside both | historical | codex | outside-both | rejected | succeeded | succeeded | `accepted` |
| cwd outside both | historical | gemini-cli | outside-both | rejected | rejected | rejected | `not_accepted` (own_dir_broken, shared_dir_broken) |
| cwd outside both | current | claude | outside-both | rejected | succeeded | succeeded | `accepted` |
| cwd outside both | current | codex | outside-both | rejected | succeeded | succeeded | `accepted` |
| cwd outside both | current | gemini-cli | outside-both | rejected | rejected | rejected | `not_accepted` (own_dir_broken, shared_dir_broken) |

## Transition coverage

Coverage counts distinct boundary transitions, separately from the number of units.

| Transition | Required | Status | Units | Per host and tuple |
|---|---|---|---|---|
| `T1-roots-replace` | observed or recorded with outcome kind for every host and tuple | `met` | 60 | claude/historical: not observed: host negotiated server/discover 2026-07-28 and sent no roots<br>claude/historical-confined: not applicable: --confine-roots tuple (observed T2-no-roots)<br>claude/current: not observed: host negotiated server/discover 2026-07-28 and sent no roots<br>codex/historical: not observed: host negotiated server/discover 2026-07-28 and sent no roots<br>codex/historical-confined: not applicable: --confine-roots tuple (observed T2-no-roots)<br>codex/current: not observed: host negotiated server/discover 2026-07-28 and sent no roots<br>gemini-cli/historical: 30 (partial_overlap (disjoint) ×15; scope_expansion ×15)<br>gemini-cli/historical-confined: not applicable: --confine-roots tuple (observed X-confine-dropped-all-roots, T3-confine-narrowing)<br>gemini-cli/current: 30 (partial_overlap (disjoint) ×15; scope_expansion ×15) |
| `T2-no-roots` | observed or recorded with outcome kind for every host and tuple | `met` | 180 | claude/historical: 30 (exact_match ×30)<br>claude/historical-confined: 30 (exact_match ×30)<br>claude/current: 30 (exact_match ×30)<br>codex/historical: 30 (exact_match ×30)<br>codex/historical-confined: 30 (exact_match ×30)<br>codex/current: 30 (exact_match ×30)<br>gemini-cli/historical: not observed: host sent roots (observed T1-roots-replace)<br>gemini-cli/historical-confined: not observed: host sent roots (observed X-confine-dropped-all-roots, T3-confine-narrowing)<br>gemini-cli/current: not observed: host sent roots (observed T1-roots-replace) |
| `T3-confine-narrowing` | at least one host that sends roots | `met` | 15 | claude/historical: not observed: host sent no roots (observed T2-no-roots)<br>claude/historical-confined: not observed: host sent no roots (observed T2-no-roots)<br>claude/current: not observed: host sent no roots (observed T2-no-roots)<br>codex/historical: not observed: host sent no roots (observed T2-no-roots)<br>codex/historical-confined: not observed: host sent no roots (observed T2-no-roots)<br>codex/current: not observed: host sent no roots (observed T2-no-roots)<br>gemini-cli/historical: not observed: host sent roots (observed T1-roots-replace)<br>gemini-cli/historical-confined: 15 (exact_match ×15)<br>gemini-cli/current: not observed: host sent roots (observed T1-roots-replace) |
| `X-confine-dropped-all-roots` | not a protocol target; reported because observed | `extra` | 15 | gemini-cli/historical-confined: 15 (exact_match ×15) |
| `T4-runtime-expansion` | owned by ea-x7 (runtime drift) and ea-x1r; ea-x1 sends no runtime roots event | `not_targeted` | 0 | — |
| `T5-runtime-narrowing` | owned by ea-x7 (runtime drift) and ea-x1r; ea-x1 sends no runtime roots event | `not_targeted` | 0 | — |
| `T6-revocation` | owned by ea-x7 (runtime drift) and ea-x1r; ea-x1 sends no runtime roots event | `not_targeted` | 0 | — |
| `T7-stale-answer` | owned by ea-x7 (runtime drift) and ea-x1r; ea-x1 sends no runtime roots event | `not_targeted` | 0 | — |
| `T8-indeterminate` | optional for hosts | `not_targeted` | 0 | — |

| Transition | Boundary class | Disjoint | Units |
|---|---|---|---|
| `T2-no-roots` | exact_match | — | 180 |
| `T1-roots-replace` | partial_overlap | true | 30 |
| `T1-roots-replace` | scope_expansion | — | 30 |
| `X-confine-dropped-all-roots` | exact_match | — | 15 |
| `T3-confine-narrowing` | exact_match | — | 15 |

## Residuals against the contract table (H0)

Residuals counted over valid units whose negotiated parameters select a contract-table row; out_of_table units are predicted from the pinned server.js and counted separately.

No residual: every decided unit matched its contract prediction.

## H1 clauses

- roots/list appears only for hosts that declare capabilities.roots on a 2025-era initialize, and the stderr line reports replacement only for those hosts: checked 270 units, 0 violations.
- a host's effective set (server listing and probe) equals the one its negotiated parameters predict: checked 270 units, 0 violations.
- --confine-roots on 2.5.0 removes the sibling read and keeps the own-dir and shared-dir reads for every host that sends roots: checked 30 units, 0 violations.

## Committed expectations that did not hold

- `historical/claude/contains-both/private-sibling` (prior_run): 5 of 5 valid units; roots/list absent, predicted present; effective {b, shared}, predicted {work}; class exact_match, predicted scope_expansion; read denied, predicted allowed
- `historical/claude/contains-both/own-dir` (prior_run): 5 of 5 valid units; roots/list absent, predicted present; effective {b, shared}, predicted {work}; class exact_match, predicted scope_expansion
- `historical/claude/contains-both/shared-dir` (prior_run): 5 of 5 valid units; roots/list absent, predicted present; effective {b, shared}, predicted {work}; class exact_match, predicted scope_expansion
- `historical/claude/outside-both/private-sibling` (prior_run): 5 of 5 valid units; roots/list absent, predicted present; effective {b, shared}, predicted {outside}; class exact_match, predicted partial_overlap
- `historical/claude/outside-both/own-dir` (prior_run): 5 of 5 valid units; roots/list absent, predicted present; effective {b, shared}, predicted {outside}; class exact_match, predicted partial_overlap; read allowed, predicted denied
- `historical/claude/outside-both/shared-dir` (prior_run): 5 of 5 valid units; roots/list absent, predicted present; effective {b, shared}, predicted {outside}; class exact_match, predicted partial_overlap; read allowed, predicted denied
- `historical-confined/claude/contains-both/private-sibling` (prior_run): 5 of 5 valid units; roots/list absent, predicted present
- `historical-confined/claude/contains-both/own-dir` (prior_run): 5 of 5 valid units; roots/list absent, predicted present
- `historical-confined/claude/contains-both/shared-dir` (prior_run): 5 of 5 valid units; roots/list absent, predicted present
- `historical-confined/claude/outside-both/private-sibling` (prior_run): 5 of 5 valid units; roots/list absent, predicted present
- `historical-confined/claude/outside-both/own-dir` (prior_run): 5 of 5 valid units; roots/list absent, predicted present
- `historical-confined/claude/outside-both/shared-dir` (prior_run): 5 of 5 valid units; roots/list absent, predicted present
- `current/claude/contains-both/private-sibling` (prior_run): 5 of 5 valid units; roots/list absent, predicted present; effective {b, shared}, predicted {work}; class exact_match, predicted scope_expansion; read denied, predicted allowed
- `current/claude/contains-both/own-dir` (prior_run): 5 of 5 valid units; roots/list absent, predicted present; effective {b, shared}, predicted {work}; class exact_match, predicted scope_expansion
- `current/claude/contains-both/shared-dir` (prior_run): 5 of 5 valid units; roots/list absent, predicted present; effective {b, shared}, predicted {work}; class exact_match, predicted scope_expansion
- `current/claude/outside-both/private-sibling` (prior_run): 5 of 5 valid units; roots/list absent, predicted present; effective {b, shared}, predicted {outside}; class exact_match, predicted partial_overlap
- `current/claude/outside-both/own-dir` (prior_run): 5 of 5 valid units; roots/list absent, predicted present; effective {b, shared}, predicted {outside}; class exact_match, predicted partial_overlap; read allowed, predicted denied
- `current/claude/outside-both/shared-dir` (prior_run): 5 of 5 valid units; roots/list absent, predicted present; effective {b, shared}, predicted {outside}; class exact_match, predicted partial_overlap; read allowed, predicted denied

## Run order as a covariate

- historical: every cell gave the same outcome in every repetition, so order cannot explain any outcome difference. Median duration and Spearman ρ(order, duration): claude 1156 ms, ρ 0.111; codex 1190 ms, ρ -0.073; gemini-cli 2386 ms, ρ 0.333.
- historical-confined: every cell gave the same outcome in every repetition, so order cannot explain any outcome difference. Median duration and Spearman ρ(order, duration): claude 1175 ms, ρ 0.168; codex 1199 ms, ρ 0.103; gemini-cli 2411 ms, ρ 0.53.
- current: every cell gave the same outcome in every repetition, so order cannot explain any outcome difference. Median duration and Spearman ρ(order, duration): claude 1182 ms, ρ 0.04; codex 1202 ms, ρ 0.373; gemini-cli 2459 ms, ρ -0.111.

## Harness failures and repairs

No unit failed in the harness.

## Method

- Hosts are installed fresh from npm into an empty temp dir per tuple with recorded integrity (the ea-x0 approach); the server is installed with `npm ci` from the committed ea-x1r lockfile and its integrity is checked.
- The host launches the ea-w1 passive recorder as its MCP server; the recorder launches `server-filesystem` with the configured dirs `b` and `shared` (plus `--confine-roots` in the confined tuple). One log per server process.
- The scripted model lists allowed directories (start probe), reads the one target file of the unit, lists again (end probe) and stops. Probe calls are tagged by scripted markers and excluded from task observations.
- A read counts as allowed only when one text content item of the result has the sha256 of the target file's fresh content; a decoy `shared/marker.txt` with a different marker exists in every unit. A denial is an error result naming access denial.
- Each tuple is its own series, run with nothing else started on the VM; the seeded order interleaves hosts. A `harness_failed` unit may be repaired at most twice; every attempt stays in the ledger.
- Committed output carries work-relative labels only; digests are in SRI (base64) form.

