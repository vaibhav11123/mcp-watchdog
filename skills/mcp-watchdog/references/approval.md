# Asking for approval

Reading config files needs no approval. Two things do, and each is asked separately:

| `approval.action` | What approving allows                                                                                   | How it is granted            |
| ----------------- | ------------------------------------------------------------------------------------------------------- | ---------------------------- |
| `start_servers`   | Start each named stdio server on this machine, or connect to each named URL with its configured headers | `--approve <names>`          |
| `apply_fix`       | Back up `.mcp.json`, change it as the plan says, then start the servers again to verify                 | `--yes` on the `fix` command |

Exit 4 always means: nothing was started or changed, and the user has to decide.

## Ask

Show every item in `approval.items`: its `name` and its `detail` (the command or URL, with `envNames` or `headerNames`). Then ask one question. For `start_servers`:

> Watchdog found 3 MCP servers in ./.mcp.json. Checking a server starts it on this machine, or connects to it with your configured credentials:
>
> 1. github: start: npx -y @modelcontextprotocol/server-github (env GITHUB_TOKEN)
> 2. linear: connect (http) to https://mcp.linear.app/sse with headers Authorization
> 3. postgres: start: uvx mcp-server-postgres
>
> Which may it check? All, none, or names.

For `apply_fix`, list the plan steps from `approval.items`, add `approval.reason`, and ask yes or no.

## Act on the answer

| The user says                          | You run                                                    |
| -------------------------------------- | ---------------------------------------------------------- |
| Names, for example "github and linear" | `mcp-watchdog doctor --json --approve github,linear`       |
| "All"                                  | `mcp-watchdog doctor --json --approve all`                 |
| "None", or does not answer             | Nothing. Stop and say nothing was checked.                 |
| "Yes" to a fix plan                    | `approval.command` exactly as printed (it ends in `--yes`) |
| "No" to a fix plan                     | Nothing. The plan changed nothing.                         |

Names are comma separated with no spaces, spelled exactly as in `approval.items`. A name that is not in the config makes Watchdog exit 2 and list the configured names.

## Never

- Never choose servers for the user, widen their choice, or turn a choice of some servers into `--approve all`.
- Never add `--yes` before the user accepted that plan. Approval to check servers is not approval to change config.
- Never set `MCP_WATCHDOG_APPROVE` in your commands. It is for the user's own scripts.
- Never reuse an approval from an earlier conversation or another project.
- Never print the values of env vars or headers to help the user decide. The names are enough.
