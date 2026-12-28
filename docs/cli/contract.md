# MCP Watchdog CLI contract (`mcp-watchdog/cli/v1`)

The terminal companion prints one JSON document per run for agents and scripts, and the same content as text for people. This page is the reference for that document, the exit codes, the output modes and approval. Design record: [ADR 0004](../engineering/adrs/0004-cli-contract.md).

Commands below use `mcp-watchdog`. From a repository clone, run `node bin/mcp-watchdog.mjs` after `npm ci && npm run build`. Next-step commands in the output use whichever form started Watchdog.

## Output modes

| Situation                     | Output                                                |
| ----------------------------- | ----------------------------------------------------- |
| stdout is a terminal          | Text                                                  |
| stdout is piped or redirected | JSON (compact)                                        |
| `--json`                      | JSON, even on a terminal (and Watchdog never prompts) |
| `--text`                      | Text, even when piped                                 |
| `--full` or `--pretty`        | Indented JSON, never shortened                        |

Compact JSON over 8 KB is written in full to `.mcp-watchdog/last-run.json`. stdout then gets a stub with `spilled: true`, `path`, the whole envelope, and as many findings as fit (failing and unknown first) with `findingsOmitted`.

In text mode, results go to stdout and errors to stderr. In JSON mode, everything, errors included, is one document on stdout.

## Exit codes

| Code | `outcome`              | Meaning                                                                      |
| ---- | ---------------------- | ---------------------------------------------------------------------------- |
| 0    | `ok`, `inconclusive`   | Ran; no failing finding                                                      |
| 1    | `failing`              | A check failed, a fix did not verify, or there was nothing to check          |
| 2    | `usage_error`, `error` | Bad command, option or input; refused output; internal error                 |
| 3    | n/a                    | `guard --strict-tools-only` refused the upstream server                      |
| 4    | `approval_required`    | Stopped before an action that needs approval; nothing was started or changed |

`ok` is `true` exactly when the exit code is 0. `exitCode` in the document always equals the process exit code. Interrupted by a signal, `demo` first stops its servers and deletes its temporary directory, then exits 128 plus the signal number (130 for Ctrl-C) without a document.

## Approval

Reading config files needs no approval. Starting a stdio server, or connecting to a remote URL with the configured headers, does.

| How         | Example                                                                  |
| ----------- | ------------------------------------------------------------------------ |
| Flag        | `mcp-watchdog doctor --approve github,postgres` or `--approve all`       |
| Environment | `MCP_WATCHDOG_APPROVE=all mcp-watchdog doctor` (same syntax as the flag) |
| Terminal    | Watchdog lists the servers and asks: `all`, `none`, or names and numbers |

`demo` needs no approval. It starts only the synthetic servers bundled with Watchdog, from a temporary directory it creates and deletes, and never reads a config you wrote. Its document carries `simulation: true`, and its summary and first finding say it is a simulation.

Without approval, Watchdog starts nothing and exits 4. The document lists each server in `approval.items` with what approving it does, and gives the exact command in `approval.command`. Each item has `name` and a one-line `detail`, plus `command` (command and arguments, secret values redacted) or `url` (without its query), and `envNames` or `headerNames`. Names only, never values. A very long command or URL is clipped to 300 characters; env and header names are always listed in full, in their own field and at the end of `detail`.

`fix` asks twice. `--approve` lets it start the servers to re-check them; `--yes` (or `y` at the terminal prompt) applies the plan. Without `--yes`, `fix` prints the plan and exits 4 with `status: "confirmation_required"`.

## The document

Every command prints the envelope below next to its own keys. Keys a command printed before v1 keep their names and meaning.

| Key               | Type                                                                                   | Meaning                                                               |
| ----------------- | -------------------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| `schema`          | `"mcp-watchdog/cli/v1"`                                                                | Contract version                                                      |
| `command`         | string                                                                                 | The command that ran (`doctor`, `fix`, `lab reproduce`, …)            |
| `ok`              | boolean                                                                                | `exitCode === 0`                                                      |
| `outcome`         | `ok` \| `inconclusive` \| `failing` \| `approval_required` \| `usage_error` \| `error` | What happened                                                         |
| `exitCode`        | number                                                                                 | The process exit code                                                 |
| `summary`         | string                                                                                 | One plain sentence                                                    |
| `checked`         | string                                                                                 | What Watchdog looked at, and how                                      |
| `findings`        | Finding[]                                                                              | At most 50; see below                                                 |
| `findingsOmitted` | number?                                                                                | Findings left out by the size cap                                     |
| `approval`        | `{ required, action?, reason?, items?, command? }`                                     | Whether the next step needs approval, for what, and the exact command |
| `nextAction`      | `{ description, command?, requiresApproval }` \| null                                  | What to do next                                                       |
| `verification`    | `{ outcome: resolved\|partial\|unresolved, method, at }` \| null                       | Set after `fix --yes` re-checks                                       |
| `generator`       | `{ name, version }`                                                                    | Watchdog version                                                      |
| `generatedAt`     | ISO time                                                                               | When the document was made                                            |

