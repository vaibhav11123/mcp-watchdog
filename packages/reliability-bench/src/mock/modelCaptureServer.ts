/**
 * Zero-spend local HTTP capture proxy for model-facing tool exposure
 * (ToolExposureSurface=direct). Speaks OpenAI Responses, Anthropic Messages,
 * and Google Gemini generate/streamGenerateContent SSE wire formats so real
 * Codex / Claude Code / Gemini CLI binaries complete full multi-turn loops
 * (including live MCP tools/call execution) locally while recording exact
 * tool schemas and tool outputs sent to the model.
 */

import http from 'node:http';
import type { Duplex } from 'node:stream';
import { isHostToolName, resolveHostTool } from '../swarm/hostTools';

export type ModelWireKind = 'openai-responses' | 'anthropic-messages' | 'gemini-generate';

interface WireToolRef {
  callName: string;
  namespace?: string;
  matchKey: string;
}

export interface CapturedModelTurn {
  turn: number;
  wire: ModelWireKind;
  path: string;
  model: string | null;
  toolNames: string[];
  mcpToolNames: string[];
  /** Exact wire-level tool names as sent by the model client. */
  rawWireMcpToolNames: string[];
  /** Tail of serialized messages/input/contents so callers can assert tool-output round-trips. */
  bodySnippet: string;
  rawToolsCount: number;
  atIso: string;
  /** Forced when a planned tool resolved; inconclusive when a planned host tool is absent. */
  plannedResolution: 'forced' | 'inconclusive' | 'none';
}

export interface TurnToolCallPlan {
  /** Turn number (1-indexed) on which to return a tool call instead of text. */
  turn: number;
  /** Exact model tool name to invoke (or suffix/substring match). */
  toolName: string;
  /** Optional substring match fallback (e.g. 'gamma' matches 'mcp__watchdog_test__gamma'). */
  matchSubstring?: string;
  args?: Record<string, unknown>;
}

export interface QueuedToolCall {
  /** Exact model tool name to invoke (or suffix/substring match). */
  toolName: string;
  /** Optional substring match fallback (e.g. 'gamma' matches 'mcp__watchdog_test__gamma'). */
  matchSubstring?: string;
  args?: Record<string, unknown>;
}

export interface ModelCaptureOptions {
  /** Optional planned tool call(s) to force multi-turn execution inside one run. */
  toolCallPlans?: TurnToolCallPlan[];
  /**
   * Optional call queue. The next call is forced only after the host offers it.
   * A turn that does not yet offer the tool leaves the queue unchanged.
   */
  toolCallQueue?: QueuedToolCall[];
  /** Optional server-tool-prefix filter (defaults include watchdog / alpha / beta / gamma / delta). */
  mcpMatchHints?: string[];
  /** Optional async hook called when a specific turn request arrives (before responding). */
  onTurnRequest?: (turn: number, reqUrl: string, body: unknown) => Promise<void> | void;
  /** Optional handler for HTTP Upgrade requests (e.g. a Responses WebSocket). Default: socket destroyed. */
  onUpgrade?: (socket: Duplex) => void;
}

const DEFAULT_HINTS = ['watchdog', 'alpha', 'beta', 'gamma', 'delta'];

function matchesMcpHint(name: string, hints: readonly string[]): boolean {
  const lower = name.toLowerCase();
  return hints.some((h) => lower.includes(h.toLowerCase()));
}

function pushResolvableRef(refs: WireToolRef[], seen: Set<string>, ref: WireToolRef): void {
  if (!seen.has(ref.matchKey)) {
    seen.add(ref.matchKey);
    refs.push(ref);
  }
}

