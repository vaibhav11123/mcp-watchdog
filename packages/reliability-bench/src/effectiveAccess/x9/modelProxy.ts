/**
 * ea-x9 live model proxy. Importable without the vscode module.
 *
 * The host CLI talks to this proxy instead of the provider. The proxy holds
 * the only copy of the real key and injects it upstream, so the host process
 * tree and its MCP servers only ever see a placeholder. It paces upstream
 * requests to stay under free-tier rate limits, records every exchange
 * without any header, and stops on the first HTTP 429: that response and
 * every later request are answered locally with 429 and never sent upstream.
 */

import http from 'node:http';

export type ProxyAuth = 'x-goog-api-key' | 'bearer';

export interface ModelExchange {
  seq: number;
  method: string;
  /** Path without the query string, so no key-bearing query is ever kept. */
  path: string;
  model: string | null;
  /** When the request reached the proxy, before pacing; absent in captures that predate it. */
  arrivalWallMs?: number;
  startWallMs: number;
  endWallMs: number;
  status: number;
  /**
   * `upstream` was sent to the provider; `local_stop` was answered here after a 429;
   * `budget_stop` was answered here because the unit's request budget was spent.
   */
  route: 'upstream' | 'local_stop' | 'upstream_error' | 'budget_stop';
  requestBody: unknown;
  responseText: string;
}

