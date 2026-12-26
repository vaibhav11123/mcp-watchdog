/**
 * Claude Code `--output-format stream-json` lines: `tool_use` items in
 * assistant messages, `tool_result` items (with `is_error`) in user messages.
 * MCP tools are named `mcp__<server>__<tool>`.
 */

import { isRecord, type ToolExchange, type ToolResult } from '../transcript';

function unqualify(name: string): string {
  const parts = name.split('__');
  return parts[0] === 'mcp' && parts.length >= 3 ? parts.slice(2).join('__') : name;
}

function resultText(content: unknown): string | null {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return null;
  const texts = content
    .filter((c) => isRecord(c) && c.type === 'text' && typeof c.text === 'string')
    .map((c) => (c as { text: string }).text);
  return texts.length === content.length ? texts.join('\n') : null;
}

export function parseClaudeStreamJson(text: string): ToolExchange[] {
  const out: ToolExchange[] = [];
  const index = new Map<string, number>();
  const put = (id: string, patch: Partial<ToolExchange>): void => {
    const at = index.get(id);
    if (at === undefined) {
      index.set(id, out.length);
      out.push({ call_id: id, tool: null, arguments: null, result: null, ...patch });
    } else {
      out[at] = { ...out[at], ...patch };
    }
  };
  for (const line of text.split('\n')) {
    let event: unknown;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isRecord(event) || !isRecord(event.message) || !Array.isArray(event.message.content)) {
      continue;
    }
    for (const item of event.message.content) {
      if (!isRecord(item) || typeof item.type !== 'string') continue;
      if (event.type === 'assistant' && item.type === 'tool_use' && typeof item.id === 'string') {
        put(item.id, {
          tool: typeof item.name === 'string' ? unqualify(item.name) : null,
          arguments: isRecord(item.input) ? item.input : null,
        });
      } else if (
        event.type === 'user' &&
        item.type === 'tool_result' &&
        typeof item.tool_use_id === 'string'
      ) {
        const payload = resultText(item.content);
        const result: ToolResult | null =
          payload === null ? null : { flag: item.is_error === true ? 'error' : 'success', payload };
        put(item.tool_use_id, { result });
      }
    }
  }
  return out;
}