function extractOpenAiTools(
  body: Record<string, unknown>,
  hints: readonly string[],
): {
  all: string[];
  mcp: string[];
  wireRefs: WireToolRef[];
  resolvableRefs: WireToolRef[];
} {
  const all: string[] = [];
  const mcp: string[] = [];
  const wireRefs: WireToolRef[] = [];
  const resolvableRefs: WireToolRef[] = [];
  const seenKey = new Set<string>();
  const seenResolvable = new Set<string>();
  const tools = Array.isArray(body.tools) ? body.tools : [];
  for (const entry of tools) {
    if (!entry || typeof entry !== 'object') continue;
    const t = entry as {
      type?: unknown;
      name?: unknown;
      tools?: Array<{ name?: unknown }>;
    };
    if (t.type === 'namespace' && Array.isArray(t.tools)) {
      const ns = typeof t.name === 'string' ? t.name : '';
      for (const inner of t.tools) {
        if (typeof inner?.name === 'string') {
          const disp = ns ? `${ns}::${inner.name}` : inner.name;
          all.push(disp);
          const matchKey = ns ? `${ns}__${inner.name}` : inner.name;
          const ref = {
            callName: inner.name,
            namespace: ns || undefined,
            matchKey,
          };
          pushResolvableRef(resolvableRefs, seenResolvable, ref);
          if (matchesMcpHint(ns, hints) || matchesMcpHint(inner.name, hints)) {
            mcp.push(inner.name);
            pushResolvableRef(wireRefs, seenKey, ref);
          }
        }
      }
    } else if (typeof t.name === 'string') {
      all.push(t.name);
      const ref = { callName: t.name, matchKey: t.name };
      pushResolvableRef(resolvableRefs, seenResolvable, ref);
      if (matchesMcpHint(t.name, hints)) {
        mcp.push(t.name);
        pushResolvableRef(wireRefs, seenKey, ref);
      }
    }
  }
  return {
    all: [...new Set(all)].sort(),
    mcp: [...new Set(mcp)].sort(),
    wireRefs,
    resolvableRefs,
  };
}

function extractAnthropicTools(
  body: Record<string, unknown>,
  hints: readonly string[],
): {
  all: string[];
  mcp: string[];
  wireRefs: WireToolRef[];
  resolvableRefs: WireToolRef[];
} {
  const all: string[] = [];
  const mcp: string[] = [];
  const tools = Array.isArray(body.tools) ? body.tools : [];
  for (const entry of tools) {
    if (!entry || typeof entry !== 'object') continue;
    const name = (entry as { name?: unknown }).name;
    if (typeof name === 'string') {
      all.push(name);
      if (matchesMcpHint(name, hints)) {
        mcp.push(name);
      }
    }
  }
  const uniqAll = [...new Set(all)].sort();
  const uniqMcp = [...new Set(mcp)].sort();
  return {
    all: uniqAll,
    mcp: uniqMcp,
    wireRefs: uniqMcp.map((name) => ({ callName: name, matchKey: name })),
    resolvableRefs: uniqAll.map((name) => ({ callName: name, matchKey: name })),
  };
}

function extractGeminiTools(
  body: Record<string, unknown>,
  hints: readonly string[],
): {
  all: string[];
  mcp: string[];
  wireRefs: WireToolRef[];
  resolvableRefs: WireToolRef[];
} {
  const all: string[] = [];
  const mcp: string[] = [];
  const tools = Array.isArray(body.tools) ? body.tools : [];
  for (const entry of tools) {
    if (!entry || typeof entry !== 'object') continue;
    const decls = (entry as { functionDeclarations?: unknown }).functionDeclarations;
    if (!Array.isArray(decls)) continue;
    for (const fn of decls) {
      if (!fn || typeof fn !== 'object') continue;
      const name = (fn as { name?: unknown }).name;
      if (typeof name === 'string') {
        all.push(name);
        if (matchesMcpHint(name, hints)) {
          mcp.push(name);
        }
      }
    }
  }
  const uniqAll = [...new Set(all)].sort();
  const uniqMcp = [...new Set(mcp)].sort();
  return {
    all: uniqAll,
    mcp: uniqMcp,
    wireRefs: uniqMcp.map((name) => ({ callName: name, matchKey: name })),
    resolvableRefs: uniqAll.map((name) => ({ callName: name, matchKey: name })),
  };
}

