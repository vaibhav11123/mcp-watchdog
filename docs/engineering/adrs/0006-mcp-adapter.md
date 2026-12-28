# ADR 0006 — Agent interface: CLI plus Skill first, a small MCP adapter second

## Status

Accepted (2026-12-27)

## Context

ADR 0004 made the terminal CLI Watchdog's machine interface: one `mcp-watchdog/cli/v1` document per run, documented exit codes, and approval before anything starts. The Agent Skill in `skills/mcp-watchdog/` teaches a coding agent that contract: run `doctor --json`, ask the user on exit 4, rerun with only the servers they named, apply a fix only after a yes.

Playwright's team now recommends its CLI with skills over its MCP server for coding agents, because tool schemas cost context on every turn; Context7 offers "CLI + Skills" and MCP as peer modes. So the question is what an MCP server would add on top of the CLI and the Skill. Three things:

1. **Clients without a shell.** Chat clients and agent modes that accept MCP servers but run no shell commands can reach Watchdog only through MCP.
2. **Consent the client enforces.** A shell command is one string, and many clients auto-run commands that match an allowlist. An MCP tool carries annotations: clients that run read-only tools without asking still ask before a tool that is not read-only, and that confirmation shows the arguments, including which servers the agent wants to start.
3. **Directories.** The MCP Registry, Glama and awesome-mcp-servers list servers, not CLIs. Glama's health check initializes the server and lists its tools with no config and no credentials, and never calls a tool.

Real clients, observed on 27 Dec 2026 against this adapter (no model calls):

| Client                | What it did                                                                                                                                                                  |
| --------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Claude Code 2.1.358   | `claude mcp list`: Connected. It holds project `.mcp.json` servers until the user approves them and skips servers in folders it does not trust.                              |
| Gemini CLI 0.74.1     | `gemini mcp list`: Connected (user servers are disabled in untrusted folders). `gemini skills list` discovers the Skill in `.agents/skills/`.                                |
| Codex CLI 0.180.0     | `codex debug prompt-input`: the adapter is a deferred tool namespace described by the first 247 characters of its server instructions; the Skill is listed by name and path. |
| Claude Code validator | `claude plugin validate` on the Skill folder: passes.                                                                                                                        |

## Decision

**CLI plus Skill stay the primary agent interface.** Coding agents with a shell use the Skill; it costs no tool schemas until it is needed.

**Watchdog adds one small adapter, `mcp-watchdog mcp`**, a stdio MCP server registered in the command registry like every other command (`src/cli/commands/mcp.ts` over `src/cli/mcpAdapter.ts`).

- **Same core.** The `doctor` tool runs the CLI's `doctor` command with a non-interactive context; `list_servers` uses the same config loader and the same server description as the approval prompt. There is no second diagnosis.
- **Two tools.** `list_servers` (annotated read-only, closed world) and `doctor` (not read-only, not destructive, idempotent, open world). The whole `tools/list` answer is about 1.9 KB.
- **Read-only by default, and nothing else.** The adapter never edits config. `fix --yes` and `restore` stay CLI-only.
- **Approval is explicit, per call.** `doctor` starts exactly the servers named in its `approve` argument (`["all"]` only when the user said all). Without `approve` it starts nothing and returns `approval_required` with `approval.items`. A name that is not configured is a usage error. `MCP_WATCHDOG_APPROVE` is removed from the adapter's environment: a value in a client's config would otherwise approve every future call without the user seeing it. The server instructions open with the consent rule, so it survives clients that show only their start.
- **Bounded output.** Each result is one text item holding the v1 JSON, at most 24,000 characters. `limit` (default 20, at most 50) and `cursor` page the servers of `list_servers` and the findings of `doctor`. A `doctor` cursor pages the stored run (the last 8 are kept) without checking again. `servers` keeps its indices, with reports not cited on the page left `null`, so every evidence pointer still resolves. A failing diagnosis is a normal result; only bad input and internal errors set `isError`, with a `usage_error` or `error` document.
- **Starts with no config.** Nothing is read or started until a tool is called, and `tools/list` is static.
- **No secret values.** Output carries env and header names, commands with secret values redacted, and URLs without their query, exactly as the CLI's approval list does.
- **Text JSON only in v1.** Every client reads a text item. Typed `structuredContent` with an output schema can follow for clients that negotiate a protocol version that supports it.

**Packaging.** The Skill ships in the npm CLI package (`skills/mcp-watchdog/`, four files, about 5 KB packed), so an installed CLI always carries the Skill written for its own flags; agent setup copies it from there without a network fetch. `.vscodeignore` keeps it out of the VSIX, which has no CLI. The adapter lives in `dist/cli.js`, which already bundled the SDK's server for `guard`.

## Alternatives considered

- _CLI plus Skill only._ Leaves out clients without a shell and every MCP directory.
- _Full parity: `fix --yes` and `restore` as tools._ Changing config from a tool call needs stronger consent than an argument the model fills in. Revisit with MCP elicitation, where the client asks the user directly.
- _Elicitation for approval now._ Client support still varies; the explicit argument works in every client, and the client's own tool confirmation shows it.
- _A `cwd` argument per call._ Would let the model point Watchdog at any directory's config. The project comes from `--cwd` in the client's config or the directory the client starts the server in; MCP roots can follow.
- _Serving the Skill over MCP._ Not adopted; that proposal's status was not settled when this was written.

## Consequences

- `mcp-watchdog mcp` meets the directory prerequisites by itself: it starts with no config and lists its tools without probing. Listings follow the npm publish.
- `test/unit/cli/mcpAdapter.test.ts` bundles the CLI and drives the adapter with the SDK client over stdio: startup with no config, approval (`approve`, `MCP_WATCHDOG_APPROVE` ignored), paging, the size cap, usage errors and that no secret value reaches any output.
- `test/unit/skill/mcpWatchdogSkill.test.ts` keeps the Skill in step with the CLI: frontmatter fields, every command, option, env var, exit code and document key it names, and the files the npm package ships.
- When the project's `.mcp.json` lists `mcp-watchdog` itself, `list_servers` shows it, and approving it starts a second adapter that answers like any other server.
