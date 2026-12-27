# ADR 0004 — CLI contract v1

## Status

Accepted (2026-12-27)

## Context

The terminal companion grew one command at a time inside `src/cli/main.ts`. Each command printed its own JSON shape, so an agent had to learn every command separately. There was no `--version`, no per-command help for most commands, and no human-readable output. Unknown flags were ignored, and an unknown command word silently ran `doctor`.

Exit codes overlapped. `2` meant both "usage error" and, from `fix` without `--yes`, "a plan is waiting for confirmation", so a script could not tell a typo from a pending plan.

`doctor`, `status` and `fix` started every configured stdio server and connected to every remote URL as soon as they ran. A request to diagnose is not consent to run every command in a config file or to send its credentials. The extension already has a trust gate for this; the CLI had none.

More commands are coming (a demo, agent setup, capability discovery, an MCP adapter). Each one should be a module, not another branch in `main.ts`.

## Decision

**Command registry.** Each command is a module in `src/cli/commands/` exporting a `CliCommand` (`name`, `summary`, `usage`, `valueFlags`, `run`). `src/cli/commands/index.ts` lists them. `main.ts` only parses global options, finds the command, prints help or version, and prints the result. A command returns `{ exitCode, document, details? }` and never writes to stdout itself, except the two stdio proxies (`guard`, `record`), whose stdout is the MCP channel.

**One envelope, schema `mcp-watchdog/cli/v1`.** Every JSON document carries: `schema`, `command`, `ok`, `outcome`, `exitCode`, `summary`, `checked`, `findings`, `approval`, `nextAction`, `verification`, `generator`, `generatedAt`. Each finding states its `basis` (`observed`, `inferred` or `unknown`), its `source`, JSON Pointer `evidence` into the same document, and a `confidence`, or an `indeterminate` reason when the basis is unknown. The envelope is additive: every key a command printed before keeps its name. `ok` is now true exactly when `exitCode` is 0 (it already was for `doctor` and `fix`). Size limits: at most 50 findings (failing and unknown ones are kept first), statements of at most 300 characters, observations of at most 200, and the existing 8 KB spill to `.mcp-watchdog/last-run.json`, whose stub keeps the envelope. No wire frames in default output.

**Exit codes.**

| Code | Outcome | Meaning |
|---|---|---|
| 0 | `ok`, `inconclusive` | Ran; no failing finding |
| 1 | `failing` | A check failed, a fix did not verify, or there was nothing to check |
| 2 | `usage_error`, `error` | Bad command, option or input; refused output; internal error |
| 3 | (guard only) | `guard --strict-tools-only` refused the upstream server's capabilities |
| 4 | `approval_required` | Stopped before an action that needs approval; nothing was started or changed |

`0`, `1` and `2` keep their documented meaning (README, architecture §3.1). `3` is unchanged from `guard`. `4` is new: `fix` without `--yes` used to exit `2` with `status: "confirmation_required"`; it now exits `4` with the same status. Nothing documented the old `2` for this case, and the only script that depended on it (`scripts/cli-recovery-harness.mjs`) is updated.

**Output mode.** Text on a terminal, JSON when stdout is piped or with `--json`. `--text` forces text; `--full`/`--pretty` keep their meaning (indented JSON, no spill). The text renderer reads the same v1 document, so the two never disagree. It never turns an unknown into a pass: unapproved servers and the host's own session are listed as unknown with the reason.

**Consent.** Reading config files needs no approval. Starting a stdio server or connecting to a remote URL does. Approval comes from `--approve <name,...|all>`, from `MCP_WATCHDOG_APPROVE` (same syntax), or from an answer on an interactive terminal, which lists each server with what will run (command and arguments with secret values redacted, env and header names only, URL without its query). Without approval Watchdog starts nothing and exits 4 with the list and the exact `--approve` command. `--approve` names that are not in the config are a usage error. Approval for `fix` is separate: `--approve` starts servers, `--yes` (or a "y" on the terminal) applies the plan. Next-step commands name the servers involved (`fix --approve broken`) rather than `all`, so an agent asks for exactly what it needs.

**Errors.** Usage errors say what was wrong and give the exact next command (the right `--help`, or the corrected command for a typo). Errors go to stderr in text mode and to stdout as a v1 document in JSON mode.

## Alternatives considered

- *Keep JSON as the default everywhere.* Agents are fine with it, people are not; the architecture (decision D3) chose text on a terminal.
- *Nest the envelope under a `result` key.* Avoids every key clash, but agents then read two places. Top-level keys were checked for clashes instead (`status` and `evidence` were already used by `fix` and `investigate`, so the envelope uses `outcome` and `findings[].evidence`).
- *Reuse `2` for approval.* Keeps old scripts unchanged, but keeps the ambiguity this ADR removes.
- *Remember approvals per config fingerprint* (as the extension's trust store does). Useful later for repeated terminal runs; left out so a first version cannot approve something the user never saw.
- *Let `fix --yes` imply approval to start servers.* Rejected: applying a fix to one server is not consent to start every server in the config.

## Consequences

- Scripts that ran `doctor` or `fix` without a terminal now get exit 4 until they pass `--approve` or set `MCP_WATCHDOG_APPROVE=all`, which restores the previous behaviour in one line. The CHANGELOG lists this as a change.
- `fix` plan-only exits 4 instead of 2.
- New commands add one module and one registry line; they get `--help`, `--json`/text output, error handling and the exit-code table for free.
- `docs/cli/contract.md` is the reference for agents. `test/unit/cli/contract.test.ts` pins the legacy keys of `doctor`, `fix` and `restore`, the envelope invariants (pointers resolve, unknowns carry reasons, `ok` matches the exit code, no secret values), and the consent behaviour (nothing starts without approval).
