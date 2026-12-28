# Commands

Every command below prints one `mcp-watchdog/cli/v1` document with `--json`. `mcp-watchdog <command> --help` prints the options of one command; `mcp-watchdog --help` lists them all. Use the prefix that worked in step 1 of the skill (`mcp-watchdog`, `npx mcp-watchdog` or `node bin/mcp-watchdog.mjs`).

## Options every command takes

| Option                 | Effect                                                                   |
| ---------------------- | ------------------------------------------------------------------------ |
| `--json`               | One JSON document on stdout, even on a terminal. Watchdog never prompts. |
| `--full` or `--pretty` | Indented JSON, never shortened or spilled to a file                      |
| `--cwd <dir>`          | The project to check (default: the current directory)                    |
| `--help`               | Options of the command                                                   |
| `--version`            | The bare version; `--version --json` prints a document                   |

## doctor

`mcp-watchdog doctor --json [--approve <name,...|all>] [--host auto|claude-code]`

Reads Claude Code configs (`~/.claude.json`, then `<cwd>/.mcp.json`; the project wins), then starts each approved stdio server or connects to each approved URL, pings it and lists its tools. Names the likely cause of each failure.

- Without `--approve` it starts nothing and exits 4 with `approval.items`.
- `--approve` names that are not in the config are a usage error (exit 2); the summary lists the configured names.
- Exit 0: every checked server answered. Exit 1: a server failed, or there is no config. Exit 4: approval needed.
- `status` is the same command under another name.

## fix

`mcp-watchdog fix --json --approve <names> [--yes]`

Re-checks the approved servers and plans an allowlisted fix for each failure: use a matching shell env var in memory (never written to config), add `-y` to `npx`, retry the probe.

- Without `--yes`: prints the plan, changes nothing, exits 4 with `approval.action: apply_fix` and `status: confirmation_required`.
- With `--yes`: backs up `.mcp.json` under `.mcp-watchdog/backups/`, applies each step, re-probes, and sets `verification.outcome`. `backupPath` names the backup.
- `--approve` (start servers) and `--yes` (change config) are two separate approvals. `--yes` never implies `--approve`.
- Limits: at most 3 changes per project every 5 minutes; `MCP_WATCHDOG_FIX=0` in the user's environment turns applying off. A blocked apply exits 1 with a `fix:blocked` finding.
- Exit 0: nothing to fix, or the fix verified. Exit 1: a fix did not verify or was blocked.

## restore

`mcp-watchdog restore --json --from <backup>`

Puts `<cwd>/.mcp.json` back from a backup that `fix --yes` wrote. Refuses any path outside `.mcp-watchdog/backups/`. Starts nothing. Exit 0 restored, 1 refused or missing. Ask the user first: it overwrites the current `.mcp.json`.

## investigate

`mcp-watchdog investigate --json --log <recording.jsonl> [--config <session.json>] [--report <dir>] [--profile local|share|public]`

Diagnoses recordings made by `record` offline; starts nothing. Each `--config` applies to the `--log` before it. `--report <dir>` writes a shareable `watchdog-report/` folder; `--profile share` or `public` removes more identifying detail. Exit 0 also covers `outcome: inconclusive` (not enough evidence: say so, do not call it clean). Exit 1: a recorded access went outside the declared policy. Exit 2 also when the redaction scan refused to write the report.

## report

`mcp-watchdog report --json --check <dir>`

Checks a written report folder against its `manifest.json`. Exit 0 every file matches, 1 a file is missing or changed.

## demo

`mcp-watchdog demo --json`

Runs the real `doctor` and `fix --yes` against two synthetic servers bundled with Watchdog, in a temporary project it deletes afterwards. Never reads the user's configs, home directory or keys, and uses no network, so it needs no `--approve`. Every result carries `simulation: true`: never report it as the state of the user's servers. Exit 0 the synthetic failure was diagnosed, fixed and verified; 1 it was not; 130 interrupted.

## lab

`mcp-watchdog lab reproduce <id> --json`

Prints the commands that rerun a published demonstration. It never runs them; they need a checkout of the repository. Show them to the user rather than running them.

## Not for agents to run directly

- `record` and `guard` are stdio proxies. The user puts them in a host's MCP config in front of a real server; their stdout is the MCP channel, so they print no document.
- `rate` stars the repository and opens a store page. Run it only when the user asks.