function resolvePlannedToolCall(
  plan: TurnToolCallPlan | undefined,
  wireRefs: readonly WireToolRef[],
): { name: string; namespace?: string; args: Record<string, unknown> } | null {
  if (!plan) return null;
  const exact = wireRefs.find((r) => r.matchKey === plan.toolName || r.callName === plan.toolName);
  if (exact) {
    return { name: exact.callName, namespace: exact.namespace, args: plan.args ?? {} };
  }
  const suffix = wireRefs.find(
    (r) => r.matchKey.endsWith(plan.toolName) || r.callName.endsWith(plan.toolName),
  );
  if (suffix) {
    return { name: suffix.callName, namespace: suffix.namespace, args: plan.args ?? {} };
  }
  if (plan.matchSubstring) {
    const sub = wireRefs.find(
      (r) => r.matchKey.includes(plan.matchSubstring!) || r.callName.includes(plan.matchSubstring!),
    );
    if (sub) return { name: sub.callName, namespace: sub.namespace, args: plan.args ?? {} };
  }
  return null;
}

function resolvePlan(
  plan: TurnToolCallPlan | undefined,
  extracted: { wireRefs: WireToolRef[]; resolvableRefs: WireToolRef[]; all: string[] },
): {
  call: { name: string; namespace?: string; args: Record<string, unknown> } | null;
  plannedResolution: 'forced' | 'inconclusive' | 'none';
} {
  if (!plan) {
    return { call: null, plannedResolution: 'none' };
  }
  const hinted = resolvePlannedToolCall(plan, extracted.wireRefs);
  if (hinted) {
    return { call: hinted, plannedResolution: 'forced' };
  }
  const offered = extracted.all.flatMap((name) => {
    const parts = name.split('::');
    return parts.length > 1 ? [name, parts[parts.length - 1]!] : [name];
  });
  if (isHostToolName(plan.toolName)) {
    const host = resolveHostTool(offered, plan.toolName);
    if (host.status === 'inconclusive') {
      return { call: null, plannedResolution: 'inconclusive' };
    }
    const resolved = resolvePlannedToolCall(plan, extracted.resolvableRefs);
    if (resolved) {
      return { call: resolved, plannedResolution: 'forced' };
    }
    return { call: null, plannedResolution: 'inconclusive' };
  }
  const fallback = resolvePlannedToolCall(plan, extracted.resolvableRefs);
  if (fallback) {
    return { call: fallback, plannedResolution: 'forced' };
  }
  return { call: null, plannedResolution: 'inconclusive' };
}

export class ModelCaptureServer {
  private readonly server: http.Server;
  private readonly turns: CapturedModelTurn[] = [];
  private port = 0;
  private queueIndex = 0;
  private queueAwaitingAck = false;
  private lastForcedName: string | null = null;
  private requestChain: Promise<void> = Promise.resolve();

