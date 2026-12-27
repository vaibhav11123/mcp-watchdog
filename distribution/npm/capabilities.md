## What the mcp-watchdog CLI does

- **Server health checks.** Opens Watchdog's own connection to each approved MCP server and reports whether it is healthy, degraded or failed.
- **Failure cause and guided fix.** Names the likely cause of a failure in plain language and offers a fix that backs up your config first.
- **Verified recovery.** After a fix, checks the server again and reports whether recovery actually worked.
- **Catalog Guard.** Routes a stdio server through Watchdog so an out-of-date tool list cannot replace a newer one.
- **Session recording.** Records the MCP messages between an agent and one stdio server, keeping secret values out of the log.
- **Effective access check.** From a recorded session, works out which files an agent could actually reach through a filesystem server, compared with what was configured.
- **Shareable evidence report.** Writes a self-contained report folder with findings, the recorded trace and file digests, redacted for sharing.
