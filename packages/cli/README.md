# mcp-watchdog (terminal CLI)

Doctor for MCP server configs. `mcp-watchdog` opens its own connection to every configured
MCP server, reports which ones respond, names the cause of each failure and offers a fix. It
uses the same cause taxonomy as the [MCP Watchdog](https://github.com/vaibhav11123/mcp-watchdog)
editor extension and never prints env or header values.

## Run

```bash
mcp-watchdog --help                         # every command; mcp-watchdog <command> --help for one
mcp-watchdog demo                           # diagnosis + verified fix on bundled synthetic servers
mcp-watchdog doctor                         # lists the servers in every host's MCP config, asks, then checks
mcp-watchdog doctor --approve github,linear # non-interactive: check these (or all)
mcp-watchdog doctor --host codex            # one host: cursor, vscode, windsurf, claude-code, claude-desktop, codex, gemini
mcp-watchdog fix --approve linear           # plan only
mcp-watchdog fix --approve linear --yes     # backup + allowlisted apply + re-check
mcp-watchdog restore --from .mcp-watchdog/backups/<file>
mcp-watchdog guard -- <cmd> [args]          # Catalog Guard stdio proxy
```

`doctor` reads Cursor, VS Code and Copilot CLI, Windsurf, Claude Code, Claude Desktop, Codex CLI
and Gemini CLI configs, user and project files alike. Each server reports the config file it came
from and the definitions it overrode. `fix` edits Claude Code's `.mcp.json`; for other hosts it
names the file to edit.

Checking a server starts its command or connects to its URL with your credentials, so
Watchdog asks first. In scripts and agents, pass `--approve <name,...|all>` or set
`MCP_WATCHDOG_APPROVE`. `demo` needs no approval: it starts only the synthetic servers bundled
with Watchdog, in a temporary directory it deletes afterwards, and never reads your config.

## Output

Text on a terminal; one JSON document (`mcp-watchdog/cli/v1`) when piped. `--json` and `--text`
choose explicitly, and `--full` pretty-prints the JSON. Every result says what Watchdog checked,
what it observed, what stays unknown, and the next command to run.

## Exit codes

| Code | Meaning                                                                  |
| ---- | ------------------------------------------------------------------------ |
| 0    | Nothing failed (any unknowns are listed in the result)                   |
| 1    | A check failed, or no MCP config was found                               |
| 2    | Usage or input error                                                     |
| 3    | `guard --strict-tools-only` refused a server that offers more than tools |
| 4    | Approval needed: the plan is printed and nothing was started or written  |

The full contract is in [docs/cli/contract.md](https://github.com/vaibhav11123/mcp-watchdog/blob/main/docs/cli/contract.md).

## Use with coding agents

The package carries an [Agent Skill](https://agentskills.io) for this exact version in
`skills/mcp-watchdog/`. Copy that folder into your agent's skills folder (`.agents/skills/`,
`.claude/skills/` or `.github/skills/`) and the agent runs `doctor`, asks you before starting
any server or applying a fix, and reads the JSON result.

## Requirements

Node.js 20 or newer. The package has no install-time dependencies: the MCP SDK is bundled into
`dist/cli.js`.

## License

MIT
