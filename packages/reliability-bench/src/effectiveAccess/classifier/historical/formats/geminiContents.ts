/**
 * Gemini CLI `contents` parts, as captured in the model request body:
 * `functionCall` (MCP tools named `mcp_<server>_<tool>`) and
 * `functionResponse`, whose `response` holds `output` (text wrapped in
 * `<untrusted_context>`) or `error` (a message that embeds the tool's
 * response as JSON after `with response: `).
 */

import { isRecord, scanJsonObjects, type ToolExchange, type ToolResult } from '../transcript';

const WRAPPED = /^<untrusted_context>\n([\s\S]*)\n<\/untrusted_context>$/;
const EMBEDDED = ' with response: ';

function unqualify(name: string): string {
  const m = /^mcp_[A-Za-z0-9-]+_(.+)$/.exec(name);
  return m ? m[1] : name;
}

function embeddedText(error: string): string {
  const at = error.indexOf(EMBEDDED);
  if (at < 0) return error;
  try {
    const parts = JSON.parse(error.slice(at + EMBEDDED.length)) as unknown;
    const texts: string[] = [];
    for (const part of Array.isArray(parts) ? parts : []) {
      const response =
        isRecord(part) && isRecord(part.functionResponse) ? part.functionResponse.response : null;
      const content = isRecord(response) && Array.isArray(response.content) ? response.content : [];
      for (const c of content) {
        if (isRecord(c) && c.type === 'text' && typeof c.text === 'string') texts.push(c.text);
      }
    }
    return texts.length > 0 ? texts.join('\n') : error;
  } catch {
    return error;
  }
}

function resultOf(response: unknown): ToolResult | null {
  if (!isRecord(response)) return null;
  if (typeof response.error === 'string') {
    return { flag: 'error', payload: embeddedText(response.error) };
  }
  if (typeof response.output === 'string') {
    const m = WRAPPED.exec(response.output);
    return { flag: 'success', payload: m ? m[1] : response.output };
  }
  return null;
}

export function parseGeminiContents(text: string): ToolExchange[] {
  const calls = new Map<string, ToolExchange>();
  const order: string[] = [];
  const put = (id: string, patch: Partial<ToolExchange>): void => {
    if (!calls.has(id)) order.push(id);
    const prev = calls.get(id) ?? { call_id: id, tool: null, arguments: null, result: null };
    calls.set(id, { ...prev, ...patch });
  };
  for (const part of scanJsonObjects(text, '{"functionCall":')) {
    const call = part.functionCall;
    if (!isRecord(call) || typeof call.id !== 'string') continue;
    put(call.id, {
      tool: typeof call.name === 'string' ? unqualify(call.name) : null,
      arguments: isRecord(call.args) ? call.args : null,
    });
  }
  for (const part of scanJsonObjects(text, '{"functionResponse":')) {
    const res = part.functionResponse;
    if (!isRecord(res) || typeof res.id !== 'string') continue;
    put(res.id, { result: resultOf(res.response) });
  }
  return order.map((id) => calls.get(id)!);
}