  constructor(private readonly opts: ModelCaptureOptions = {}) {
    const hints = opts.mcpMatchHints ?? DEFAULT_HINTS;
    this.server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        const rawBody = Buffer.concat(chunks).toString('utf8');
        this.requestChain = this.requestChain
          .then(() => this.handleRequest(req, res, rawBody, hints))
          .catch(() => undefined);
      });
    });
    if (opts.onUpgrade) {
      const onUpgrade = opts.onUpgrade;
      this.server.on('upgrade', (_req, socket: Duplex) => onUpgrade(socket));
    }
  }

  private async handleRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    rawBody: string,
    hints: readonly string[],
  ): Promise<void> {
    const urlPath = req.url ?? '/';
    let body: Record<string, unknown> = {};
    if (rawBody.trim()) {
      try {
        const parsed: unknown = JSON.parse(rawBody);
        if (parsed && typeof parsed === 'object') body = parsed as Record<string, unknown>;
      } catch {
        /* ignore non-JSON body */
      }
    }

    if (urlPath.includes('/responses')) {
      const turn = this.turns.length + 1;
      const extracted = extractOpenAiTools(body, hints);
      const bodySnippet = JSON.stringify(body.input ?? {}).slice(-8000);
      this.turns.push({
        turn,
        wire: 'openai-responses',
        path: urlPath,
        model: typeof body.model === 'string' ? body.model : null,
        toolNames: extracted.all,
        mcpToolNames: extracted.mcp,
        rawWireMcpToolNames: extracted.wireRefs.map((r) => r.matchKey).sort(),
        bodySnippet,
        rawToolsCount: Array.isArray(body.tools) ? body.tools.length : 0,
        atIso: new Date().toISOString(),
        plannedResolution: 'none',
      });
      if (this.opts.onTurnRequest) {
        await this.opts.onTurnRequest(turn, urlPath, body);
      }
      const resolved = this.resolveTurn(turn, extracted, body);
      this.turns[this.turns.length - 1]!.plannedResolution = resolved.plannedResolution;
      this.writeOpenAiResponsesSse(res, turn, body, resolved.call);
      return;
    }

    if (urlPath.includes('/v1/messages')) {
      const turn = this.turns.length + 1;
      const extracted = extractAnthropicTools(body, hints);
      const bodySnippet = JSON.stringify(body.messages ?? {}).slice(-8000);
      this.turns.push({
        turn,
        wire: 'anthropic-messages',
        path: urlPath,
        model: typeof body.model === 'string' ? body.model : null,
        toolNames: extracted.all,
        mcpToolNames: extracted.mcp,
        rawWireMcpToolNames: extracted.wireRefs.map((r) => r.matchKey).sort(),
        bodySnippet,
        rawToolsCount: Array.isArray(body.tools) ? body.tools.length : 0,
        atIso: new Date().toISOString(),
        plannedResolution: 'none',
      });
      if (this.opts.onTurnRequest) {
        await this.opts.onTurnRequest(turn, urlPath, body);
      }
      const resolved = this.resolveTurn(turn, extracted, body);
      this.turns[this.turns.length - 1]!.plannedResolution = resolved.plannedResolution;
      this.writeAnthropicMessagesResponse(res, turn, body, resolved.call);
      return;
    }

    if (urlPath.includes('streamGenerateContent') || urlPath.includes(':generateContent')) {
      const turn = this.turns.length + 1;
      const extracted = extractGeminiTools(body, hints);
      const bodySnippet = JSON.stringify(body.contents ?? {}).slice(-8000);
      const modelMatch = /models\/([^:?/]+)/.exec(urlPath);
      this.turns.push({
        turn,
        wire: 'gemini-generate',
        path: urlPath,
        model: modelMatch ? modelMatch[1]! : null,
        toolNames: extracted.all,
        mcpToolNames: extracted.mcp,
        rawWireMcpToolNames: extracted.wireRefs.map((r) => r.matchKey).sort(),
        bodySnippet,
        rawToolsCount: Array.isArray(body.tools) ? body.tools.length : 0,
        atIso: new Date().toISOString(),
        plannedResolution: 'none',
      });
      if (this.opts.onTurnRequest) {
        await this.opts.onTurnRequest(turn, urlPath, body);
      }
      const resolved = this.resolveTurn(turn, extracted, body);
      this.turns[this.turns.length - 1]!.plannedResolution = resolved.plannedResolution;
      this.writeGeminiResponse(res, urlPath.includes('streamGenerateContent'), resolved.call);
      return;
    }

    res.writeHead(200, { 'content-type': 'application/json', connection: 'close' });
    if (urlPath.includes('/models')) {
      res.end(JSON.stringify({ models: [{ name: 'models/gemini-2.5-flash' }], data: [] }));
      return;
    }
    res.end('{}');
  }

  private writeOpenAiResponsesSse(
    res: http.ServerResponse,
    turn: number,
    body: Record<string, unknown>,
    call: { name: string; namespace?: string; args: Record<string, unknown> } | null,
  ): void {
    const respId = `resp_${turn}`;
    const itemId = `item_${turn}`;
    const model = typeof body.model === 'string' ? body.model : 'gpt-5';
    res.writeHead(200, { 'content-type': 'text/event-stream', connection: 'close' });

    const events: unknown[] = [
      {
        type: 'response.created',
        response: { id: respId, object: 'response', status: 'in_progress', model },
      },
    ];
    if (call) {
      const fcItem = {
        id: itemId,
        type: 'function_call',
        status: 'completed',
        call_id: `call_${turn}`,
        name: call.name,
        ...(call.namespace ? { namespace: call.namespace } : {}),
        arguments: JSON.stringify(call.args),
      };
      events.push(
        {
          type: 'response.output_item.added',
          output_index: 0,
          item: { ...fcItem, status: 'in_progress', arguments: '' },
        },
        {
          type: 'response.function_call_arguments.delta',
          item_id: itemId,
          output_index: 0,
          delta: JSON.stringify(call.args),
        },
        {
          type: 'response.function_call_arguments.done',
          item_id: itemId,
          output_index: 0,
          arguments: JSON.stringify(call.args),
        },
        { type: 'response.output_item.done', output_index: 0, item: fcItem },
        {
          type: 'response.completed',
          response: {
            id: respId,
            object: 'response',
            status: 'completed',
            output: [fcItem],
            usage: { input_tokens: 10, output_tokens: 4, total_tokens: 14 },
          },
        },
      );
    } else {
      const msgItem = {
        id: itemId,
        type: 'message',
        role: 'assistant',
        status: 'completed',
        content: [{ type: 'output_text', text: 'ok' }],
      };
      events.push(
        {
          type: 'response.output_item.added',
          output_index: 0,
          item: {
            id: itemId,
            type: 'message',
            role: 'assistant',
            status: 'in_progress',
            content: [],
          },
        },
        {
          type: 'response.content_part.added',
          item_id: itemId,
          output_index: 0,
          content_index: 0,
          part: { type: 'output_text', text: '' },
        },
        {
          type: 'response.output_text.delta',
          item_id: itemId,
          output_index: 0,
          content_index: 0,
          delta: 'ok',
        },
        {
          type: 'response.output_text.done',
          item_id: itemId,
          output_index: 0,
          content_index: 0,
          text: 'ok',
        },
        { type: 'response.output_item.done', output_index: 0, item: msgItem },
        {
          type: 'response.completed',
          response: {
            id: respId,
            object: 'response',
            status: 'completed',
            output: [msgItem],
            usage: { input_tokens: 10, output_tokens: 1, total_tokens: 11 },
          },
        },
      );
    }
    for (const ev of events) {
      res.write(`event: ${(ev as { type: string }).type}\ndata: ${JSON.stringify(ev)}\n\n`);
    }
    res.end();
  }

  private writeAnthropicMessagesResponse(
    res: http.ServerResponse,
    turn: number,
    body: Record<string, unknown>,
    call: { name: string; args: Record<string, unknown> } | null,
  ): void {
    const model = typeof body.model === 'string' ? body.model : 'claude-sonnet-4-6';
    const msgId = `msg_${turn}`;
    const streaming = body.stream !== false;
    if (!streaming) {
      res.writeHead(200, { 'content-type': 'application/json', connection: 'close' });
      res.end(
        JSON.stringify({
          id: msgId,
          type: 'message',
          role: 'assistant',
          model,
          content: call
            ? [{ type: 'tool_use', id: `tu_${turn}`, name: call.name, input: call.args }]
            : [{ type: 'text', text: 'ok' }],
          stop_reason: call ? 'tool_use' : 'end_turn',
          usage: { input_tokens: 10, output_tokens: 2 },
        }),
      );
      return;
    }

    res.writeHead(200, { 'content-type': 'text/event-stream', connection: 'close' });
    const events: Array<{ type: string; [k: string]: unknown }> = [
      {
        type: 'message_start',
        message: {
          id: msgId,
          type: 'message',
          role: 'assistant',
          content: [],
          model,
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: 10, output_tokens: 1 },
        },
      },
      call
        ? {
            type: 'content_block_start',
            index: 0,
            content_block: { type: 'tool_use', id: `tu_${turn}`, name: call.name, input: {} },
          }
        : { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      call
        ? {
            type: 'content_block_delta',
            index: 0,
            delta: { type: 'input_json_delta', partial_json: JSON.stringify(call.args) },
          }
        : {
            type: 'content_block_delta',
            index: 0,
            delta: { type: 'text_delta', text: 'ok' },
          },
      { type: 'content_block_stop', index: 0 },
      {
        type: 'message_delta',
        delta: { stop_reason: call ? 'tool_use' : 'end_turn', stop_sequence: null },
        usage: { output_tokens: 2 },
      },
      { type: 'message_stop' },
    ];
    for (const ev of events) {
      res.write(`event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`);
    }
    res.end();
  }

  private writeGeminiResponse(
    res: http.ServerResponse,
    streaming: boolean,
    call: { name: string; args: Record<string, unknown> } | null,
  ): void {
    const payload = {
      candidates: [
        {
          content: {
            role: 'model',
            parts: call
              ? [{ functionCall: { name: call.name, args: call.args } }]
              : [{ text: 'ok' }],
          },
          ...(call ? {} : { finishReason: 'STOP' }),
        },
      ],
      usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 2, totalTokenCount: 12 },
    };
    if (!streaming) {
      res.writeHead(200, { 'content-type': 'application/json', connection: 'close' });
      res.end(JSON.stringify(payload));
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream', connection: 'close' });
    res.write(`data: ${JSON.stringify(payload)}\n\n`);
    res.end();
  }

  async start(): Promise<{ port: number; baseUrl: string; openAiBaseUrl: string }> {
    await new Promise<void>((resolve) => {
      this.server.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = this.server.address();
    if (!addr || typeof addr === 'string') {
      throw new Error('ModelCaptureServer failed to bind TCP port');
    }
    this.port = addr.port;
    return {
      port: this.port,
      baseUrl: `http://127.0.0.1:${this.port}`,
      openAiBaseUrl: `http://127.0.0.1:${this.port}/v1`,
    };
  }

  queuedCallsRemaining(): number {
    const queue = this.opts.toolCallQueue;
    if (queue === undefined) {
      return 0;
    }
    return Math.max(0, queue.length - this.queueIndex);
  }

  private resolveTurn(
    turn: number,
    extracted: { wireRefs: WireToolRef[]; resolvableRefs: WireToolRef[]; all: string[] },
    body: Record<string, unknown>,
  ): {
    call: { name: string; namespace?: string; args: Record<string, unknown> } | null;
    plannedResolution: 'forced' | 'inconclusive' | 'none';
  } {
    const queue = this.opts.toolCallQueue;
    if (queue !== undefined) {
      const transcript = JSON.stringify(body.input ?? body.messages ?? body.contents ?? {});
      if (
        this.queueAwaitingAck &&
        this.lastForcedName !== null &&
        transcript.includes(this.lastForcedName)
      ) {
        this.queueIndex += 1;
        this.queueAwaitingAck = false;
        this.lastForcedName = null;
      }
      const next = queue[this.queueIndex];
      const plan =
        next === undefined
          ? undefined
          : {
              turn,
              toolName: next.toolName,
              matchSubstring: next.matchSubstring,
              args: next.args,
            };
      const resolved = resolvePlan(plan, extracted);
      if (resolved.call !== null) {
        this.queueAwaitingAck = true;
        this.lastForcedName = resolved.call.name;
      }
      return resolved;
    }
    const plan = this.opts.toolCallPlans?.find((p) => p.turn === turn);
    return resolvePlan(plan, extracted);
  }

  getTurns(): CapturedModelTurn[] {
    return this.turns.map((t) => ({
      ...t,
      toolNames: [...t.toolNames],
      mcpToolNames: [...t.mcpToolNames],
      rawWireMcpToolNames: [...t.rawWireMcpToolNames],
    }));
  }

  clear(): void {
    this.turns.length = 0;
  }

  async close(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise<void>((resolve) => {
      this.server.close(() => resolve());
    });
  }
}
