# ADR 0005 — Generated capability manifest

## Status

Accepted (2026-12-27)

## Context

Watchdog reaches people through several surfaces: the VS Code / Open VSX extension, the CLI from a source checkout, the npm CLI package, and later an Agent Skill and an MCP adapter. Listings, install links, the README and agents all need one answer to "what can this install do?". A hand-kept feature list drifts from the artifacts; a hand-set "available" flag can say a feature ships when the VSIX does not contain it.

## Decision

One schema, `mcp-watchdog/capabilities/v1`, in `packages/core/src/capabilities/` (vscode-free, no research imports). Each capability has an id, a customer-facing name and one-line description, the surfaces it is meant for (`extension`, `cli`, `agent-skill`, `mcp-adapter`), and a status in each environment (`vscode-extension`, `source-checkout`, `npm-cli`, `agent-skill`, `mcp-adapter`): `available`, `opt-in`, `experimental`, `research-only` or `unsupported`, with the evidence that decided it and a reason for anything other than `available`.

The catalog (`catalog.ts`) holds only identities and checks. Statuses are derived (`derive.ts`) from facts `scripts/capabilities.ts` collects:

| Check            | Fact                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `vscode-command` | contributed in `package.json` and passed to `registerCommand` in the bundled `dist/extension.js`                                                                                                                                                                                                                                                                                                                                                             |
| `vscode-setting` | contributed and read by the bundle; a default that is off (false, empty) makes it `opt-in`; an `experimental` or `preview` tag makes it `experimental`                                                                                                                                                                                                                                                                                                       |
| `bundle-module`  | the source file is an esbuild metafile input of the shipped bundle, rebuilt in memory with the exact options of the `build:ext` / `build:cli` scripts; the extension also counts `dist/cli.js` when the VSIX ships it, since the extension runs that bundle for investigations                                                                                                                                                                               |
| `cli-command`    | the freshly bundled CLI's `--help` lists it                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `source-entry`   | a runnable entry in shared product source with no product command: `experimental` in a source checkout                                                                                                                                                                                                                                                                                                                                                       |
| `research`       | lives under `packages/reliability-bench` or `packages/detection-harness`: `research-only` in a source checkout                                                                                                                                                                                                                                                                                                                                               |
| environments     | VSIX file list from `vsce ls` (pinned version, `--no-dependencies`; `.vscodeignore` excludes `node_modules`, so the list matches what `vsce package` ships); the npm package staged into a temp dir by `scripts/pack-cli.mjs`, then `npm pack --dry-run --json` of it and `--help` from its packed bin (the npm environment reads its CLI commands and bundle inputs from that package, not from the checkout); `skills/mcp-watchdog/SKILL.md`; `src/agent/` |

Contradictions fail generation: a contributed command the bundle never registers, an extension `main` missing from the VSIX, an npm `bin` missing from the pack, research code in a shipped bundle, a catalog path that does not exist, or a present surface no capability covers.

The result is committed as `packages/core/src/capabilities/capabilities.json`. `npm run capabilities` writes it. `npm run capabilities:check` (CI lint job, after the build, re-listing the VSIX with vsce) and `test/unit/capabilities/committed.test.ts` (every unit leg, offline, reusing the committed VSIX list) fail when it is stale. Committed plus check was chosen over generating at build time so that a status change is visible in review and the file can be read without building.

`runCapabilitiesCommand(argv)` in `command.ts` renders the committed manifest as text or `--json`, optionally for one `--environment`; it is what `mcp-watchdog capabilities` calls.

## Consequences

- A change that adds, removes or gates a command, setting or CLI command changes the manifest, and CI asks for `npm run build && npm run capabilities` in the same PR.
- Distribution metadata (listings, registry entries, install links) is generated from this manifest and claims only what it marks `available` or `opt-in`. `scripts/distribution.ts` writes `distribution/`: a channel gets files only when the environments and capabilities it requires are present, and otherwise is recorded in `distribution/channels.json` as `not-ready` with what it waits for. The MCP Registry entry requires both the MCP adapter and the npm package, so no registry metadata exists without an installable server.
- The CLI-help parser reads usage lines; once the CLI has a command registry, the `cli-command` check should read the registry instead.
- The Agent Skill and MCP adapter surfaces report `unsupported` until their artifacts exist; when one appears, its slice adds the checks for it (generation fails until it does).