### Finding

| Key             | Meaning                                                                                                               |
| --------------- | --------------------------------------------------------------------------------------------------------------------- |
| `id`            | Stable within the run, for example `probe:github`, `cause:github`, `host-session`                                     |
| `subject`       | A server, a session, a file                                                                                           |
| `severity`      | `fail`, `warn`, `pass`, `unknown`, `info`                                                                             |
| `statement`     | Plain sentence, at most 300 characters                                                                                |
| `basis`         | `observed` (Watchdog saw it), `inferred` (concluded from what it saw), `unknown` (not observed)                       |
| `observed`      | The literal observation, redacted, at most 200 characters                                                             |
| `evidence`      | JSON Pointers (RFC 6901) into this document, for example `/servers/1/evidence`                                        |
| `source`        | `watchdog_probe`, `recorded_session`, `config_files`, `report_manifest`, `backup_file`, `lab_catalog`, `not_observed` |
| `observedAt`    | ISO time of the observation, when known                                                                               |
| `confidence`    | `high`, `medium`, `low`; set when `basis` is observed or inferred                                                     |
| `indeterminate` | Why it is unknown; set when `basis` is `unknown`                                                                      |

Watchdog's probe is its own connection. `doctor` and `fix` always include a `host-session` finding with basis `unknown`: a green probe never claims the host's own session works. Servers that were not approved appear with `indeterminate: "not_approved"`, never as passing.

### Host configs (`doctor`, `status`)

`--host auto` (the default) reads every host below that has a config file; `--host <id>` reads one.

| `--host`         | Files, lowest precedence first                                                                          |
| ---------------- | ------------------------------------------------------------------------------------------------------- |
| `cursor`         | `~/.cursor/mcp.json`, `.cursor/mcp.json`                                                                |
| `vscode`         | `~/.copilot/mcp-config.json` (Copilot CLI), VS Code user `mcp.json`, `.vscode/mcp.json`                 |
| `windsurf`       | `~/.codeium/windsurf/mcp_config.json`                                                                   |
| `claude-code`    | `~/.claude.json` user scope, `.mcp.json`, `~/.claude.json` local scope (`projects[<cwd>]`)              |
| `claude-desktop` | `claude_desktop_config.json` (macOS `~/Library/Application Support/Claude`, Windows `%APPDATA%\Claude`) |
| `codex`          | `~/.codex/config.toml` (`$CODEX_HOME`), `.codex/config.toml` when the project is trusted                |
| `gemini`         | `~/.gemini/settings.json`, `.gemini/settings.json`                                                      |

Within one host a server defined in more than one file comes from the last file in the list; its whole entry wins, fields are not merged. Hosts never override each other: a name configured identically in several hosts is checked once under its plain name, and differing definitions are checked separately as `<name>@<host>` (for example `db@cursor` and `db@claude-code`). `--approve` takes either form whenever it names one check: `db@cursor` selects Cursor's definition, and a plain name works unless several hosts define it differently, in which case Watchdog exits 2 and lists the `<name>@<host>` choices. Servers a host disables (`disabled`, Codex `enabled = false`, Claude Code `disabledMcpServers`, Gemini `mcp.excluded`) are not started.

`doctor` adds `hosts` (the hosts read) and keeps `host` (the one host read, or `auto`). Each server carries `origin`: `path`, `label`, `host`, `layer` (`user`, `project` or `workspace`) and `shadowed`, the definitions it overrode; a `layer:<name>` finding says which file won. `config` lists the `files` read, `unreadable` files (each a failing finding with its line and column), `skipped` entries with the reason (`invalid_entry`, `unsupported_transport`, `untrusted_project`, `disabled_in_host`, `rejected_by_host`) and loader `warnings` such as `missing_env:<NAME>` or `needs_input:<id>`. Env and header values never appear, only their names.

Watchdog reports what the host itself would do. A Claude Code entry with a `url` but no `type` is one Claude Code refuses, so Watchdog does not start it either: it is skipped as `rejected_by_host` (`detail: "missing_type"`), and a failing `config:rejected:<host>:<name>` finding says to add `"type": "http"` (or `"sse"`). An untrusted Codex project config is skipped as `untrusted_project` and never started. Unreadable files and refused entries fail `doctor` (exit 1) even when every probe passes.

Not covered: VS Code Insiders and profiles, the VS Code settings `mcp` key and devcontainer configs; Windsurf Next and the Devin Desktop path; Copilot CLI `.github/mcp.json`; Gemini CLI system settings and trusted folders; Codex configs in parent directories; Claude Code managed, plugin and claude.ai connector servers; `envFile`; other hosts (OpenCode, Zed, Cline, Continue).

