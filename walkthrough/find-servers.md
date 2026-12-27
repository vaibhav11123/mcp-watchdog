## Where Watchdog looks for MCP servers

Watchdog reads the config files your editors already use. Workspace files win over global ones when a server name appears twice.

**In this folder**

- `.cursor/mcp.json` (Cursor)
- `.vscode/mcp.json` (VS Code)

**In your home folder**

- `~/.cursor/mcp.json` (Cursor)
- VS Code user `mcp.json`
- `~/.codeium/windsurf/mcp_config.json` (Windsurf)
- `~/.claude.json` (Claude Code)
- `claude_desktop_config.json` (Claude Desktop)

Reading a file starts nothing. Watchdog lists what it found in the **Overview** and waits for your review.
