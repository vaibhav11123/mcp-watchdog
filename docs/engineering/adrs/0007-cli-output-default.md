# ADR 0007 — CLI output: text for people, JSON for programs

## Status

Accepted (2026-12-27)

## Context

The terminal CLI prints compact JSON by default, with `--full` for indented
JSON and `--text` (on `investigate`) for a human summary. People who run
`mcp-watchdog doctor` in a terminal get a JSON blob. Agents, CI jobs and
scripts run the CLI with stdout piped and parse the JSON.

## Decision

- When stdout is a TTY, the CLI prints a human summary: what was checked,
  what was observed, what it means, what is unknown, the next action and
  whether approval is needed.
- When stdout is not a TTY (piped, redirected, spawned by an agent or CI),
  the CLI prints the JSON contract, exactly as today.
- `--json` forces JSON on a TTY. `--text` forces text when piped.
  `--full` / `--pretty` keep indenting JSON.
- The JSON contract is the stable interface. Its keys, schema id and exit
  codes are versioned and covered by contract tests. Text output is for
  people and may change between releases; scripts must not parse it.

## Consequences

- Scripts, agents and CI keep receiving JSON with no flag change, because
  they don't run on a TTY.
- A person who pipes `doctor` through `jq` keeps working. A person who
  wants JSON in an interactive terminal adds `--json`.
- Exit codes don't depend on the output mode.
