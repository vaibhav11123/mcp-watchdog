---
name: mcp-watchdog
description: Finds out why MCP servers fail and fixes them with the mcp-watchdog CLI, asking the user before anything starts or changes. USE FOR an MCP server that will not connect, times out, shows failed or not connected, or lists no tools; checking which servers in .mcp.json or ~/.claude.json answer; planning, applying or undoing a verified config fix; diagnosing a recorded MCP session offline. NOT FOR writing an MCP server, calling a server's own tools, or general network debugging.
license: MIT
compatibility: Needs a shell, Node.js 20 or later and the mcp-watchdog CLI (on PATH, through npx, or node bin/mcp-watchdog.mjs in a clone). Reads Claude Code MCP configs.
metadata:
  cli-contract: mcp-watchdog/cli/v1
  homepage: https://github.com/vaibhav11123/mcp-watchdog
---

# MCP Watchdog

MCP Watchdog checks each configured MCP server with its own connection, names the likely cause of a failure, plans an allowlisted fix, applies it with a backup, and re-checks. Every run prints one JSON document (schema `mcp-watchdog/cli/v1`) and a documented exit code. You drive it; the user approves.

## 1. Find the CLI

Run the first of these that prints a version, and use that same prefix for every command:

- `mcp-watchdog --version`
- `node bin/mcp-watchdog.mjs --version` (inside a clone of the repository, after `npm ci && npm run build`)
- `npx mcp-watchdog --version` downloads the package: ask the user before the first run.

If none works, tell the user the CLI is not installed, point them to the README, and stop. If you have no shell but the `mcp-watchdog` MCP server is connected, use its `list_servers` and `doctor` tools with the same loop and rules: `doctor` takes the user's chosen names in its `approve` argument and returns the same JSON document. Commands in the output (`nextAction.command`, `approval.command`) already use the right prefix: run them as printed.

## 2. The loop

Always pass `--json`: stdout is then exactly one JSON document, and `exitCode` in it equals the process exit code.

1. Run `mcp-watchdog doctor --json`. Reading configs needs no approval, so this starts nothing yet.
2. **Exit 4** (`outcome: approval_required`): Watchdog stopped before starting anything. Show the user `approval.items` (each `name` and `detail`) and ask which servers it may start. Rerun with exactly the names they chose: `mcp-watchdog doctor --json --approve <names>`. If they choose none, stop.
3. **Exit 0**: no checked server failed. Report `summary`. Servers the user did not approve stay unknown, never healthy.
4. **Exit 1**: read the findings with `severity: fail` and the `cause:` finding that follows each. Tell the user what failed and the likely cause. `nextAction.command` is a fix plan (`fix --approve <names>`); planning re-checks those servers and changes nothing, so you may run it.
5. The plan exits 4 again, now with `approval.action: apply_fix`. Show `approval.items` (one step per line) and `approval.reason`. Only if the user says yes, run `approval.command` (it ends in `--yes`).
6. Read `verification.outcome`. `resolved`: tell the user to restart that server in their host, as `nextAction.description` says. `partial` or `unresolved`: show the failing findings; `nextAction.command` is a `restore`, which needs the user's yes.

Stop when `nextAction` is null, or when `nextAction.requiresApproval` is true and the user has not approved that step.

## 3. Rules

- **Never approve on the user's behalf.** Only pass `--approve` names the user chose in this conversation, `--approve all` only when they said all, and `--yes` only after they accepted that plan. Never set `MCP_WATCHDOG_APPROVE` yourself.
- **Never print secret values.** Do not print, cat or paste `.mcp.json`, `~/.claude.json` or environment variables to inspect a server. Watchdog's output carries env and header names only; quote those.
- **Unknown is not healthy.** The `host-session` finding is always unknown: a passing Watchdog probe does not prove the user's host session works. Say so when you report success.
- **Do not hand-edit configs** as part of this skill unless the user asks. `fix --yes` makes allowlisted changes and backs up `.mcp.json` first.
- Do not run `record`, `guard` or `mcp` from your shell: they are stdio servers that go in a client's MCP config. Do not run `rate` unless the user asks.

## 4. When to stop and ask

- Exit 4, or any step with `requiresApproval: true`.
- Exit 2 with `outcome: usage_error`: correct the command once from `nextAction.command`, then stop and show `summary` if it fails again.
- Exit 2 with `outcome: error`: stop and show `summary`. Do not retry.
- Exit 1 with a finding whose id is `config` (no config found): ask the user which project to check, then pass `--cwd <dir>`.
- A fix that is blocked (`fix:blocked`) or did not verify twice in a row: stop and show the findings.

## References

- [references/commands.md](references/commands.md): every command and option this skill uses.
- [references/contract.md](references/contract.md): the JSON document, findings and exit codes.
- [references/approval.md](references/approval.md): how to ask for approval, with wording.
