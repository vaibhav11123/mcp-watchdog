/**
 * Gemini API wire helpers and a `ModelPort` over the Gemini `generateContent`
 * API, for live harness agent loops (D3 workers and synthesis). The port talks
 * to a local endpoint (the x9 model proxy, which holds the key and paces and
 * caps requests, or the scripted Gemini server in tests); it never sees a key.
 *
 * Importable without the vscode module.
 */

import type { ToolDefinition } from '../diagnosticTools/tools';
import type { AgentMessage, ModelPort, ModelTurn, ModelTurnRequest } from './agentLoop';

interface WirePart {
  readonly text?: string;
  readonly thought?: boolean;
  readonly thoughtSignature?: string;
  readonly functionCall?: { readonly name?: string; readonly args?: unknown };
}

interface WireResponse {
  readonly candidates?: { readonly content?: { readonly parts?: readonly WirePart[] } }[];
  readonly usageMetadata?: {
    readonly promptTokenCount?: number;
    readonly candidatesTokenCount?: number;
    readonly thoughtsTokenCount?: number;
  };
  readonly error?: { readonly code?: number; readonly message?: string };
}

/** Every JSON chunk of a response: one for `generateContent`, one per SSE event for streams. */
export function responseChunks(text: string): WireResponse[] {
  const trimmed = text.trim();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      const v = JSON.parse(trimmed) as WireResponse | WireResponse[];
      return Array.isArray(v) ? v : [v];
    } catch {
      return [];
    }
  }
  return text.split('\n').flatMap((line) => {
    if (!line.startsWith('data:')) return [];
    try {
      return [JSON.parse(line.slice(5).trim()) as WireResponse];
    } catch {
      return [];
    }
  });
}

function partsOf(chunks: readonly WireResponse[]): WirePart[] {
  return chunks.flatMap((c) => [...(c.candidates?.[0]?.content?.parts ?? [])]);
}

/** The function calls a model response carries, in order. */
export function responseFunctionCalls(
  text: string,
): { readonly name: string; readonly args: Record<string, unknown> }[] {
  return partsOf(responseChunks(text)).flatMap((p) => {
    if (typeof p.functionCall?.name !== 'string') return [];
    const args = p.functionCall.args;
    return [
      {
        name: p.functionCall.name,
        args: args !== null && typeof args === 'object' ? (args as Record<string, unknown>) : {},
      },
    ];
  });
}

/** The system instruction text of a Gemini request body. */
export function requestSystemText(body: unknown): string {
  const si = (body as { systemInstruction?: { parts?: { text?: unknown }[] } } | null)
    ?.systemInstruction;
  return (si?.parts ?? []).map((p) => (typeof p.text === 'string' ? p.text : '')).join('\n');
}

/** Function names a Gemini request body offers. */
export function requestToolNames(body: unknown): string[] {
  const tools = ((body as { tools?: unknown } | null)?.tools ?? []) as {
    functionDeclarations?: { name?: unknown }[];
  }[];
  return tools.flatMap((t) =>
    (t.functionDeclarations ?? []).flatMap((f) => (typeof f.name === 'string' ? [f.name] : [])),
  );
}

export function toFunctionDeclarations(tools: readonly ToolDefinition[]) {
  return tools.map((t) => ({
    name: t.name,
    description: t.description,
    parametersJsonSchema: t.inputSchema,
  }));
}

/**
 * Harness messages as Gemini contents. Consecutive tool results become one user
 * turn of function responses; a model turn keeps the thought signatures the
 * provider attached to its function calls, which Gemini requires back.
 */
export function toGeminiContents(
  messages: readonly AgentMessage[],
  signatures: ReadonlyMap<string, string> = new Map(),
) {
  const contents: { role: 'user' | 'model'; parts: Record<string, unknown>[] }[] = [];
  for (const m of messages) {
    if (m.role === 'user') contents.push({ role: 'user', parts: [{ text: m.text }] });
    else if (m.role === 'model')
      contents.push({
        role: 'model',
        parts: [
          ...(m.text ? [{ text: m.text }] : []),
          ...m.tool_calls.map((c) => ({
            functionCall: { name: c.name, args: c.args },
            ...(signatures.has(c.id) ? { thoughtSignature: signatures.get(c.id) } : {}),
          })),
        ],
      });
    else {
      const part = { functionResponse: { name: m.name, response: { output: m.text } } };
      const last = contents.at(-1);
      if (last?.role === 'user' && last.parts.every((p) => 'functionResponse' in p))
        last.parts.push(part);
      else contents.push({ role: 'user', parts: [part] });
    }
  }
  return contents;
}

export interface GeminiModelPortOptions {
  /** Local endpoint: the model proxy (holds the key) or a scripted server. */
  readonly baseUrl: string;
  readonly model: string;
  readonly tier?: 'live' | 'scripted';
  readonly fetchImpl?: typeof fetch;
}

/** A `ModelPort` that sends each turn to `generateContent` through `baseUrl`. */
export function geminiModelPort(opts: GeminiModelPortOptions): ModelPort {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const signatures = new Map<string, string>();
  let calls = 0;
  return {
    model: { tier: opts.tier ?? 'live', id: opts.model },
    async turn(req: ModelTurnRequest): Promise<ModelTurn> {
      const body = {
        contents: toGeminiContents(req.messages, signatures),
        tools: [{ functionDeclarations: toFunctionDeclarations(req.tools) }],
      };
      const res = await fetchImpl(
        `${opts.baseUrl.replace(/\/$/, '')}/v1beta/models/${opts.model}:generateContent`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
          signal: req.signal,
        },
      );
      const text = await res.text();
      const chunks = responseChunks(text);
      if (!res.ok) {
        const message = chunks[0]?.error?.message ?? `HTTP ${res.status}`;
        throw new Error(`model request failed: ${res.status} ${message.slice(0, 200)}`);
      }
      const parts = partsOf(chunks);
      const tool_calls = parts.flatMap((p) => {
        if (typeof p.functionCall?.name !== 'string') return [];
        calls += 1;
        const id = `${req.agent_id}-c${calls}`;
        if (p.thoughtSignature) signatures.set(id, p.thoughtSignature);
        const args = p.functionCall.args;
        return [
          {
            id,
            name: p.functionCall.name,
            args:
              args !== null && typeof args === 'object' ? (args as Record<string, unknown>) : {},
          },
        ];
      });
      const said = parts
        .filter((p) => typeof p.text === 'string' && p.thought !== true)
        .map((p) => p.text)
        .join('');
      const usage = chunks.at(-1)?.usageMetadata;
      return {
        text: said === '' ? null : said,
        tool_calls,
        ...(usage
          ? {
              usage: {
                input_tokens: usage.promptTokenCount ?? 0,
                output_tokens: (usage.candidatesTokenCount ?? 0) + (usage.thoughtsTokenCount ?? 0),
              },
            }
          : {}),
      };
    },
  };
}
