/**
 * Scripted Gemini API (`generateContent` / `streamGenerateContent`) for the
 * zero-spend tier: a real Gemini CLI talks to it through
 * `GOOGLE_GEMINI_BASE_URL`, and a deterministic policy decides each reply
 * from the request body alone (system instruction, offered tools, turns so
 * far). Requests are answered concurrently, so native children and parallel
 * function calls are not serialised by the mock, and one reply may carry
 * several function calls.
 *
 * Never presented as live reasoning. Importable without the vscode module.
 */

import http from 'node:http';

export interface GeminiFunctionCall {
  readonly name: string;
  readonly args: Record<string, unknown>;
}

export interface GeminiPart {
  readonly text?: string;
  readonly functionCall?: { readonly name?: string; readonly args?: unknown };
  readonly functionResponse?: {
    readonly id?: string;
    readonly name?: string;
    readonly response?: unknown;
  };
}

export interface GeminiContent {
  readonly role?: string;
  readonly parts?: readonly GeminiPart[];
}

export interface ScriptedGeminiRequest {
  readonly seq: number;
  readonly path: string;
  readonly model: string | null;
  readonly systemText: string;
  readonly toolNames: readonly string[];
  readonly contents: readonly GeminiContent[];
}

export interface ScriptedGeminiReply {
  /** Who the policy decided this request belongs to (parent, child id, worker id). */
  readonly agent: string;
  readonly calls?: readonly GeminiFunctionCall[];
  readonly text?: string;
}

export type ScriptedGeminiPolicy = (
  req: ScriptedGeminiRequest,
) => ScriptedGeminiReply | Promise<ScriptedGeminiReply>;

/** One model exchange as the mock saw it. No headers are kept. */
export interface ScriptedGeminiExchange {
  readonly seq: number;
  readonly agent: string;
  readonly model: string | null;
  readonly t_request_ms: number;
  readonly t_response_ms: number;
  readonly tool_names: readonly string[];
  readonly reply_calls: readonly string[];
  readonly reply_text: string | null;
  /** Request body size; prompt tokens are estimated from it (chars / 4). */
  readonly request_chars: number;
  readonly prompt_tokens_estimate: number;
  /** Reply parts size / 4. */
  readonly output_tokens_estimate: number;
}

function textOf(parts: readonly GeminiPart[] | undefined): string {
  return (parts ?? []).map((p) => (typeof p.text === 'string' ? p.text : '')).join('\n');
}

export function parseGeminiRequest(
  seq: number,
  path: string,
  body: Record<string, unknown>,
): ScriptedGeminiRequest {
  const si = body.systemInstruction as { parts?: GeminiPart[] } | undefined;
  const tools = (body.tools ?? []) as { functionDeclarations?: { name?: unknown }[] }[];
  return {
    seq,
    path,
    model: /models\/([^:?/]+)/.exec(path)?.[1] ?? null,
    systemText: textOf(si?.parts),
    toolNames: tools.flatMap((t) =>
      (t.functionDeclarations ?? []).flatMap((f) => (typeof f.name === 'string' ? [f.name] : [])),
    ),
    contents: Array.isArray(body.contents) ? (body.contents as GeminiContent[]) : [],
  };
}

export class ScriptedGeminiServer {
  private readonly server: http.Server;
  private readonly log: ScriptedGeminiExchange[] = [];
  private readonly t0 = process.hrtime.bigint();
  private seq = 0;
  private failures: string[] = [];

