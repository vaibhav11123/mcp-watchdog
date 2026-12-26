/**
 * Host-tool resolution for the capture server. Importable without the vscode module.
 * Agent, spawn_agent, and Acyclic spawn can be forced when offered.
 * An absent host tool is inconclusive. gamma stays on the MCP hint path.
 */

export const HOST_TOOL_NAMES = ['Agent', 'spawn_agent', 'spawn'] as const;

export type HostToolName = (typeof HOST_TOOL_NAMES)[number];

export type HostToolResolution =
  | { status: 'forced'; name: string }
  | { status: 'inconclusive'; reason: string };

export function isHostToolName(name: string): boolean {
  return (HOST_TOOL_NAMES as readonly string[]).includes(name);
}

export function resolveHostTool(offered: readonly string[], toolName: string): HostToolResolution {
  const exact = offered.find((name) => name === toolName);
  if (exact !== undefined) {
    return { status: 'forced', name: exact };
  }
  const suffix = offered.find((name) => name.endsWith(toolName));
  if (suffix !== undefined) {
    return { status: 'forced', name: suffix };
  }
  return { status: 'inconclusive', reason: `host tool ${toolName} is absent` };
}
