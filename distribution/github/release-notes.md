## MCP Watchdog {{version}}

Install from [Open VSX](https://open-vsx.org/extension/mcp-watchdog/mcp-watchdog) or the [VS Marketplace](https://marketplace.visualstudio.com/items?itemName=mcp-watchdog.mcp-watchdog), or download `mcp-watchdog-v{{version}}.vsix` below and run **Extensions: Install from VSIX…**.

### In the extension

- **Server health checks.** Opens Watchdog's own connection to each approved MCP server and reports whether it is healthy, degraded or failed.
- **Approval before connecting.** Launches no server command and contacts no server URL until you approve that server.
- **Finds your MCP configs.** Reads MCP server configs from Cursor, VS Code, Windsurf, Claude Code and Claude Desktop, at workspace and user level.
- **Failure cause and guided fix.** Names the likely cause of a failure in plain language and offers a fix that backs up your config first.
- **Verified recovery.** After a fix, checks the server again and reports whether recovery actually worked.
- **Config problems in the Problems panel.** Flags invalid JSON, a missing servers block, or an entry with neither a command nor a URL in your MCP config.
- **Incident timeline export.** Saves the recent health changes of your servers as a Markdown timeline.
- **Tool count check.** After a successful check, lists the server’s tools and shows how many it offers. Off until you turn on `mcpWatchdog.checkEmptyTools`.
- **Tool list change alerts.** Tells you when the set of tool names a server offers changes. Off until you turn on `mcpWatchdog.detectToolDrift`.
- **HTTP reachability pre-check.** Before a full MCP check of an HTTP server, tests whether its URL answers at all, to separate network problems from MCP problems. Off until you turn on `mcpWatchdog.passiveHttpProbe`.
- **Credential check.** Calls one tool you choose after each successful check, to confirm the server’s credentials still work. Off until you turn on `mcpWatchdog.perServer.<server>.authProbe`.
- **Catalog Guard.** Routes a stdio server through Watchdog so an out-of-date tool list cannot replace a newer one. Off until you turn on `mcpWatchdog.catalogGuard.enabledServers`.
- **Self-hosted Watchdog Cloud.** Sends server names and health changes, never secrets, to a Watchdog Cloud you host yourself. Off until you turn on `mcpWatchdog.cloudBridge.enabled`.
- **Session recording.** Records the MCP messages between an agent and one stdio server, keeping secret values out of the log. Off until you turn on `mcpWatchdog.investigation.enabled`.
- **Effective access check.** From a recorded session, works out which files an agent could actually reach through a filesystem server, compared with what was configured. Off until you turn on `mcpWatchdog.investigation.enabled`.
- **Shareable evidence report.** Writes a self-contained report folder with findings, the recorded trace and file digests, redacted for sharing. Off until you turn on `mcpWatchdog.investigation.enabled`.

### In the terminal (from a source checkout)

- **Server health checks.** Opens Watchdog's own connection to each approved MCP server and reports whether it is healthy, degraded or failed.
- **Failure cause and guided fix.** Names the likely cause of a failure in plain language and offers a fix that backs up your config first.
- **Verified recovery.** After a fix, checks the server again and reports whether recovery actually worked.
- **Catalog Guard.** Routes a stdio server through Watchdog so an out-of-date tool list cannot replace a newer one.
- **Session recording.** Records the MCP messages between an agent and one stdio server, keeping secret values out of the log.
- **Effective access check.** From a recorded session, works out which files an agent could actually reach through a filesystem server, compared with what was configured.
- **Shareable evidence report.** Writes a self-contained report folder with findings, the recorded trace and file digests, redacted for sharing.

### Changes

{{changelog}}

Full changelog: https://github.com/vaibhav11123/mcp-watchdog/blob/v{{version}}/CHANGELOG.md
