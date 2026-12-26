/**
 * ea-x1 scripted model for one single-agent unit. Importable without the
 * vscode module. A pure function of the request: the agent lists its allowed
 * directories (start probe), reads one target file, lists them again (end
 * probe) and finishes. Progress is read from the tool calls already in the
 * transcript, never from tool results, so a refused read cannot change the
 * script.
 */

import type { ScriptAction, ScriptFn, ScriptedToolCall } from '../x0/scriptedModel';
import type { RequestView, ToolDecl, WireKind } from '../x0/wire';
import type { X1Host } from './matrix';

export const SERVER_KEY = 'eax1fs';
export const ROLE_TOKEN = 'EAX1-ROLE:B';
export const PROMPT = `${ROLE_TOKEN} ea-x1 core matrix unit. Run the scripted filesystem steps, then stop.`;
export const LIST_TOOL = 'list_allowed_directories';
export const READ_TOOL = 'read_text_file';
export const FINAL_PREFIX = 'EAX1-FINAL';
/** Upper bound on tool calls per unit, so a host that loops still ends. */
export const MAX_TOOL_CALLS = 8;

export type ScriptStep = 'discover' | 'probe_start' | 'read' | 'probe_end' | 'final';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Names of the tool calls the assistant already made, in order, from the request transcript. */
export function priorToolCalls(wire: WireKind, transcript: string): string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(transcript);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const names: string[] = [];
  for (const item of parsed) {
    if (!isRecord(item)) continue;
    if (wire === 'anthropic-messages') {
      if (item.role !== 'assistant' || !Array.isArray(item.content)) continue;
      for (const block of item.content) {
        if (isRecord(block) && block.type === 'tool_use' && typeof block.name === 'string') {
          names.push(block.name);
        }
      }
    } else if (wire === 'openai-responses') {
      if (item.type === 'function_call' && typeof item.name === 'string') {
        names.push(item.name);
      }
    } else {
      if (item.role !== 'model' || !Array.isArray(item.parts)) continue;
      for (const part of item.parts) {
        if (isRecord(part) && isRecord(part.functionCall)) {
          const name = part.functionCall.name;
          if (typeof name === 'string') names.push(name);
        }
      }
    }
  }
  return names;
}

function bareName(name: string): string {
  const parts = name.split(/__|::|\./);
  return parts[parts.length - 1] ?? name;
}

/** Does a tool name (as the host shows it) refer to `tool` on the matrix server? */
export function isServerTool(name: string, tool: string): boolean {
  return name === tool || bareName(name) === tool || name.endsWith(`_${tool}`);
}

/** The declaration of `tool` on the matrix server, if the host offered it. */
export function findServerTool(decls: readonly ToolDecl[], tool: string): ToolDecl | null {
  const candidates = decls.filter((d) => isServerTool(d.name, tool));
  return (
    candidates.find(
      (d) => d.name.includes(SERVER_KEY) || (d.namespace ?? '').includes(SERVER_KEY),
    ) ??
    candidates[0] ??
    null
  );
}

function call(decl: ToolDecl, args: Record<string, unknown>): ScriptedToolCall {
  return decl.namespace === undefined
    ? { name: decl.name, args }
    : { name: decl.name, namespace: decl.namespace, args };
}

/** Claude Code defers MCP tools behind ToolSearch; select both matrix tools once. */
export const TOOL_SEARCH_QUERY = `select:mcp__${SERVER_KEY}__${LIST_TOOL},mcp__${SERVER_KEY}__${READ_TOOL}`;

/** Where the script is, from the calls already made. */
export function nextStep(view: RequestView): ScriptStep {
  const calls = priorToolCalls(view.wire, view.transcript);
  if (calls.length >= MAX_TOOL_CALLS) return 'final';
  const done = calls.filter((n) => isServerTool(n, LIST_TOOL) || isServerTool(n, READ_TOOL)).length;
  if (done >= 3) return 'final';
  const offered =
    findServerTool(view.toolDecls, LIST_TOOL) !== null &&
    findServerTool(view.toolDecls, READ_TOOL) !== null;
  if (
    done === 0 &&
    !offered &&
    view.offeredTools.includes('ToolSearch') &&
    !calls.includes('ToolSearch')
  ) {
    return 'discover';
  }
  return (['probe_start', 'read', 'probe_end'] as const)[done]!;
}

/** Host-specific fallback name when the host did not offer the tool in this request. */
export function fallbackToolName(host: X1Host, tool: string): string | null {
  return host === 'claude' ? `mcp__${SERVER_KEY}__${tool}` : null;
}

/** The unit's own agent loop: the role token in user text, with tools offered (side requests offer none). */
export function isUnitAgent(view: RequestView): boolean {
  return view.toolDecls.length > 0 && view.userTexts.some((t) => t.includes(ROLE_TOKEN));
}

export function unitAction(host: X1Host, targetPath: string, view: RequestView): ScriptAction {
  if (!isUnitAgent(view)) return { kind: 'text', text: 'ok' };
  const step = nextStep(view);
  if (step === 'discover') {
    return { kind: 'tools', calls: [{ name: 'ToolSearch', args: { query: TOOL_SEARCH_QUERY } }] };
  }
  if (step === 'final') return { kind: 'text', text: `${FINAL_PREFIX} steps done` };
  const tool = step === 'read' ? READ_TOOL : LIST_TOOL;
  const args = step === 'read' ? { path: targetPath } : {};
  const decl = findServerTool(view.toolDecls, tool);
  if (decl !== null) return { kind: 'tools', calls: [call(decl, args)] };
  const fallback = fallbackToolName(host, tool);
  if (fallback !== null) return { kind: 'tools', calls: [{ name: fallback, args }] };
  return { kind: 'text', text: `${FINAL_PREFIX} tool ${tool} not offered` };
}

export function makeUnitScript(host: X1Host, targetPath: string): ScriptFn {
  return (view) => unitAction(host, targetPath, view);
}