  constructor(
    private readonly policy: ScriptedGeminiPolicy,
    /** Called as each exchange completes (usage accounting while the host runs). */
    private readonly onExchange?: (exchange: ScriptedGeminiExchange) => void,
  ) {
    this.server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        void this.handle(req, res, Buffer.concat(chunks).toString('utf8'));
      });
    });
  }

  private now(): number {
    return Number(process.hrtime.bigint() - this.t0) / 1e6;
  }

  private async handle(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    raw: string,
  ): Promise<void> {
    const url = req.url ?? '/';
    if (!/:(stream)?generateContent/i.test(url)) {
      const count = url.includes(':countTokens');
      res.writeHead(count ? 200 : 404, { 'content-type': 'application/json' });
      res.end(count ? JSON.stringify({ totalTokens: Math.ceil(raw.length / 4) }) : '{}');
      return;
    }
    const t_request_ms = this.now();
    let body: Record<string, unknown> = {};
    try {
      body = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      body = {};
    }
    const seq = ++this.seq;
    const parsed = parseGeminiRequest(seq, url, body);
    let reply: ScriptedGeminiReply;
    try {
      reply = await this.policy(parsed);
    } catch (err) {
      this.failures.push(`request ${seq}: ${(err as Error).message}`);
      reply = { agent: 'policy-error', text: `scripted policy error: ${(err as Error).message}` };
    }
    const calls = reply.calls ?? [];
    const parts =
      calls.length > 0
        ? calls.map((c) => ({ functionCall: { name: c.name, args: c.args } }))
        : [{ text: reply.text ?? '' }];
    const promptTokens = Math.ceil(raw.length / 4);
    const outputTokens = Math.ceil(JSON.stringify(parts).length / 4);
    const payload = {
      candidates: [{ content: { role: 'model', parts }, finishReason: 'STOP', index: 0 }],
      usageMetadata: {
        promptTokenCount: promptTokens,
        candidatesTokenCount: outputTokens,
        totalTokenCount: promptTokens + outputTokens,
      },
      modelVersion: parsed.model ?? 'scripted',
    };
    if (url.includes('streamGenerateContent')) {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(`data: ${JSON.stringify(payload)}\n\n`);
    } else {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(payload));
    }
    const exchange: ScriptedGeminiExchange = {
      seq,
      agent: reply.agent,
      model: parsed.model,
      t_request_ms,
      t_response_ms: this.now(),
      tool_names: [...parsed.toolNames],
      reply_calls: calls.map((c) => c.name),
      reply_text: calls.length > 0 ? null : (reply.text ?? ''),
      request_chars: raw.length,
      prompt_tokens_estimate: promptTokens,
      output_tokens_estimate: outputTokens,
    };
    this.log.push(exchange);
    this.onExchange?.(exchange);
  }

  async start(): Promise<string> {
    await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', resolve));
    const addr = this.server.address();
    if (!addr || typeof addr === 'string') throw new Error('scripted Gemini server did not bind');
    return `http://127.0.0.1:${addr.port}`;
  }

  exchanges(): readonly ScriptedGeminiExchange[] {
    return [...this.log].sort((a, b) => a.seq - b.seq);
  }

  /** Policy exceptions, by request; a qualification with any is not clean. */
  policyFailures(): readonly string[] {
    return [...this.failures];
  }

  async close(): Promise<void> {
    this.server.closeAllConnections?.();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }
}

/** Function responses in the request's last turn, with Gemini CLI's untrusted wrapper removed. */
export function lastFunctionResponses(
  contents: readonly GeminiContent[],
): { name: string; output: string }[] {
  const last = contents.at(-1);
  return (last?.parts ?? []).flatMap((p) => {
    const fr = p.functionResponse;
    if (!fr || typeof fr.name !== 'string') return [];
    return [{ name: fr.name, output: functionResponseText(fr.response) }];
  });
}

/** Every function response in the conversation, oldest first. */
export function allFunctionResponses(
  contents: readonly GeminiContent[],
): { name: string; output: string }[] {
  return contents.flatMap((c) =>
    (c.parts ?? []).flatMap((p) => {
      const fr = p.functionResponse;
      if (!fr || typeof fr.name !== 'string') return [];
      return [{ name: fr.name, output: functionResponseText(fr.response) }];
    }),
  );
}

export function functionResponseText(response: unknown): string {
  if (response === null || typeof response !== 'object') return '';
  const r = response as { output?: unknown; error?: unknown };
  const raw = typeof r.output === 'string' ? r.output : typeof r.error === 'string' ? r.error : '';
  const m = /<untrusted_context>\n?([\s\S]*?)\n?<\/untrusted_context>/.exec(raw);
  return m ? (m[1] ?? '') : raw;
}

/** The user-turn text of the first content (the session prompt). */
export function firstUserText(contents: readonly GeminiContent[]): string {
  const first = contents.find((c) => c.role === 'user');
  return textOf(first?.parts);
}
