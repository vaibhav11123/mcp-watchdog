## What you approve

The review in **Overview** shows, for each server:

- the command Watchdog would start, or the URL it would open (URL queries and credentials hidden)
- the names of the env vars or headers it passes; values are never shown
- the file the server came from, and whether it is new or changed since your last approval

**If you allow**, Watchdog starts those commands and opens those URLs as your editor would. Every 30 seconds by default it connects, sends MCP `initialize` and `ping`, then disconnects. It never calls a tool unless you set an auth probe for a server.

**What Watchdog cannot see:** your editor's own MCP session. Healthy means Watchdog's check answered; the editor can still differ.

**Choose servers…** lets you approve only some of them. **Not now** keeps everything stopped.

Approval is saved for this folder. If the server list changes (a server is added or removed, or a command, argument or URL changes), Watchdog pauses its checks and asks you to review again.
