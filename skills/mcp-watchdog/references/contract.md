# The JSON document and exit codes

With `--json`, every command prints one document on stdout. Errors are documents too. Full reference: `docs/cli/contract.md` in the repository.

## Exit codes

| Code | `outcome`              | Meaning                                                                      | What you do                               |
| ---- | ---------------------- | ---------------------------------------------------------------------------- | ----------------------------------------- |
| 0    | `ok`, `inconclusive`   | Ran; no failing finding                                                      | Report `summary`; say what stays unknown  |
| 1    | `failing`              | A check failed, a fix did not verify, or there was nothing to check          | Report the failures; follow `nextAction`  |
| 2    | `usage_error`, `error` | Bad command, option or input; refused output; internal error                 | Correct once, or stop                     |
| 3    | n/a                    | `guard --strict-tools-only` refused the upstream server                      | Only seen from a host running `guard`     |
| 4    | `approval_required`    | Stopped before an action that needs approval; nothing was started or changed | Ask the user ([approval.md](approval.md)) |

`ok` is true exactly when `exitCode` is 0.

## Envelope

| Key                         | Read it for                                                                            |
| --------------------------- | -------------------------------------------------------------------------------------- |
| `schema`                    | Always `mcp-watchdog/cli/v1`                                                           |
| `command`                   | The command that ran                                                                   |
| `outcome`, `exitCode`, `ok` | What happened (table above)                                                            |
| `summary`                   | One plain sentence to tell the user                                                    |
| `checked`                   | What Watchdog looked at, and how                                                       |
| `findings`                  | At most 50; failing and unknown ones are kept first. `findingsOmitted` counts the rest |
| `approval`                  | `required`, `action` (`start_servers` or `apply_fix`), `reason`, `items`, `command`    |
| `nextAction`                | `description`, `command` (optional), `requiresApproval`                                |
| `verification`              | After `fix --yes`: `outcome` (`resolved`, `partial`, `unresolved`), `method`, `at`     |
| `generator`, `generatedAt`  | Watchdog version and time                                                              |

Commands add their own keys next to the envelope. `doctor` adds `servers` (one report per checked server: `name`, `state`, `causeId`, `sentence`, `lastError`), `skipped`, `dualTruth` and `failedCount`. `fix` adds `plan`, `results` and `backupPath`.

## Findings

| Key             | Meaning                                                                                                                |
| --------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `id`            | Stable within the run: `probe:<server>`, `cause:<server>`, `skipped:<server>`, `host-session`, `config`, `fix:blocked` |
| `subject`       | A server, a session or a file                                                                                          |
| `severity`      | `fail`, `warn`, `pass`, `unknown`, `info`                                                                              |
| `statement`     | A plain sentence you can quote                                                                                         |
| `basis`         | `observed` (Watchdog saw it), `inferred` (concluded from what it saw), `unknown` (not observed)                        |
| `observed`      | The literal observation, already redacted                                                                              |
| `evidence`      | JSON Pointers into the same document, for example `/servers/1`                                                         |
| `confidence`    | `high`, `medium`, `low` for observed and inferred findings                                                             |
| `indeterminate` | Why it is unknown: `not_approved`, `host_session_not_observed`, …                                                      |

When you report, keep the basis: say "Watchdog observed" for `observed`, "likely cause" for `inferred`, and "unknown" for `unknown`. A `cause:` finding is inferred; do not present it as certain.

## Large output

Compact JSON over 8 KB is written in full to `.mcp-watchdog/last-run.json`. stdout then gets a stub with `spilled: true` and `path`, the whole envelope and as many findings as fit. Read the file at `path` for the rest, or rerun with `--full`.
