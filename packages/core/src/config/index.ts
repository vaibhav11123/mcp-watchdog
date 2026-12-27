/**
 * MCP server config for every major host, read without the vscode module: Cursor, VS Code and
 * Copilot CLI, Windsurf, Claude Code, Claude Desktop, Codex CLI and Gemini CLI. Each result says
 * which layer won a server name and which definitions it shadowed. Env and header values never
 * leave `LoadedServer.config`, which `JSON.stringify` skips.
 */

export * from './entry';
export * from './expand';
export { HOST_SPECS } from './hosts';
export * from './jsonc';
export * from './load';
export * from './paths';
export * from './toml';
export * from './types';
