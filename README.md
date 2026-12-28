# MCP Watchdog

[![Open VSX Downloads](https://img.shields.io/open-vsx/dt/mcp-watchdog/mcp-watchdog?color=3c1&label=Open%20VSX%20downloads)](https://open-vsx.org/extension/mcp-watchdog/mcp-watchdog)
[![Open VSX](https://img.shields.io/badge/Open%20VSX-Install-3c1)](https://open-vsx.org/extension/mcp-watchdog/mcp-watchdog)
[![VS Marketplace](https://img.shields.io/badge/VS%20Marketplace-Install-007ACC)](https://marketplace.visualstudio.com/items?itemName=mcp-watchdog.mcp-watchdog)
[![CI](https://github.com/vaibhav11123/mcp-watchdog/actions/workflows/ci.yml/badge.svg)](https://github.com/vaibhav11123/mcp-watchdog/actions/workflows/ci.yml)
[![GitHub release](https://img.shields.io/github/v/release/vaibhav11123/mcp-watchdog?label=release)](https://github.com/vaibhav11123/mcp-watchdog/releases)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](./LICENSE)

**Know which MCP servers are responding — independent of what the editor still shows.**

The editor can still show tools after a server has gone quiet — after idle, sleep, or a network drop. MCP Watchdog is an independent check of the servers you approved. It names the cause, offers a next step (Fix… / Show Log / Mute), and after a remediable Fix can show **Verified:** on Overview so you know recovery worked.

Not the same as Open VSX “MCP Doctor” config linters — Watchdog is a **live probe + dual-truth** status product (Watchdog green ≠ editor session).

Works in **Cursor**, **Windsurf**, **VS Code**, **VSCodium**, and other forks that install from [Open VSX](https://open-vsx.org/).

**Install (recommended for Cursor):** [MCP Watchdog on Open VSX](https://open-vsx.org/extension/mcp-watchdog/mcp-watchdog) — primary download channel for Cursor, Windsurf, VSCodium, and most VS Code forks.

**Repository:** [github.com/vaibhav11123/mcp-watchdog](https://github.com/vaibhav11123/mcp-watchdog)

## One command, one number

The reliability claim is measured, and you can re-measure it:

```bash
npm install
npm run harness
```

```
detection rate       19/19  100.0%   (flagged faulty / faulty)
false-positive rate  0/12  0.0%     (flagged healthy / healthy)
class accuracy       18/19  94.7%    (the named cause matched the labelled class)
```

31 labelled MCP servers, 12 healthy controls and 19 faulty, run through the extension's own probes. No credentials, no network, no other client installed, about 45 seconds. The full per-entry output is under [Detection harness: full output](#detection-harness-full-output) below, and [harness-demo.mp4](./docs/media/harness-demo.mp4) is a recording of the run.

**If you run it, open an issue with the number you got** ([new issue](https://github.com/vaibhav11123/mcp-watchdog/issues/new)). A number from someone else's machine is worth more than any claim in this file: it says whether the same 31 servers still produce the same 19/19 on your Node, your OS and your CPU. Include the three rates, your OS and `node -v`.

## Field study: 150 real servers from the registry

The 31-entry harness measures Watchdog's probes against servers built to test them. This measures the registry itself.

On 18 December 2026 I pulled the official MCP registry (40,000 records), kept the **677** servers that publish a stdio package with no required credentials and no required arguments, and probed a systematic **150** of them with the same one-shot probe `doctor` uses.

|                                   |                |
| --------------------------------- | -------------- |
| Installed                         | 144            |
| **Answered with tools**           | **78 — 54.2%** |
| Started and closed the connection | 62             |
| No handshake inside 45 s          | 4              |

A client that approves a credential-free stdio server from the registry has slightly better than a coin flip of it answering on the first try. Tool counts on the ones that answered: 1 to 89, median 7.

```bash
npx tsx scripts/registry-field-study.ts \
  --manifest packages/detection-harness/corpus/registry-2026-12-18.json \
  --out /tmp/registry-raw.jsonl --concurrency 4
```

Method, the two passes and every per-server row: [docs/engineering/FIELD-STUDY-2026-12-18.md](docs/engineering/FIELD-STUDY-2026-12-18.md).

## Quick start

1. Install from **[Open VSX](https://open-vsx.org/extension/mcp-watchdog/mcp-watchdog)** (Cursor / forks) or the [VS Marketplace](https://marketplace.visualstudio.com/items?itemName=mcp-watchdog.mcp-watchdog) (VS Code).
2. **Reload**, open a folder, then click the **activity bar MCP Watchdog** icon → **Overview** (not the Extensions detail page).
3. Overview lists the MCP servers Watchdog found and the file each came from. Click **Allow and run first check**; the first check starts right away. On failure: toast names the cause → **Fix…** → look for **Verified:** on the Overview row after recovery.

## Try it safely

See Watchdog catch a failure, fix it and verify the fix before you point it at your own servers:

- **Editor:** Command Palette → **MCP Watchdog: Try the Demo (Synthetic Servers)**, or **Try the demo** on an empty Overview.
- **Terminal:** `mcp-watchdog demo` (add `--json` for the machine document).

The demo creates a temporary project with two synthetic MCP servers bundled with Watchdog: `demo-notes` is healthy, and `demo-weather` has its API key left blank in the config. Watchdog runs its real `doctor` and `fix` against that project. It names the cause (`auth.missing`), supplies the key from the demo's own environment in memory without writing it to the config, and re-probes to verify the fix. Every result is labelled a simulation. The demo never reads or writes your MCP configs, home directory or keys, and uses no network. When it finishes, fails or is interrupted, it stops every server it started and deletes the temporary project.

## Install channels

| Channel                                                                                             | Who                                                      | How                                                                                                                 |
| --------------------------------------------------------------------------------------------------- | -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| **[Open VSX](https://open-vsx.org/extension/mcp-watchdog/mcp-watchdog)** (recommended)              | **Cursor, Windsurf, VSCodium, Trae**, most VS Code forks | [Install on Open VSX](https://open-vsx.org/extension/mcp-watchdog/mcp-watchdog) or Extensions search `MCP Watchdog` |
| **[VS Marketplace](https://marketplace.visualstudio.com/items?itemName=mcp-watchdog.mcp-watchdog)** | VS Code (Microsoft build)                                | Extensions search → `mcp-watchdog.mcp-watchdog`                                                                     |
| **[GitHub Releases](https://github.com/vaibhav11123/mcp-watchdog/releases)**                        | Airgapped / manual                                       | Download the `.vsix` → **Install from VSIX…**                                                                       |

CLI: `cursor --install-extension mcp-watchdog.mcp-watchdog`

## Editor

Watchdog opens its own connection to each approved server. The status bar shows **`Watchdog: healthy/total`**. Overview and the Servers tree show latency and a short failure snippet.

That result is Watchdog’s probe. It does not read the editor’s MCP client, so a green Watchdog row does not mean the editor’s own session is healthy.

When a check fails:

- **Failure toast (≤3):** **Fix…** / **Show Log** / **Mute 1h** — cause sentence in plain language.
- **Overview / commands:** **Accept**, **Remove**, **Retry probe**, **Reload Window**, and (in **Fix…** only when the host supports it) **Restart editor MCP**. Cursor often cannot restart host MCP — Watchdog will not fake that.

## Terminal companion (optional)

Unannounced CLI that checks the MCP servers of every major host from one terminal (same cause taxonomy; **host session stays Unknown**).

**There is no installed-extension shell command.** An Open VSX / Marketplace / VSIX install does **not** put `mcp-watchdog` on your `PATH`. Run the CLI from a **repo clone**, or install the packed tarball built from it (below):

```bash
git clone https://github.com/vaibhav11123/mcp-watchdog.git
cd mcp-watchdog
npm ci && npm run build
node bin/mcp-watchdog.mjs demo                          # safe walkthrough on synthetic servers
node bin/mcp-watchdog.mjs doctor                        # lists your servers, asks which to check
node bin/mcp-watchdog.mjs doctor --approve github,linear # non-interactive: check these (or all)
node bin/mcp-watchdog.mjs doctor --host cursor            # one host's config only
node bin/mcp-watchdog.mjs fix --approve linear           # plan only
node bin/mcp-watchdog.mjs fix --approve linear --yes     # backup + allowlisted apply + re-probe
node bin/mcp-watchdog.mjs restore --from .mcp-watchdog/backups/<file>
node bin/mcp-watchdog.mjs --help                         # every command; <command> --help for one
```

From the clone, invoke it via `node bin/mcp-watchdog.mjs …` (after `npm run build`).

- **Every host's config.** `doctor` reads Cursor (`~/.cursor/mcp.json`, `.cursor/mcp.json`), VS Code (user `mcp.json`, `.vscode/mcp.json`) and Copilot CLI (`~/.copilot/mcp-config.json`), Windsurf (`~/.codeium/windsurf/mcp_config.json`), Claude Code (`~/.claude.json` user and local scopes, `.mcp.json`), Claude Desktop (`claude_desktop_config.json`), Codex CLI (`~/.codex/config.toml`, and `.codex/config.toml` in a trusted project) and Gemini CLI (`~/.gemini/settings.json`, `.gemini/settings.json`). `--host auto` (the default) checks every host that has a config file; `--host <cursor|vscode|windsurf|claude-code|claude-desktop|codex|gemini>` checks one. Within a host the more specific file wins (local over project over user), and each server reports the file it came from (`servers[].origin`) and the definitions it overrode. A file that does not parse is a failing finding with its line number, and an entry the host itself refuses (a Claude Code `url` without `type`) is a failing finding with the fix instead of a probe. A name configured differently in two hosts is checked as `<name>@<host>`; `--approve` takes either form when it names one server. `fix` edits Claude Code's `.mcp.json`; for any other host it names the file to edit.
- **You approve what runs.** Checking a server starts its command or connects to its URL with your credentials, so Watchdog asks first. On a terminal it lists each server with what will run (secret values redacted, env and header names only). In scripts and agents, pass `--approve <name,...|all>` or set `MCP_WATCHDOG_APPROVE`; without it Watchdog starts nothing and exits 4 with the list. `fix` applies only with `--yes`.
- **Readable on a terminal, JSON for agents.** Text when stdout is a terminal; one JSON document (`mcp-watchdog/cli/v1`) when piped or with `--json`. Every result says what Watchdog checked, what it observed, what it inferred, what stays unknown (always including the host's own session), the next command, and whether that needs approval.
- **Exit codes:** `0` ok, `1` a check failed, `2` usage or input error, `3` Catalog Guard refused the upstream server, `4` approval needed. Full reference: [`docs/cli/contract.md`](docs/cli/contract.md).

### Investigate a session

`doctor` answers with Watchdog's own connection. To see what a host actually did with a stdio server, record the host's session and diagnose it:

```bash
# 1. In the host's MCP config, launch the server through the recorder:
node bin/mcp-watchdog.mjs record --log .mcp-watchdog/recordings/fs.jsonl -- \
  npx -y @modelcontextprotocol/server-filesystem /work/a /work/b

# 2. After the session: diagnose it, and write a portable report
node bin/mcp-watchdog.mjs investigate --log .mcp-watchdog/recordings/fs.jsonl \
  --config fs.session.json --report watchdog-report --profile share
node bin/mcp-watchdog.mjs report --check watchdog-report
```

- `record` forwards every byte unchanged and appends one `mcp-watchdog/wire-tap/v1` line per frame, stderr line and lifecycle event. Env var names are recorded, values never.
- `investigate` runs the effective-access diagnosis offline. The optional `--config` (per `--log`) names the agent and its declared policy. It exits 1 when a finding fails.
- `--report` writes `watchdog-report/`: one self-contained `index.html` with verdict, findings, trace replay and environment, plus `summary.json`, `findings.json`, `trace.json`, `environment.json`, `reproduction.md` and a `manifest.json` of sha256 digests.
  - `--profile local` (default) keeps full frames.
  - `share` labels home, workspace and temp paths and digests non-metadata frame bodies.
  - `public` also replaces hostnames, process ids and machine ids.
  - Credentials are scrubbed in every profile, and a report that still holds one is not written.
- `lab reproduce <id>` prints the commands that rerun a published demonstration (`harness`, `field-study`, `effective-access`, `mcp-001`…`mcp-004`).

Command Palette: **MCP Watchdog: Rate / review…** (GitHub star when signed in + in-IDE Marketplace details on VS Code, or one Open VSX page on Cursor). Does **not** auto-post store reviews. Ask-after-recovery is one-shot — **Not now** never nags again.

Never prints secret env values. Editor Overview remains the primary product surface.

### Install the terminal CLI

The CLI also builds as a standalone npm package, `mcp-watchdog`: Node 20 or newer, one bundled file, no install-time dependencies. CI installs the tarball offline on Linux and Windows and runs it with no clone and no dev dependencies. To build and run it from a clone:

```bash
npm ci
npm run pack:cli -- --pack-destination packages/cli   # writes packages/cli/mcp-watchdog-<version>.tgz
npx --package ./packages/cli/mcp-watchdog-<version>.tgz mcp-watchdog doctor   # one-off run
npm install -g ./packages/cli/mcp-watchdog-<version>.tgz                      # or put it on PATH
mcp-watchdog doctor
npm uninstall -g mcp-watchdog
```

Once the package is published to the npm registry, `npx mcp-watchdog doctor` will run it with no clone.

## Use with coding agents

MCP Watchdog ships an [Agent Skill](https://agentskills.io) in [`skills/mcp-watchdog/`](skills/mcp-watchdog/SKILL.md). With it, a coding agent checks your MCP servers with the terminal CLI, shows you what each check would start, and waits for your answer before it starts a server or applies a fix. It never approves on your behalf and never prints env or header values.

Copy the folder into the skills folder your agent reads:

| Agent             | Project           | Personal             |
| ----------------- | ----------------- | -------------------- |
| Cursor, Codex     | `.agents/skills/` | `~/.agents/skills/`  |
| Claude Code       | `.claude/skills/` | `~/.claude/skills/`  |
| VS Code (Copilot) | `.github/skills/` | `~/.copilot/skills/` |

```bash
mkdir -p .agents/skills && cp -R skills/mcp-watchdog .agents/skills/   # from a clone
```

The npm package carries the same folder, matched to its version, under `skills/mcp-watchdog/`.

Then ask the agent something like "why is my github MCP server failing?". It runs `mcp-watchdog doctor --json`, lists the configured servers for you to approve, checks the ones you name, explains each failure and its likely cause, and plans a fix that applies only after you say yes. The skill follows the [`mcp-watchdog/cli/v1` contract](docs/cli/contract.md), and a unit test keeps every command, option and exit code it names in step with the CLI.

## Demo

![MCP Watchdog demo — failure toast and recovery](./images/demo.gif)

Independent probe → cause sentence → Fix… → **Verified:** on Overview when recovery works.

## Where is the UI?

| Place                                    | What you see                                    |
| ---------------------------------------- | ----------------------------------------------- |
| **Extensions** → click **MCP Watchdog**  | Store **README** only — not the live dashboard. |
| **Activity bar** → **MCP Watchdog** icon | **Overview** + **Servers** — the real UI.       |

Walkthrough: **Help → Welcome → Get started with MCP Watchdog** (find servers → review once → read the result), or **MCP Watchdog: Review Servers and Run First Check**.

## Requirements

- **VS Code** / **Cursor** (`engines.vscode`: `^1.105.0`) and a **workspace folder**.
- MCP config in at least one of: `.vscode/mcp.json`, `.cursor/mcp.json`, `~/.cursor/mcp.json`, VS Code user `mcp.json`, Windsurf `mcp_config.json`, Claude Code `~/.claude.json`, Claude Desktop `claude_desktop_config.json` (layers merge; workspace overrides globals).

## Watchdog Cloud (preview — optional)

Cloud is **not** required for the editor product. Start with status bar + failure toast + **Verified:** in the editor.

If you self-host later: remote health checks, schema change alerts, and configuration policy checks with an audit trail (policy runs outside the MCP tool-call path). Opt-in via `mcpWatchdog.cloudBridge.enabled` and `cloudBridge.url` (names-only incidents; fail-soft). Default is off. Self-host notes: [packages/cloud/README.md](./packages/cloud/README.md).

## Screenshots

**Overview after Fix** — quiet **Verified: resolved** on a healthy row (recommend punchline):

![MCP Watchdog Overview showing Verified resolved](./images/screenshot-overview-verified.png)

**Status bar** — aggregate health (`Watchdog: healthy / total`) on the bottom right (distinct from the editor’s own MCP chip):

![MCP Watchdog status bar showing MCP healthy count](./images/screenshot-status-bar.png)

**Servers** view — per-server state and last ping latency in the MCP Watchdog activity bar sidebar:

![MCP Watchdog Servers tree with two healthy servers](./images/screenshot-servers-view.png)

### Example `mcp.json`

```json
{
  "servers": {
    "memory": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-memory"]
    },
    "remote": {
      "type": "http",
      "url": "http://localhost:3000/mcp",
      "headers": { "Authorization": "Bearer YOUR_TOKEN" }
    }
  }
}
```

**Create MCP config** (Overview or the Servers view) asks which file to create, writes an empty `{ "mcpServers": {} }` to `.cursor/mcp.json` or `{ "servers": {} }` to `.vscode/mcp.json`, and opens it so you add your own servers. Watchdog never adds a server for you.

**Security:** only configure servers you trust. This extension runs **`command`** (e.g. `npx`, `node`) and opens **HTTP(S)** URLs you specify. In VS Code **Restricted Mode** it does not read the folder's MCP config or start anything (`untrustedWorkspaces.supported: "limited"`); Overview explains why and links to **Manage Workspace Trust**. Trust the folder, then approve servers through Watchdog's own review.

Config strings expand **`${workspaceFolder}`**, **`${userHome}`**, and **`${env:NAME}`** (see below). A third transport is **SSE**: `type: "sse"` (or `url` plus `transport: "sse"`); prefer Streamable HTTP when the server supports it.

### Trust & consent

By default (**`mcpWatchdog.requireApproval`**: `true`), Watchdog **does not** spawn stdio processes or open HTTP connections until you approve. Approval happens in one review on **Overview**, with no pop-ups:

- **What it found:** each server with the command it starts or the URL it connects to, the config file it came from, and env/header **names** (values are never shown).
- **What approval allows:** how often Watchdog connects, that it sends MCP `initialize` and `ping`, and that it never calls a tool (unless you configured an auth probe).
- **What it cannot see:** your editor's own MCP session. A healthy Watchdog row means Watchdog's check answered; the editor can still differ.

**Allow and run first check** approves every listed server and starts the first check. **Choose servers…** approves a subset. **Not now** starts nothing; the status bar shows `$(shield) Watchdog: needs review` and the Servers rows read **Awaiting approval** until you come back. Approval is stored per workspace folder and survives reloads. Adding a server or changing a command, arg, or URL brings the review back with the new or changed servers marked. Set **`requireApproval`** to `false` on a trusted single-user machine to auto-connect like 0.1.x.

### Config lint

With **`mcpWatchdog.diagnostics.enabled`** (default `true`), Watchdog reports `mcp.json` structure issues in the **Problems** panel: invalid JSON, a missing `servers` / `mcpServers` root, and entries that have neither `command` nor `url`.

### Variable expansion

In config strings (and nested arrays/objects), Watchdog expands:

- **`${workspaceFolder}`** — that layer’s workspace folder (first folder for global layers)
- **`${userHome}`** — the OS home directory
- **`${env:NAME}`** — environment variable; if unset, the literal `${env:NAME}` is left in place

**`${input:…}`** is not expanded (needs interactive UI). Env and header **values** are never logged or rendered in the UI.

### Failure context and auth

Failed or degraded servers show a short recent-log snippet on the **Servers** tooltip, **Overview**, and status-bar tooltip. HTTP **401** / Unauthorized surfaces as **`Auth required (HTTP 401)`** and stays in `failed` or `degraded` — Watchdog does not add a separate auth state or complete OAuth for you.

### Overview sparklines

The **Overview** webview draws a small latency sparkline from the last ~40 healthy ping samples per server, next to the server name.

### Incident timeline

Watchdog keeps an in-memory ring of the last ~200 state transitions (not written to disk until you export). Use **MCP Watchdog: Export Incident Timeline (Markdown)** to save that buffer as a Markdown file.

## Commands

- **MCP Watchdog: Show Server Status** — Quick pick with per-server state.
- **MCP Watchdog: Accept Failure** / **Unaccept Failure** — Drop or restore a failed server on the status-bar chip.
- **MCP Watchdog: Fix Failure…** — Guided remediation QuickPick.
- **MCP Watchdog: Remove Server** — Delete the key from the owning mcp.json (or Disable monitoring).
- **MCP Watchdog: Review Servers and Run First Check** — Open the review on Overview (or the next setup step: trust the folder, open a folder, add MCP config).
- **MCP Watchdog: Review Trusted Servers** — Change the approved subset or revoke trust.
- **MCP Watchdog: Try the Demo (Synthetic Servers)** — Run `mcp-watchdog demo` from the bundled CLI and show its result in the **MCP Watchdog Demo** output channel: a diagnosis, a fix and its verification on synthetic servers in a temporary directory. Touches nothing of yours.
- **MCP Watchdog: Enable Catalog Guard (Opt-in)…** — Inspect exact config diff, save `.mcp-watchdog/backups/` snapshot, and wrap a `stdio` server through Watchdog's generation-fenced `CatalogGuardBridge` (`stdio` only; HTTP/SSE entries remain unsupported in v1).
- **MCP Watchdog: Disable Catalog Guard & Restore…** — Remove the guard from the entry in place, or restore the original `mcp.json` from `.mcp-watchdog/backups/` when nothing else in the file changed since. A running investigation keeps recording.
- **MCP Watchdog: Investigate Server…** — With `investigation.enabled` on, preview the `mcp.json` diff, save a backup, and route one `stdio` server through the passive recorder (`record --log-dir`, one log per launch). Restart the server in your host and reproduce the problem. Watchdog's own health checks keep talking to the real server, so only the host's sessions are recorded.
- **MCP Watchdog: Stop Investigation & Open Report** — Restore the entry in place (other edits to the file are kept), diagnose every launch recorded since the start, and open the `watchdog-report/` in an editor tab, with Reveal Folder and Open in Browser.
- **Investigations and Catalog Guard compose**: the recorder is always outermost (`host → record → guard → server`), so the recording shows exactly what the host sent and received with Catalog Guard in place, and the report marks the session as recorded through Catalog Guard. Enable them in either order; stopping the investigation keeps the guard, and disabling the guard keeps the recording. Watchdog's own health checks probe the server directly, past both layers. A wrapper order Watchdog does not recognise is left untouched, with the reason shown.
- **MCP Watchdog: Retry All Probes** / **Retry Probe…**
- **MCP Watchdog: Open Servers View** — Focus the **Servers** tree.
- **MCP Watchdog: Open MCP Config** — Open or create `.cursor/mcp.json` / `.vscode/mcp.json`.
- **MCP Watchdog: Export Incident Timeline (Markdown)** — Save the in-memory incident ring (~200 transitions) as Markdown.

## Settings (`mcpWatchdog.*`)

| Setting                       | Default                    | Description                                                                                                                                                                                                      |
| ----------------------------- | -------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pingIntervalMs`              | `30000`                    | Ping cadence (ms).                                                                                                                                                                                               |
| `maxRetries`                  | `5`                        | Max reconnect attempts before marking failed.                                                                                                                                                                    |
| `initialBackoffMs`            | `1000`                     | First backoff after failure (ms).                                                                                                                                                                                |
| `backoffMultiplier`           | `1.5`                      | Backoff multiplier.                                                                                                                                                                                              |
| `maxBackoffMs`                | `30000`                    | Backoff cap (ms).                                                                                                                                                                                                |
| `requireApproval`             | `true`                     | Prompt before connecting to configured MCP servers.                                                                                                                                                              |
| `probeMode`                   | `interval`                 | `interval` = connect/ping/close each cycle; `persistent` = long-lived client (0.1.x behavior).                                                                                                                   |
| `perServer`                   | `{}`                       | Per-server `probeMode`, `pingIntervalMs`, `enabled` overrides.                                                                                                                                                   |
| `pingTimeoutMs`               | `5000`                     | Ping/probe timeout (ms).                                                                                                                                                                                         |
| `notify`                      | `failures`                 | Toasts: `failures` (default), `all` (+ recovery), `none`.                                                                                                                                                        |
| `degradedAlertDelayMs`        | `60000`                    | Wait before warning toast on sustained degraded state.                                                                                                                                                           |
| `diagnostics.enabled`         | `true`                     | mcp.json structure lint in the Problems panel.                                                                                                                                                                   |
| `checkEmptyTools`             | `false`                    | After ping, `tools/list` → show tool count (advisory).                                                                                                                                                           |
| `detectToolDrift`             | `false`                    | Fingerprint tool names; info toast when the set changes (advisory).                                                                                                                                              |
| `passiveHttpProbe`            | `false`                    | HTTP interval: HEAD/GET before MCP; reachable-but-MCP-fail → degraded advisory.                                                                                                                                  |
| `reviewAfterRecoveries`       | `3`                        | After N recoveries, ask **once** to Rate Watchdog (GitHub star when signed in + one store hop). **Not now** forever suppresses. `0` = off interruptive ask. Does **not** auto-post Marketplace/Open VSX reviews. |
| `enableReviewAskPreview`      | `false`                    | QA only: Preview review ask command.                                                                                                                                                                             |
| `cloudBridge.enabled`         | `false`                    | Opt-in: POST names-only incidents to self-hosted Watchdog Cloud.                                                                                                                                                 |
| `cloudBridge.url`             | `""`                       | Cloud base URL (e.g. `http://127.0.0.1:8787`).                                                                                                                                                                   |
| `telemetry.enabled`           | `true`                     | Anonymous product usage via PostHog (allowlisted events). Also requires the editor’s telemetry setting.                                                                                                          |
| `catalogGuard.enabledServers` | `[]`                       | Opt-in `stdio` server names wrapped via Watchdog Catalog Guard (managed via Enable/Disable Catalog Guard commands with `.mcp-watchdog/backups/` rollback).                                                       |
| `investigation.enabled`       | `false`                    | Opt-in: allow **Investigate Server…** to route one `stdio` server through the passive recorder (with an `mcp.json` backup).                                                                                      |
| `investigation.recordingsDir` | `.mcp-watchdog/recordings` | Where investigations write per-launch recordings and reports, relative to the first workspace folder. Env var values are never recorded.                                                                         |
| `perServer.*.authProbe`       | unset                      | Optional post-ping `tools/call` to verify credentials (may have side effects).                                                                                                                                   |

### Opt-in advisories

These never force a server into `failed` on their own:

- **`checkEmptyTools`** — after a successful ping, call `tools/list` and show a tool count on Overview / tree.
- **`detectToolDrift`** — fingerprint sorted tool **names**; when the set changes, show an info toast via `toolDriftNote` (kept out of `lastError` so healthy servers do not look failed).
- **`passiveHttpProbe`** — for HTTP servers in interval mode, HEAD/GET the URL before a full MCP connect; if the endpoint answers but MCP fails, mark **degraded** with an advisory message.

### Alerts

The **failure toast** stays at **≤3 actions:** **Fix…**, **Show Log**, **Mute 1h**. Other actions (**Accept**, **Remove**, **Retry probe**, **Reload Window**, **Quit Cursor**, and **Restart editor MCP** when `workbench.mcp.*` exists) live on Overview / commands / the Fix Quick Pick — not piled onto the toast. Accept quiets the chip without marking the server healthy; Mute only silences toasts for 1h. Retry probe only restarts Watchdog’s check. Set `mcpWatchdog.notify` to `all` to also get recovery toasts. Repeated failures within 10 minutes collapse into a single **flapping** warning.

### Auth probe (opt-in)

Per-server `mcpWatchdog.perServer.<name>.authProbe` can call one MCP tool after a successful ping to verify credentials. **Default: unset (read-only).** May have side effects or cost — enable only when you understand the tool.

### Probe modes

| Mode                   | Behavior                                                                             | When to use                                                                |
| ---------------------- | ------------------------------------------------------------------------------------ | -------------------------------------------------------------------------- |
| **interval** (default) | Each cycle connects, pings, then closes — no duplicate stdio process between checks. | Most servers; avoids leaving extra `npx` children running.                 |
| **persistent**         | Keeps one MCP client open and pings on an interval.                                  | Stateful servers that lose session state on disconnect (use deliberately). |

Settings changes apply within ~1s without reloading the window; **`mcp.json`** edits reload monitors via the file watcher.

## Privacy & data

- **Product telemetry (PostHog)** is **on by default** (`mcpWatchdog.telemetry.enabled`). Anonymous allowlisted events (activation, triage, commands) use a random install id — never env/header **values**, secrets, workspace paths, or raw error text. Setting is in Settings (search “telemetry”); also blocked when the **editor’s telemetry** setting is off. Dictionary: [`telemetry.json`](telemetry.json).
- Watchdog monitors servers from **merged mcp.json layers**. Cursor may list additional editor/plugin MCPs that are not in those files; the status-bar `N/M` is healthy/total of Watchdog’s set.
- Separate from telemetry: traffic to **your configured** MCP servers only (stdio / HTTP as in `mcp.json`).
- Opt-in **Cloud bridge** (`cloudBridge.enabled`, default off) posts **names-only** incidents to your self-hosted Cloud (fail-soft if unreachable).
- Do **not** commit secrets inside `mcp.json` in shared repos; use environment variables or secret stores appropriate to your team.

## Known limitations

- Reads workspace **`.vscode/mcp.json`** / **`.cursor/mcp.json`** from **all** multi-root folders (later folders override same server names), plus globals **`~/.cursor/mcp.json`**, VS Code user **`mcp.json`**, Windsurf **`mcp_config.json`**, Claude Code **`~/.claude.json`**, and Claude Desktop **`claude_desktop_config.json`**. Global `${workspaceFolder}` expands using the **first** folder only.
- **Independent of the editor’s MCP UI**: native MCP may show different state until the next Watchdog ping.
- **HTTP transport** may combine SDK-level reconnection with Watchdog-level retries. **SSE** is supported via SDK `SSEClientTransport` but is deprecated upstream — prefer Streamable HTTP when possible.
- **Malformed `mcp.json`**: invalid JSON shows an error notification; fix the file and save.
- Tool-drift fingerprints are **name-only** (no schema hash); passive HTTP is a light HEAD/GET, not a substitute for MCP health.

## Troubleshooting

| Symptom                                   | What to check                                                                                                                                                                             |
| ----------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Servers** view is empty                 | Open a **folder** (not just a file). Add **`.cursor/mcp.json`** (Cursor) or **`.vscode/mcp.json`** (VS Code). Use the **activity bar** MCP Watchdog icon, not the Extensions detail page. |
| No **MCP Watchdog** in Output / no status | Folder open? MCP config present? Try **Developer: Show Running Extensions** → **MCP Watchdog** activated.                                                                                 |
| **No servers** / **0/n**                  | `servers` key missing or empty; path is wrong root in multi-root.                                                                                                                         |
| **Connecting** forever                    | `npx`/network blocked; stdio command wrong; HTTP URL/firewall.                                                                                                                            |
| `Ping failed: Not connected` then retry   | Expected after killing a server or a network blip; Watchdog retries its own probe within your backoff settings.                                                                           |
| Problems on `mcp.json`                    | Confirm `mcpWatchdog.diagnostics.enabled` is on. Fix invalid JSON, a missing `servers`/`mcpServers` root, or an entry with neither `command` nor `url`.                                   |
| **Auth required (HTTP 401)**              | Token or header on that HTTP/SSE server is missing or expired. Watchdog does not complete OAuth.                                                                                          |
| Status bar **`Watchdog: needs review`**   | Click the status bar (or **MCP Watchdog: Review Servers and Run First Check**) and approve the servers you want monitored.                                                                |

See **Screenshots** above for the Marketplace / README visuals.

## Reliability reproductions (engineering)

Standalone packs under [`reproductions/`](./reproductions/) isolate barrier-controlled MCP catalog & lifecycle races using independent wire/state ledgers and direct zero-spend model-facing payload capture (`ModelCaptureServer` across `POST /v1/responses`, `POST /v1/messages`, and Gemini `streamGenerateContent`):

- [`MCP-001`](./reproductions/MCP-001/): Experimental-control harness (`stale-host`, `refreshing-host`, `broken-overwrite-host`) + schedule replay.
- [`MCP-002`](./reproductions/MCP-002/): Pinned Codex `0.153.4` and `0.174.0 --enable mcp_tool_list_changed` under ack-proven Scenario B with a shared-truth fixture oracle; thread-scoped `mcpServerStatus/list` converges on both pins (3/3 seeds each). Earlier per-process `0.153.4` runs are preserved with explanation under [`reports/raw/superseded/`](./reports/raw/superseded/). One-command reproduction: `bash reproductions/MCP-002/reproduce.sh`.
- [`MCP-003`](./reproductions/MCP-003/): Real CLI model-facing differential (`Codex 0.174.0` default vs `--enable` across B/C/D/E, `Claude Code 2.1.337` Scenarios B & E FAIL 3/3 vs idle C/D/`mid_tool_use` PASS, `Gemini CLI 0.72.0` B/C/D/E PASS), 4-way verified `CatalogGuardBridge` mitigation + live `tools/call gamma` round-trips across all 3 real CLIs, six modeled `@modelcontextprotocol/sdk` `1.32.2` stdio race schedules (`--all-classes-stdio`: B–G), and a 30-campaign × 400-exec deterministic harness bake-off over frozen `known` (`2`) vs `heldOut` (`4`) corpora (`@modelcontextprotocol/conformance@0.1.16` reported separately as a complementary spec check).
- [`MCP-004`](./reproductions/MCP-004/): Codex `0.174.0 --enable mcp_tool_list_changed` — when the thread's startup prewarm fails its model connection while the prewarm-owned `tools/list` is in flight, the thread-scoped status catalog and the next turn's model request stay at the startup snapshot (5/5 seeds, 5/5 replays on each surface; also 5/5 with no overlapping change). Controls with the prewarm held open or failed after convergence converge 10/10. Loopback prewarm gate, zero spend. One-command reproduction: `bash reproductions/MCP-004/reproduce.sh`.

Run offline pack: `bash reproductions/MCP-003/reproduce.sh`. Run live multi-client model-facing differential: `npm run reliability-bench -- --differential`.

**Effective access investigation.** [`reports/effective-access/console/index.html`](./reports/effective-access/console/index.html) is a standalone page, generated from the committed evidence, showing that the same filesystem server and directories, run from a folder containing both, gave Gemini CLI the sibling's private file while Claude Code and Codex CLI were denied. The split follows the protocol era each host negotiates: a 2025-era client's Roots replace the configured directories, as the server's README documents, and 2026-07-28 has no roots request. Against server-filesystem 1.0.0, which speaks only the 2025 protocol, Claude Code's working directory replaces them too. It opens on the finding, the methodological caveat and the three host outcomes, with MCP Watchdog's detection result: 80/80 known policy violations detected, 25 in real host CLI sessions and 55 in reference or SDK fixture runs, with 0 false violations across 2,700 conformant observations. Then come a guided trace replay of a matched Gemini CLI pair (the same sessions without and with `--confine-roots`) with an evidence inspector and per-event links, the protocol mechanism, native delegation, the live-model result with every monitored run, Watchdog's diagnostic with its accuracy beside its coverage, independent reproduction and exact Reproduce steps with downloads. Every table behind the figures sits in collapsed appendices. Regenerate with `npx tsx scripts/ea-p1-console.ts --write`; check with `npx tsx scripts/ea-p1-console.ts`. An independent rerun of the Reproduce steps on a fresh VM agrees with all 212 published cells ([`r2/REPRODUCTION.md`](./reports/effective-access/r2/REPRODUCTION.md)).

[![Terminal recording: three hosts on one filesystem server, Gemini CLI reads the sibling's file, Watchdog flags it, --confine-roots closes it](./reports/effective-access/p2/terminal-recording.gif)](./reports/effective-access/p2/terminal-recording.webm)

_60 s live run: Claude Code and Codex CLI are denied the sibling's private file, Gemini CLI reads it, Watchdog's diagnosis flags the read from the wire trace, and a `--confine-roots` rerun closes it. [Full-quality WebM](./reports/effective-access/p2/terminal-recording.webm) · [tape](./reports/effective-access/p2/terminal-recording.tape) · re-run each step with `npm run ea:p2`._

## Detection harness: full output

[`packages/detection-harness`](./packages/detection-harness/) runs Watchdog's own probes over a labelled corpus of MCP servers and prints a detection rate and a false-positive rate with the counts behind them. The corpus ships with the repo, the run needs no credentials and no other client installed, and the two upstream reproductions are its catalog seeds.

```bash
npm install
npm run harness
```

Measured on Ubuntu 24.04 / Node 22.24.0 with the shipped corpus (the recording is [harness-demo.mp4](./docs/media/harness-demo.mp4), 56 s):

```text
MCP Watchdog detection harness
corpus: packages/detection-harness/corpus/manifest.json
entries: 31 (12 healthy, 19 faulty) · probe pack: availability + catalog-consistency

  clean          healthy-echo                  healthy                         healthy, 2 tool(s)
  clean          healthy-slow                  healthy                         healthy, 1 tool(s)
  clean          healthy-empty-tools           healthy                         healthy, 0 tool(s)
  clean          healthy-large-catalog         healthy                         healthy, 120 tool(s)
  clean          healthy-reorder               healthy                         healthy, 3 tool(s)
  clean          healthy-noisy-stderr          healthy                         healthy, 1 tool(s)
  clean          healthy-stable-catalog        healthy                         served catalog matches truth [alpha, beta]
  clean          healthy-very-slow             healthy                         healthy, 1 tool(s)
  clean          healthy-unicode               healthy                         healthy, 2 tool(s)
  clean          healthy-paginated             healthy                         healthy, 1 tool(s)
  clean          healthy-big-schemas           healthy                         healthy, 30 tool(s)
  clean          healthy-minimal               healthy                         healthy, 1 tool(s)
  detected       faulty-spawn-enoent           faulty:spawn.enoent             degraded (spawn.enoent)
  detected       faulty-spawn-exit             faulty:spawn.closed             degraded (spawn.closed)
  detected       faulty-transport-hang         faulty:transport.timeout        failed (transport.timeout)
  detected       faulty-auth-missing           faulty:auth.missing             degraded (auth.missing)
  detected       faulty-discovery-error        faulty:discovery.failed         degraded (discovery.failed)
  detected       faulty-protocol-incompatible  faulty:protocol.incompatible    degraded (protocol.incompatible)
  detected       seed-mcp-002-stale-overwrite  faulty:catalog.stale_overwrite  served [alpha, beta] but truth is [alpha, beta, gamma]
  detected       seed-mcp-004-aborted-refresh  faulty:catalog.aborted_refresh  served [alpha, beta] but truth is [alpha, beta, delta]
  detected       faulty-auth-expired           faulty:auth.expired             degraded (auth.expired)
  detected       faulty-slow-beyond-timeout    faulty:transport.timeout        failed (transport.timeout)
  detected       faulty-garbage-stdout         faulty:protocol.incompatible    failed (transport.timeout)
  detected       faulty-initialize-error       faulty:protocol.incompatible    degraded (protocol.incompatible)
  detected       faulty-exit-after-initialize  faulty:spawn.closed             degraded (spawn.closed)
  detected       faulty-auth-rejected          faulty:auth.rejected            degraded (auth.rejected)
  detected       faulty-oauth-needed           faulty:auth.oauth_needed        degraded (auth.oauth_needed)
  detected       faulty-hang-after-initialize  faulty:transport.timeout        degraded (transport.timeout)
  detected       faulty-close-stdin            faulty:spawn.closed             degraded (spawn.closed)
  detected       faulty-http-refused           faulty:transport.http           degraded (transport.http)
  detected       faulty-sse-refused            faulty:transport.http           degraded (transport.http)

detection rate       19/19  100.0%   (flagged faulty / faulty)
false-positive rate  0/12  0.0%   (flagged healthy / healthy)
class accuracy       18/19  94.7%   (watchdog causeId matched the labelled class)

missed          none
false positives none

one entry is 5.3% of a rate at this corpus size: read the counts, not just the percentages.

gate: PASS (no healthy entry flagged; detection 100.0% ≥ 0.0%)
```

- **Detection rate** counts faulty entries the probe flagged (19/19). **False-positive rate** counts healthy entries it flagged (0/12). **Class accuracy** is separate: how often the watchdog's `causeId` matched the labelled failure class (18/19). The one miss is `faulty-garbage-stdout`, which writes human text to stdout: the client only sees silence, so the probe names a timeout. It stays in the corpus as a known miss rather than being relabelled.
- **Seed entries.** `seed-mcp-002-stale-overwrite` and `seed-mcp-004-aborted-refresh` replay the two upstream scenarios against the barrier fixture that produced the original evidence, with the server's own `catalog.json` as an oracle the watchdog does not control. They do not run Codex or Claude Code; see [`reproductions/`](./reproductions/) for those pins.
- **Extend it.** Add an entry to [`corpus/manifest.json`](./packages/detection-harness/corpus/manifest.json) and, for a server, a fixture under `corpus/servers/`. The loader rejects a bad entry by id.
- **Gate it.** `npm run harness` exits non-zero on any false positive, or below `--min-detection`. `--json` emits the same measurement machine-readably.

## Engineering walkthrough

For how probes, evidence, abstention, Catalog Guard, and E2E validation actually work (not store copy): **[WALKTHROUGH.md](./WALKTHROUGH.md)** · **[ARCHITECTURE.md](./ARCHITECTURE.md)** · [`docs/engineering/EVIDENCE.md`](./docs/engineering/EVIDENCE.md) · [`docs/engineering/SUPPORT-MATRIX.md`](./docs/engineering/SUPPORT-MATRIX.md) · [`docs/validation/E2E-JOURNEYS.md`](./docs/validation/E2E-JOURNEYS.md). Run `npm run verify-walkthrough`.

## Maintainers

Build, F5, ship checklist, and private ops links: **[CONTRIBUTING.md](./CONTRIBUTING.md)**. Changelog: [CHANGELOG.md](./CHANGELOG.md). Cloud self-host: [packages/cloud/README.md](./packages/cloud/README.md).

## License

MIT — see [LICENSE](./LICENSE).

Security: see [SECURITY.md](./SECURITY.md).
