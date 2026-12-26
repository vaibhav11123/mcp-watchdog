/**
 * Codex CLI Responses-API input items, as captured in the model request body:
 * `function_call` (namespace `mcp__<server>`, JSON-string `arguments`) and
 * `function_call_output`, whose text starts with a `Wall time` preamble.
 * The format carries no error flag.
 */

import { isRecord, scanJsonObjects, type ToolExchange } from '../transcript';

const PREAMBLE = /^Wall time: [0-9.]+ seconds\nOutput:\n?/;

function outputText(output: unknown): string | null {
  let text: string | null = null;
  if (typeof output === 'string') text = output;
  else if (Array.isArray(output)) {
    const parts = output.filter(
      (o) => isRecord(o) && o.type === 'input_text' && typeof o.text === 'string',
    ) as { text: string }[];
    if (parts.length !== output.length) return null;
    text = parts.map((p) => p.text).join('\n');
  }
  return text === null ? null : text.replace(PREAMBLE, '');
}

function parseArguments(raw: unknown): Record<string, unknown> | null {
  if (typeof raw !== 'string') return null;
  try {
    const v = JSON.parse(raw) as unknown;
    return isRecord(v) ? v : null;
  } catch {
    return null;
  }
}

export function parseCodexResponseItems(text: string): ToolExchange[] {
  const calls = new Map<string, ToolExchange>();
  const order: string[] = [];
  const put = (id: string, patch: Partial<ToolExchange>): void => {
    if (!calls.has(id)) order.push(id);
    const prev = calls.get(id) ?? { call_id: id, tool: null, arguments: null, result: null };
    calls.set(id, { ...prev, ...patch });
  };
  for (const item of scanJsonObjects(text, '{"type":"function_call')) {
    if (typeof item.call_id !== 'string') continue;
    if (item.type === 'function_call') {
      put(item.call_id, {
        tool: typeof item.name === 'string' ? item.name : null,
        arguments: parseArguments(item.arguments),
      });
    } else if (item.type === 'function_call_output') {
      const payload = outputText(item.output);
      put(item.call_id, { result: payload === null ? null : { flag: 'unflagged', payload } });
    }
  }
  return order.map((id) => calls.get(id)!);
}
