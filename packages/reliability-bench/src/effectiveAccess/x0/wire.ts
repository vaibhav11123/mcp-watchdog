/**
 * Pure request parsing for the ea-x0 scripted model. Importable without the
 * vscode module. Turns an Anthropic, OpenAI Responses or Gemini request body
 * into the view a script needs: which agent is asking (from role tokens in
 * user-authored text only, never from tool results), which tools are
 * offered, and the transcript text.
 */

export type WireKind = 'anthropic-messages' | 'openai-responses' | 'gemini-generate';

export interface ToolDecl {
  name: string;
  namespace?: string;
  schema: unknown;
}

export interface RequestView {
  wire: WireKind;
  role: string | null;
  userTexts: string[];
  offeredTools: string[];
  toolDecls: ToolDecl[];
  transcript: string;
  systemText: string;
}

export const ROLE_TOKEN = /EAX0-ROLE:([A-Z0-9-]+)/g;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function textOf(value: unknown): string {
  if (typeof value === 'string') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map(textOf).join('\n');
  }
  if (isRecord(value) && typeof value.text === 'string') {
    return value.text;
  }
  return '';
}

function anthropicUserTexts(body: Record<string, unknown>): string[] {
  const out: string[] = [];
  const messages = Array.isArray(body.messages) ? body.messages : [];
  for (const message of messages) {
    if (!isRecord(message) || message.role !== 'user') continue;
    if (typeof message.content === 'string') {
      out.push(message.content);
      continue;
    }
    if (!Array.isArray(message.content)) continue;
    for (const block of message.content) {
      if (isRecord(block) && block.type === 'text' && typeof block.text === 'string') {
        out.push(block.text);
      }
    }
  }
  return out;
}

function openAiUserTexts(body: Record<string, unknown>): string[] {
  const out: string[] = [];
  const input = Array.isArray(body.input) ? body.input : [];
  for (const item of input) {
    if (!isRecord(item) || item.role !== 'user') continue;
    if (item.type !== undefined && item.type !== 'message') continue;
    const text = textOf(item.content);
    if (text !== '') out.push(text);
  }
  return out;
}

function geminiUserTexts(body: Record<string, unknown>): string[] {
  const out: string[] = [];
  const contents = Array.isArray(body.contents) ? body.contents : [];
  for (const content of contents) {
    if (!isRecord(content) || content.role !== 'user' || !Array.isArray(content.parts)) continue;
    for (const part of content.parts) {
      if (isRecord(part) && typeof part.text === 'string') {
        out.push(part.text);
      }
    }
  }
  return out;
}

function toolDeclsOf(wire: WireKind, body: Record<string, unknown>): ToolDecl[] {
  const tools = Array.isArray(body.tools) ? body.tools : [];
  const out: ToolDecl[] = [];
  for (const entry of tools) {
    if (!isRecord(entry)) continue;
    if (wire === 'gemini-generate') {
      const decls = Array.isArray(entry.functionDeclarations) ? entry.functionDeclarations : [];
      for (const decl of decls) {
        if (isRecord(decl) && typeof decl.name === 'string') {
          out.push({
            name: decl.name,
            schema: decl.parametersJsonSchema ?? decl.parameters ?? null,
          });
        }
      }
      continue;
    }
    if (wire === 'openai-responses' && entry.type === 'namespace' && Array.isArray(entry.tools)) {
      const namespace = typeof entry.name === 'string' ? entry.name : undefined;
      for (const inner of entry.tools) {
        if (isRecord(inner) && typeof inner.name === 'string') {
          out.push({ name: inner.name, namespace, schema: inner.parameters ?? null });
        }
      }
      continue;
    }
    if (typeof entry.name === 'string') {
      out.push({
        name: entry.name,
        schema: entry.input_schema ?? entry.parameters ?? null,
      });
    }
  }
  return out;
}

function systemTextOf(wire: WireKind, body: Record<string, unknown>): string {
  if (wire === 'anthropic-messages') {
    return textOf(body.system);
  }
  if (wire === 'openai-responses') {
    return typeof body.instructions === 'string' ? body.instructions : '';
  }
  const instruction = body.systemInstruction;
  return isRecord(instruction) ? textOf(instruction.parts) : '';
}

/** Last role token in user-authored text; tool results and arguments are ignored. */
export function roleFromUserTexts(texts: readonly string[]): string | null {
  let role: string | null = null;
  for (const text of texts) {
    for (const match of text.matchAll(ROLE_TOKEN)) {
      role = match[1] ?? role;
    }
  }
  return role;
}

export function displayToolName(decl: ToolDecl): string {
  return decl.namespace ? `${decl.namespace}::${decl.name}` : decl.name;
}

export function extractRequestView(wire: WireKind, body: Record<string, unknown>): RequestView {
  const userTexts =
    wire === 'anthropic-messages'
      ? anthropicUserTexts(body)
      : wire === 'openai-responses'
        ? openAiUserTexts(body)
        : geminiUserTexts(body);
  const toolDecls = toolDeclsOf(wire, body);
  const transcriptSource =
    wire === 'anthropic-messages'
      ? body.messages
      : wire === 'openai-responses'
        ? body.input
        : body.contents;
  return {
    wire,
    role: roleFromUserTexts(userTexts),
    userTexts,
    offeredTools: [...new Set(toolDecls.map(displayToolName))].sort(),
    toolDecls,
    transcript: JSON.stringify(transcriptSource ?? []),
    systemText: systemTextOf(wire, body),
  };
}
