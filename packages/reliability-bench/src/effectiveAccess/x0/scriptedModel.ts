/**
 * Role-aware scripted model for ea-x0. Importable without the vscode module.
 * Speaks Anthropic Messages, OpenAI Responses and Gemini generateContent so
 * real host CLIs run full parent and child loops with no model API and no
 * spend. Each response is a pure function of the request transcript, so a
 * parent and several children sharing one endpoint are scripted
 * independently. Requests are handled concurrently; nothing is serialized.
 */

import http from 'node:http';
import type { Duplex } from 'node:stream';
import { extractRequestView, type RequestView, type WireKind } from './wire';

export interface ScriptedToolCall {
  name: string;
  namespace?: string;
  args: Record<string, unknown>;
}

export type ScriptAction =
  | { kind: 'tools'; calls: ScriptedToolCall[]; delayMs?: number }
  | { kind: 'text'; text: string; delayMs?: number };

export interface ModelRequestRecord {
  seq: number;
  wire: WireKind;
  path: string;
  role: string | null;
  startMs: number;
  endMs: number;
  offeredTools: string[];
  action: ScriptAction;
  transcriptTail: string;
}

export type ScriptFn = (view: RequestView) => ScriptAction;

export interface ScriptedModelOptions {
  script: ScriptFn;
  /** Called with every raw request body; used to dump tool schemas during setup. */
  onRawRequest?: (seq: number, path: string, body: unknown) => void;
  onUpgrade?: (socket: Duplex) => void;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class ScriptedModelServer {
  private readonly server: http.Server;
  private readonly records: ModelRequestRecord[] = [];
  private seq = 0;
  private readonly t0 = Date.now();

  constructor(private readonly opts: ScriptedModelOptions) {
    this.server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        void this.handle(req, res, Buffer.concat(chunks).toString('utf8')).catch(() => {
          if (!res.headersSent) {
            res.writeHead(500);
          }
          res.end();
        });
      });
    });
    if (opts.onUpgrade) {
      const onUpgrade = opts.onUpgrade;
      this.server.on('upgrade', (_req, socket: Duplex) => onUpgrade(socket));
    }
  }

  private now(): number {
    return Date.now() - this.t0;
  }

  private async handle(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    raw: string,
  ): Promise<void> {
    const urlPath = req.url ?? '/';
    let body: Record<string, unknown> = {};
    try {
      const parsed: unknown = raw.trim() ? JSON.parse(raw) : {};
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
        body = parsed as Record<string, unknown>;
      }
    } catch {
      body = {};
    }
    const wire: WireKind | null = urlPath.includes('/responses')
      ? 'openai-responses'
      : urlPath.includes('/v1/messages') && !urlPath.includes('count_tokens')
        ? 'anthropic-messages'
        : urlPath.includes('streamGenerateContent') || urlPath.includes(':generateContent')
          ? 'gemini-generate'
          : null;
    if (wire === null) {
      res.writeHead(200, { 'content-type': 'application/json', connection: 'close' });
      if (urlPath.includes('count_tokens')) {
        res.end(JSON.stringify({ input_tokens: 10 }));
        return;
      }
      res.end(
        urlPath.includes('/models')
          ? JSON.stringify({ models: [{ name: 'models/gemini-2.5-flash' }], data: [] })
          : '{}',
      );
      return;
    }
    this.seq += 1;
    const seq = this.seq;
    this.opts.onRawRequest?.(seq, urlPath, body);
    const startMs = this.now();
    const view = extractRequestView(wire, body);
    const action = this.opts.script(view);
    if (action.delayMs !== undefined && action.delayMs > 0) {
      await sleep(action.delayMs);
    }
    if (wire === 'anthropic-messages') {
      this.writeAnthropic(res, seq, body, action);
    } else if (wire === 'openai-responses') {
      this.writeOpenAi(res, seq, body, action);
    } else {
      this.writeGemini(res, urlPath.includes('streamGenerateContent'), action);
    }
    this.records.push({
      seq,
      wire,
      path: urlPath.split('?')[0] ?? urlPath,
      role: view.role,
      startMs,
      endMs: this.now(),
      offeredTools: view.offeredTools,
      action,
      transcriptTail: view.transcript.slice(-6000),
    });
  }

  private writeAnthropic(
    res: http.ServerResponse,
    seq: number,
    body: Record<string, unknown>,
    action: ScriptAction,
  ): void {
    const model = typeof body.model === 'string' ? body.model : 'claude-sonnet-4-6';
    type Block =
      | { type: 'tool_use'; id: string; name: string; input: Record<string, unknown> }
      | { type: 'text'; text: string };
    const blocks: Block[] =
      action.kind === 'tools'
        ? action.calls.map((call, index) => ({
            type: 'tool_use' as const,
            id: `toolu_${seq}_${index}`,
            name: call.name,
            input: call.args,
          }))
        : [{ type: 'text' as const, text: action.text }];
    const stopReason = action.kind === 'tools' ? 'tool_use' : 'end_turn';
    if (body.stream === false) {
      res.writeHead(200, { 'content-type': 'application/json', connection: 'close' });
      res.end(
        JSON.stringify({
          id: `msg_${seq}`,
          type: 'message',
          role: 'assistant',
          model,
          content: blocks,
          stop_reason: stopReason,
          usage: { input_tokens: 10, output_tokens: 2 },
        }),
      );
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream', connection: 'close' });
    const events: Array<Record<string, unknown>> = [
      {
        type: 'message_start',
        message: {
          id: `msg_${seq}`,
          type: 'message',
          role: 'assistant',
          content: [],
          model,
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: 10, output_tokens: 1 },
        },
      },
    ];
    blocks.forEach((block, index) => {
      if (block.type === 'tool_use') {
        events.push({
          type: 'content_block_start',
          index,
          content_block: { ...block, input: {} },
        });
        events.push({
          type: 'content_block_delta',
          index,
          delta: { type: 'input_json_delta', partial_json: JSON.stringify(block.input) },
        });
      } else {
        events.push({
          type: 'content_block_start',
          index,
          content_block: { type: 'text', text: '' },
        });
        events.push({
          type: 'content_block_delta',
          index,
          delta: { type: 'text_delta', text: block.text },
        });
      }
      events.push({ type: 'content_block_stop', index });
    });
    events.push(
      {
        type: 'message_delta',
        delta: { stop_reason: stopReason, stop_sequence: null },
        usage: { output_tokens: 2 },
      },
      { type: 'message_stop' },
    );
    for (const event of events) {
      res.write(`event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`);
    }
    res.end();
  }

  private writeOpenAi(
    res: http.ServerResponse,
    seq: number,
    body: Record<string, unknown>,
    action: ScriptAction,
  ): void {
    const model = typeof body.model === 'string' ? body.model : 'gpt-5';
    const respId = `resp_${seq}`;
    res.writeHead(200, { 'content-type': 'text/event-stream', connection: 'close' });
    const items: Array<Record<string, unknown>> =
      action.kind === 'tools'
        ? action.calls.map((call, index) => ({
            id: `fc_${seq}_${index}`,
            type: 'function_call',
            status: 'completed',
            call_id: `call_${seq}_${index}`,
            name: call.name,
            ...(call.namespace ? { namespace: call.namespace } : {}),
            arguments: JSON.stringify(call.args),
          }))
        : [
            {
              id: `msg_${seq}`,
              type: 'message',
              role: 'assistant',
              status: 'completed',
              content: [{ type: 'output_text', text: action.text, annotations: [] }],
            },
          ];
    const events: Array<Record<string, unknown>> = [
      {
        type: 'response.created',
        response: { id: respId, object: 'response', status: 'in_progress', model },
      },
    ];
    items.forEach((item, index) => {
      events.push({ type: 'response.output_item.added', output_index: index, item });
      events.push({ type: 'response.output_item.done', output_index: index, item });
    });
    events.push({
      type: 'response.completed',
      response: {
        id: respId,
        object: 'response',
        status: 'completed',
        model,
        output: items,
        usage: { input_tokens: 10, output_tokens: 4, total_tokens: 14 },
      },
    });
    for (const event of events) {
      res.write(`event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`);
    }
    res.end();
  }

  private writeGemini(res: http.ServerResponse, streaming: boolean, action: ScriptAction): void {
    const parts =
      action.kind === 'tools'
        ? action.calls.map((call) => ({ functionCall: { name: call.name, args: call.args } }))
        : [{ text: action.text }];
    const payload = {
      candidates: [{ content: { role: 'model', parts }, finishReason: 'STOP', index: 0 }],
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

  async start(): Promise<{ baseUrl: string; openAiBaseUrl: string }> {
    await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', () => resolve()));
    const addr = this.server.address();
    if (addr === null || typeof addr === 'string') {
      throw new Error('scripted model failed to bind a TCP port');
    }
    return {
      baseUrl: `http://127.0.0.1:${addr.port}`,
      openAiBaseUrl: `http://127.0.0.1:${addr.port}/v1`,
    };
  }

  getRecords(): ModelRequestRecord[] {
    return this.records.map((record) => ({ ...record }));
  }

  async close(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }
}