`fix` edits Claude Code configs only (it writes `.mcp.json`). For a server another host configures, `fix` exits 2, says it cannot edit that host's config, names the file to edit, and gives `doctor --host <host>` as the next command; `fix --host <other host>` does the same. `fix` accepts the `<name>@claude-code` form `doctor` prints.

## Examples

No approval yet (stdout piped):

```console
$ mcp-watchdog doctor | jq '{outcome, exitCode, approval: .approval.command}'
{
  "outcome": "approval_required",
  "exitCode": 4,
  "approval": "mcp-watchdog doctor --approve echo,broken"
}
```

One server fails (`echo` is the repository's fixture server; `broken` exits at once):

```console
$ mcp-watchdog doctor --approve echo,broken --text
1 of 2 checked MCP servers failed Watchdog's probe: broken.

Checked    Claude Code config: ./.mcp.json. Watchdog started or connected to both servers with its own connection.

Findings
  OK       echo                 Watchdog's own connection to echo succeeded: it answered ping in 3 ms.
  FAIL     broken               Watchdog could not get a working connection to broken (degraded).
                                observed: MCP error -32000: Connection closed
  INFO     broken               Likely cause: Process closed the connection — check stderr and command/cwd. (inferred)
  UNKNOWN  Claude Code session  Whether Claude Code's own connections to these servers work is unknown. Watchdog checks with its own connection and does not read Claude Code's session.
                                why unknown: host session not observed

Next       Plan a fix for the failing servers. Planning re-checks them and changes nothing.
           $ mcp-watchdog fix --approve broken
```

The same run as JSON (abridged):

```json
{
  "schema": "mcp-watchdog/cli/v1",
  "command": "doctor",
  "ok": false,
  "outcome": "failing",
  "exitCode": 1,
  "summary": "1 of 2 checked MCP servers failed Watchdog's probe: broken.",
  "findings": [
    {
      "id": "probe:broken",
      "subject": "broken",
      "severity": "fail",
      "statement": "Watchdog could not get a working connection to broken (degraded).",
      "basis": "observed",
      "observed": "MCP error -32000: Connection closed",
      "evidence": ["/servers/1"],
      "source": "watchdog_probe",
      "observedAt": "2026-12-27T13:31:51.736Z",
      "confidence": "high"
    }
  ],
  "approval": { "required": false },
  "nextAction": {
    "description": "Plan a fix for the failing servers. Planning re-checks them and changes nothing.",
    "command": "mcp-watchdog fix --approve broken",
    "requiresApproval": false
  },
  "verification": null,
  "failedCount": 1,
  "dualTruth": { "watchdog": "failed", "host": "unknown" },
  "servers": ["…"],
  "next": "mcp-watchdog fix --approve broken"
}
```

An agent's loop: run `doctor`; on exit 4, show `approval.items` to the user and rerun with the `--approve` they chose; on exit 1, run `nextAction.command` (a fix plan); on exit 4 again, ask the user to approve `approval.items` and run `approval.command`; read `verification.outcome`. Stop when `nextAction` is null or `requiresApproval` is true and the user has not approved.

## Commands

| Command                      | Starts servers       | Notes                                                        |
| ---------------------------- | -------------------- | ------------------------------------------------------------ |
| `doctor` (default), `status` | Yes, after approval  | Reads every host's MCP config; `--host <id>` reads one       |
| `fix`                        | Yes, after approval  | Claude Code only; `--yes` applies, backs up `.mcp.json`      |
| `restore --from <backup>`    | No                   | Only from `.mcp-watchdog/backups/`                           |
| `demo`                       | Only its own         | Bundled synthetic servers in a temp dir; no approval needed  |
| `investigate --log <file>`   | No                   | Reads recordings offline; `--report <dir>`                   |
| `report --check <dir>`       | No                   | Verifies a report against its manifest                       |
| `lab reproduce <id>`         | No                   | Prints commands; never runs them                             |
| `record`, `guard`            | The host starts them | Stdio proxies placed in a host config; no document on stdout |
| `rate`                       | No                   | Stars with `gh` when signed in; opens one store page         |

`mcp-watchdog --help`, `mcp-watchdog <command> --help` (or `mcp-watchdog help <command>`) and `mcp-watchdog --version` work everywhere. `--version` prints the bare version (`0.6.1`); `--version --json` prints a v1 document.

## Adding a command

Create `src/cli/commands/<name>.ts` exporting a `CliCommand` and add it to `COMMANDS` in `src/cli/commands/index.ts`. `run(ctx)` returns `{ exitCode, document }` built with `document()` and `finding()` from `src/cli/contract.ts`; throw `UsageError` for bad input. The dispatcher handles `--help`, output mode, errors and printing.