export interface ModelProxyOptions {
  upstreamBase: string;
  auth: ProxyAuth;
  /** The real key; held in memory only. */
  apiKey: string;
  /** Minimum time between the starts of two upstream requests. */
  minIntervalMs: number;
  /** Upstream requests allowed; later requests are answered locally with HTTP 400. */
  maxUpstreamRequests?: number;
  onRateLimited?: (exchange: ModelExchange) => void;
  fetchImpl?: typeof fetch;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

const DROP_REQUEST_HEADERS = new Set([
  'host',
  'connection',
  'content-length',
  'x-goog-api-key',
  'authorization',
  'accept-encoding',
  'transfer-encoding',
]);

function modelOf(urlPath: string, body: unknown): string | null {
  const gemini = /\/models\/([^:/?]+)/.exec(urlPath);
  if (gemini?.[1] !== undefined) return gemini[1];
  if (body !== null && typeof body === 'object' && 'model' in body) {
    const model = (body as { model?: unknown }).model;
    if (typeof model === 'string') return model;
  }
  return null;
}

/** Drops the opaque thought-signature blobs Gemini returns; they carry no evidence. */
export function redactModelText(text: string): string {
  return text.replace(/("thoughtSignature"\s*:\s*")[^"]*(")/g, '$1<redacted>$2');
}

export class ModelProxy {
  private readonly server: http.Server;
  private readonly exchanges: ModelExchange[] = [];
  private seq = 0;
  private nextSlot = 0;
  private stopped = false;
  private upstreamSent = 0;
  private budgetSpent = false;
  private chain: Promise<void> = Promise.resolve();
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(private readonly opts: ModelProxyOptions) {
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.now = opts.now ?? Date.now;
    this.sleep = opts.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        void this.handle(req, res, Buffer.concat(chunks)).catch(() => {
          if (!res.headersSent) res.writeHead(502);
          res.end();
        });
      });
    });
  }

  get rateLimited(): boolean {
    return this.stopped;
  }

  get budgetExhausted(): boolean {
    return this.budgetSpent;
  }

  getExchanges(): ModelExchange[] {
    return [...this.exchanges];
  }

  async start(): Promise<string> {
    await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', resolve));
    const address = this.server.address();
    if (address === null || typeof address === 'string') throw new Error('proxy has no port');
    return `http://127.0.0.1:${address.port}`;
  }

  async close(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  /** Waits for this request's pacing slot; requests keep their arrival order. */
  private pace(): Promise<void> {
    const turn = this.chain.then(async () => {
      const wait = this.nextSlot - this.now();
      if (wait > 0) await this.sleep(wait);
      this.nextSlot = this.now() + this.opts.minIntervalMs;
    });
    this.chain = turn.catch(() => undefined);
    return turn;
  }

  async handle(req: http.IncomingMessage, res: http.ServerResponse, raw: Buffer): Promise<void> {
    const url = req.url ?? '/';
    const urlPath = url.split('?')[0] ?? url;
    const query = new URLSearchParams(url.includes('?') ? url.slice(url.indexOf('?') + 1) : '');
    query.delete('key');
    let requestBody: unknown = null;
    try {
      requestBody = raw.length > 0 ? JSON.parse(raw.toString('utf8')) : null;
    } catch {
      requestBody = { unparsed: raw.length };
    }
    this.seq += 1;
    const seq = this.seq;
    const arrivalWallMs = this.now();
    const base = {
      seq,
      arrivalWallMs,
      method: req.method ?? 'GET',
      path: urlPath,
      model: modelOf(urlPath, requestBody),
      requestBody,
    };
    if (!this.stopped) await this.pace();
    const startWallMs = this.now();
    if (this.stopped) {
      const text = JSON.stringify({
        error: {
          code: 429,
          status: 'RESOURCE_EXHAUSTED',
          message: 'ea-x9 harness stopped after an upstream HTTP 429; not sent upstream',
        },
      });
      this.exchanges.push({
        ...base,
        startWallMs,
        endWallMs: this.now(),
        status: 429,
        route: 'local_stop',
        responseText: text,
      });
      res.writeHead(429, { 'content-type': 'application/json', connection: 'close' });
      res.end(text);
      return;
    }
    const cap = this.opts.maxUpstreamRequests;
    if (cap !== undefined && this.upstreamSent >= cap) {
      this.budgetSpent = true;
      const text = JSON.stringify({
        error: {
          code: 400,
          status: 'FAILED_PRECONDITION',
          message: `harness request budget of ${cap} model requests is spent; not sent upstream`,
        },
      });
      this.exchanges.push({
        ...base,
        startWallMs,
        endWallMs: this.now(),
        status: 400,
        route: 'budget_stop',
        responseText: text,
      });
      res.writeHead(400, { 'content-type': 'application/json', connection: 'close' });
      res.end(text);
      return;
    }
    this.upstreamSent += 1;
    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(req.headers)) {
      if (DROP_REQUEST_HEADERS.has(name) || value === undefined) continue;
      headers[name] = Array.isArray(value) ? value.join(', ') : value;
    }
    if (this.opts.auth === 'x-goog-api-key') headers['x-goog-api-key'] = this.opts.apiKey;
    else headers.authorization = `Bearer ${this.opts.apiKey}`;
    const qs = query.toString();
    const target = `${this.opts.upstreamBase.replace(/\/$/, '')}${urlPath}${qs ? `?${qs}` : ''}`;
    let status = 502;
    let text = '';
    let contentType = 'application/json';
    let route: ModelExchange['route'] = 'upstream';
    try {
      const upstream = await this.fetchImpl(target, {
        method: req.method ?? 'GET',
        headers,
        body: raw.length > 0 && req.method !== 'GET' ? new Uint8Array(raw) : undefined,
      });
      status = upstream.status;
      contentType = upstream.headers.get('content-type') ?? contentType;
      text = await upstream.text();
    } catch (error) {
      route = 'upstream_error';
      text = JSON.stringify({ error: { message: (error as Error).message } });
    }
    const exchange: ModelExchange = {
      ...base,
      startWallMs,
      endWallMs: this.now(),
      status,
      route,
      responseText: redactModelText(text),
    };
    this.exchanges.push(exchange);
    if (status === 429) {
      this.stopped = true;
      this.opts.onRateLimited?.(exchange);
    }
    res.writeHead(status, { 'content-type': contentType, connection: 'close' });
    res.end(text);
  }
}
