import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { parseFlags } from '../flags';
import { MCP_LIMITS, createMcpAdapter } from '../mcpAdapter';
import type { CliCommand, CommandContext, CommandResult } from './types';

const USAGE = `Usage: $0 mcp [--cwd <dir>]

Runs Watchdog as an MCP server on stdio, for clients that take MCP servers
rather than shell commands. Put it in a client's MCP config; stdout is the MCP
channel. It reads and starts nothing until a tool is called.

Tools
  list_servers  The servers in the Claude Code configs (~/.claude.json, then
                <cwd>/.mcp.json): command or URL, env and header names, source
                file. Reads config only.
  doctor        Checks the servers named in its approve argument, exactly as
                $0 doctor --approve does. Without approve it starts nothing
                and lists what it would start.

Approval only comes from each doctor call: MCP_WATCHDOG_APPROVE is ignored here.
The adapter never edits config. Results are mcp-watchdog/cli/v1 JSON, at most
${MCP_LIMITS.resultChars.toLocaleString('en-US')} characters per call, paged with cursor and limit.

Options
  --cwd <dir>  Project whose .mcp.json to read (default: the directory the
               client starts the server in)
`;

async function runMcp(ctx: CommandContext): Promise<CommandResult> {
  parseFlags(ctx.argv, {}, 'mcp');
  const server = createMcpAdapter({
    cwd: ctx.cwd,
    home: ctx.io.home,
    env: ctx.io.env,
    version: ctx.version,
    invocation: ctx.invocation,
    processCwd: ctx.io.processCwd,
    now: ctx.io.now,
  });
  const transport = new StdioServerTransport();
  const closed = new Promise<void>((resolve) => {
    server.onclose = () => resolve();
    process.stdin.once('end', () => resolve());
    process.once('SIGINT', () => resolve());
    process.once('SIGTERM', () => resolve());
  });
  await server.connect(transport);
  await closed;
  await server.close().catch(() => {});
  return { exitCode: 0 };
}

export const mcpCommand: CliCommand = {
  name: 'mcp',
  summary: 'Run Watchdog as an MCP server on stdio (list_servers, doctor)',
  usage: USAGE,
  proxy: true,
  run: runMcp,
};
