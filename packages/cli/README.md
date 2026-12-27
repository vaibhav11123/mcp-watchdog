# mcp-watchdog (terminal CLI)

Doctor for MCP server configs. `mcp-watchdog` opens its own connection to every configured
MCP server, reports which ones respond, names the cause of each failure and offers a fix. It
uses the same cause taxonomy as the [MCP Watchdog](https://github.com/vaibhav11123/mcp-watchdog)
editor extension and never prints env or header values.

## Run

```bash
mcp-watchdog --help
mcp-watchdog doctor                 # probe every server in ~/.claude.json and ./.mcp.json
mcp-watchdog fix                    # plan only
mcp-watchdog fix --yes              # backup + allowlisted apply + re-probe
mcp-watchdog restore --from .mcp-watchdog/backups/<file>
mcp-watchdog guard -- <cmd> [args]  # Catalog Guard stdio proxy
```

Output is JSON (`--full` pretty-prints it). `doctor` exits 0 when every server responds and 1
when one fails or no config is found.

## Requirements

Node.js 20 or newer. The package has no install-time dependencies: the MCP SDK is bundled into
`dist/cli.js`.

## License

MIT
