/**
 * ea-x9 live model proxy. Importable without the vscode module.
 *
 * The host CLI talks to this proxy instead of the provider. The proxy holds
 * the only copy of the real key and injects it upstream, so the host process
 * tree and its MCP servers only ever see a placeholder. It paces upstream
 * requests to stay under free-tier rate limits, records every exchange
 * without any header, and stops on the first HTTP 429: that response and
 * every later request are answered locally with 429 and never sent upstream.
 * With `perMinuteRetries`, a 429 whose quota is per minute is waited out and
 * the same request resent instead; the host only ever sees the final answer.
 * With `inputTokens`, requests are also paced on estimated input tokens per
 * sliding minute, so a route with a small input-token quota never reaches it.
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
   * `local_block` named a model outside `allowModels` and was never sent;
   * `upstream_retried` was a per-minute 429, or a 503 (HTTP or in-stream) under `unavailableRetries`,
   * that the host never saw (the request was resent);
   * `local_budget` arrived after the episode budget was spent and was never sent;
   * `local_oversize` was estimated above the whole `inputTokens` minute and was never sent;
   * `local_abandoned` lost its client (the host gave up on it) before it was sent or resent;
   * `upstream_probe` was a GET, HEAD or OPTIONS naming no model (the host's
   * connectivity probe): sent unpaced and never charged to the budget.
   */
  route:
    | 'upstream'
    | 'local_stop'
    | 'upstream_error'
    | 'local_block'
    | 'upstream_retried'
    | 'local_budget'
    | 'local_oversize'
    | 'local_abandoned'
    | 'upstream_probe';
  /** Input tokens charged to the `inputTokens` window for this send; absent without it. */
  inputTokenCharge?: number;
  requestBody: unknown;
  responseText: string;
}

type ExchangeBase = Pick<
  ModelExchange,
  'seq' | 'arrivalWallMs' | 'method' | 'path' | 'model' | 'requestBody'
>;

export interface ModelProxyOptions {
  upstreamBase: string;
  auth: ProxyAuth;
  /** The real key; held in memory only. */
  apiKey: string;
  /** Minimum time between the starts of two upstream requests. */
  minIntervalMs: number;
  onRateLimited?: (exchange: ModelExchange) => void;
  /**
   * Models the route may reach. A request naming any other model is answered
   * locally with 403 and never sent, so a host cannot reach an unpinned model.
   */
  allowModels?: readonly string[];
  /**
   * How many times one request may be resent after a 429 whose quota is per
   * minute (a `PerMinute` quota id), waiting the provider's retry delay first.
   * Any other 429, or one past this count, stops the proxy. Default 0.
   */
  perMinuteRetries?: number;
  /**
   * Episode budget: once this many requests have been answered upstream, or
   * the provider-reported total tokens reach `tokens`, every later request is
   * answered locally and never sent.
   */
  budget?: { requests: number; tokens: number };
  onBudgetExceeded?: () => void;
  /**
   * Input-token pacing. Each send is charged ceil(body bytes / `bytesPerToken`)
   * tokens and waits until the charges still in the window plus its own fit under
   * `perMinute`. A charge stays in the window while its request is in flight and
   * for `windowMs` after its response ends. Every send is charged, 503s and
   * retried 429s included. A request whose own charge exceeds `perMinute` is
   * answered locally with 413 and never sent. A response reporting more prompt
   * tokens than the charge is an estimate error: the proxy stops as on a 429.
   */
  inputTokens?: InputTokenPacing;
  /**
   * How many times one request may be resent after an upstream 503, or a 200
   * stream cut off by an in-stream 503. Default 0.
   */
  unavailableRetries?: number;
  /** Called once when a response reports more prompt tokens than its `inputTokens` charge. */
  onEstimateError?: (exchange: ModelExchange) => void;
  /** Called with every exchange as it is recorded, resent attempts included. */
  onExchange?: (exchange: ModelExchange) => void;
  fetchImpl?: typeof fetch;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export interface InputTokenPacing {
  perMinute: number;
  bytesPerToken: number;
  /** Sliding window length; default 62 s, a margin over the provider's minute. */
  windowMs?: number;
  /**
   * Charges shared by every proxy on the same model quota (e.g. the episodes of
   * one run), so a new episode sees the previous one's recent sends.
   */
  window?: TokenWindow;
  /**
   * Tokens the provider counts per reported `promptTokenCount` token; default 1.
   * A send's counted tokens are estimated as reported x this.
   */
  countedPerPromptToken?: number;
  /**
   * The provider's own per-minute limit; default `perMinute`. A send whose counted
   * tokens exceed its charge x limit / perMinute is an estimate error: sends at that
   * ratio could fill the window past the limit.
   */
  limit?: number;
}

/** One send's input-token charge; `endMs` is null while the request is in flight. */
export interface TokenCharge {
  startMs: number;
  endMs: number | null;
  tokens: number;
}

export class TokenWindow {
  charges: TokenCharge[] = [];
}

/** How long pacing waits before rechecking when only an in-flight charge blocks a send. */
export const IN_FLIGHT_POLL_MS = 1000;

export const DEFAULT_TOKEN_WINDOW_MS = 62_000;

/** The pre-send charge of a request body under `inputTokens` pacing. */
export function estimateInputTokens(bodyBytes: number, bytesPerToken: number): number {
  return Math.ceil(bodyBytes / bytesPerToken);
}

/** The error code a provider wrote into a streamed response body that began with HTTP 200, or null. */
export function streamErrorCode(text: string): number | null {
  const code = /"error"\s*:\s*\{\s*"code"\s*:\s*(\d+)/.exec(text)?.[1];
  return code === undefined ? null : Number(code);
}

/** HTTP 503, or a 200 stream the provider cut off with an in-stream 503 (UNAVAILABLE). */
export function isUnavailable(status: number, text: string): boolean {
  return status === 503 || (status === 200 && streamErrorCode(text) === 503);
}

/** Provider-reported prompt tokens of one response (the last usageMetadata), or 0. */
export function promptTokensOf(text: string): number {
  const prompts = [...text.matchAll(/"promptTokenCount":\s*(\d+)/g)];
  return Number(prompts[prompts.length - 1]?.[1] ?? 0);
}

function chargeExpiry(c: TokenCharge, windowMs: number): number {
  return c.endMs === null ? Number.POSITIVE_INFINITY : c.endMs + windowMs;
}

/**
 * When a send of `charge` tokens may start at or after `now`, given earlier
 * charges, each held until `windowMs` after its response ended. Infinity when
 * the send must wait for a request still in flight.
 */
export function tokenSlotMs(
  charges: readonly TokenCharge[],
  charge: number,
  now: number,
  perMinute: number,
  windowMs: number,
): number {
  const live = charges
    .filter((c) => chargeExpiry(c, windowMs) > now)
    .sort((a, b) => chargeExpiry(a, windowMs) - chargeExpiry(b, windowMs));
  let inWindow = live.reduce((sum, c) => sum + c.tokens, 0);
  let at = now;
  for (const c of live) {
    if (inWindow + charge <= perMinute) break;
    inWindow -= c.tokens;
    at = chargeExpiry(c, windowMs);
  }
  return at;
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

const PROBE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/** Seconds to wait before resending, when a 429 names a per-minute quota; otherwise null. */
export function perMinuteRetryDelayMs(text: string): number | null {
  if (!/"quotaId"\s*:\s*"[^"]*PerMinute[^"]*"/.test(text)) return null;
  if (/"quotaId"\s*:\s*"[^"]*PerDay[^"]*"/.test(text)) return null;
  const delay = /"retryDelay"\s*:\s*"(\d+(?:\.\d+)?)s"/.exec(text);
  const seconds = delay?.[1] !== undefined ? Number(delay[1]) : 60;
  return Math.ceil(seconds * 1000) + 2000;
}

/** Provider-reported total tokens of one response (the last usageMetadata in a stream). */
export function totalTokensOf(text: string): number {
  const totals = [...text.matchAll(/"totalTokenCount":\s*(\d+)/g)];
  return Number(totals[totals.length - 1]?.[1] ?? 0);
}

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
  private spent = { requests: 0, tokens: 0 };
  /** Requests admitted against the request budget that are still queued or in flight. */
  private reserved = 0;
  private overBudget = false;
  private undercount = false;
  private closed = false;
  private chain: Promise<void> = Promise.resolve();
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;

  private readonly tokenWindow: TokenWindow;

  constructor(private readonly opts: ModelProxyOptions) {
    this.tokenWindow = opts.inputTokens?.window ?? new TokenWindow();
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

  /** A response reported more prompt tokens than its pre-send charge (stops the proxy). */
  get estimateUndercount(): boolean {
    return this.undercount;
  }

  get budgetExceeded(): boolean {
    return this.overBudget;
  }

  get usage(): { requests: number; tokens: number } {
    return { ...this.spent };
  }

  private record(exchange: ModelExchange): void {
    this.exchanges.push(exchange);
    this.opts.onExchange?.(exchange);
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

  /** Stops the server; requests still waiting for a pacing slot are dropped, never sent. */
  async close(): Promise<void> {
    this.closed = true;
    this.server.closeAllConnections();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  /**
   * Waits for this request's pacing slot; requests keep their arrival order.
   * Under `inputTokens`, returns the window entry charged for this send.
   */
  private pace(charge = 0, abandoned: () => boolean = () => false): Promise<TokenCharge | null> {
    const turn = this.chain.then(async () => {
      const wait = this.nextSlot - this.now();
      if (wait > 0) await this.sleep(wait);
      if (this.closed || abandoned()) return null;
      let entry: TokenCharge | null = null;
      const pacing = this.opts.inputTokens;
      if (pacing !== undefined) {
        const windowMs = pacing.windowMs ?? DEFAULT_TOKEN_WINDOW_MS;
        const tokenWindow = this.tokenWindow;
        for (;;) {
          if (this.closed || abandoned()) return null;
          const now = this.now();
          const at = tokenSlotMs(tokenWindow.charges, charge, now, pacing.perMinute, windowMs);
          if (at <= now) break;
          await this.sleep(Number.isFinite(at) ? at - now : IN_FLIGHT_POLL_MS);
        }
        const now = this.now();
        tokenWindow.charges = tokenWindow.charges.filter((c) => chargeExpiry(c, windowMs) > now);
        entry = { startMs: now, endMs: null, tokens: charge };
        tokenWindow.charges.push(entry);
      }
      this.nextSlot = this.now() + this.opts.minIntervalMs;
      return entry;
    });
    this.chain = turn.then(
      () => undefined,
      () => undefined,
    );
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
    const base = {
      seq,
      arrivalWallMs: this.now(),
      method: req.method ?? 'GET',
      path: urlPath,
      model: modelOf(urlPath, requestBody),
      requestBody,
    };
    const allow = this.opts.allowModels;
    if (allow !== undefined && base.model !== null && !allow.includes(base.model)) {
      const text = JSON.stringify({
        error: {
          code: 403,
          status: 'PERMISSION_DENIED',
          message: `ea-x9 harness: model ${base.model} is not pinned for this route; not sent upstream`,
        },
      });
      const at = this.now();
      this.record({
        ...base,
        startWallMs: at,
        endWallMs: at,
        status: 403,
        route: 'local_block',
        responseText: text,
      });
      res.writeHead(403, { 'content-type': 'application/json', connection: 'close' });
      res.end(text);
      return;
    }
    const probe = base.model === null && PROBE_METHODS.has(base.method);
    const pacing = probe ? undefined : this.opts.inputTokens;
    const charge = pacing !== undefined ? estimateInputTokens(raw.length, pacing.bytesPerToken) : 0;
    if (pacing !== undefined && charge > pacing.perMinute) {
      this.answerOversize(res, base, charge, pacing.perMinute);
      return;
    }
    const budget = this.opts.budget;
    // Requests are reserved on admission so concurrent requests cannot overshoot the
    // request budget. Tokens are only known from responses, so in-flight requests can
    // still overshoot the token budget by their own usage.
    if (
      !probe &&
      budget !== undefined &&
      (this.spent.requests + this.reserved >= budget.requests || this.spent.tokens >= budget.tokens)
    ) {
      this.answerBudgetSpent(res, base);
      return;
    }
    const charged = budget !== undefined && !probe;
    if (charged) this.reserved += 1;
    let clientGone = false;
    res.on('close', () => {
      if (!res.writableEnded) clientGone = true;
    });
    const abandoned = () => clientGone;
    let slot = !this.stopped && !probe ? await this.pace(charge, abandoned) : null;
    if (this.closed) {
      if (charged) this.reserved -= 1;
      return;
    }
    if (clientGone) {
      if (charged) this.reserved -= 1;
      this.recordAbandoned(base);
      return;
    }
    if (charged && this.spent.tokens >= budget.tokens) {
      this.reserved -= 1;
      this.answerBudgetSpent(res, base);
      return;
    }
    const startWallMs = this.now();
    if (this.stopped) {
      if (charged) this.reserved -= 1;
      const text = JSON.stringify({
        error: {
          code: 429,
          status: 'RESOURCE_EXHAUSTED',
          message: 'ea-x9 harness stopped after an upstream HTTP 429; not sent upstream',
        },
      });
      this.record({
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
    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(req.headers)) {
      if (DROP_REQUEST_HEADERS.has(name) || value === undefined) continue;
      headers[name] = Array.isArray(value) ? value.join(', ') : value;
    }
    if (this.opts.auth === 'x-goog-api-key') headers['x-goog-api-key'] = this.opts.apiKey;
    else headers.authorization = `Bearer ${this.opts.apiKey}`;
    const qs = query.toString();
    const target = `${this.opts.upstreamBase.replace(/\/$/, '')}${urlPath}${qs ? `?${qs}` : ''}`;
    let retries = this.opts.perMinuteRetries ?? 0;
    let unavailable = probe ? 0 : (this.opts.unavailableRetries ?? 0);
    let attemptStart = startWallMs;
    for (;;) {
      const sent = await this.send(target, req.method ?? 'GET', headers, raw);
      let undercount = false;
      if (slot !== null) {
        slot.endMs = this.now();
        const counted = Math.ceil(promptTokensOf(sent.text) * (pacing?.countedPerPromptToken ?? 1));
        const allowed =
          charge * ((pacing?.limit ?? pacing?.perMinute ?? 1) / (pacing?.perMinute ?? 1));
        undercount = counted > allowed;
        slot.tokens = Math.max(slot.tokens, counted);
      }
      const exchange: ModelExchange = {
        ...base,
        startWallMs: attemptStart,
        endWallMs: this.now(),
        status: sent.status,
        route: probe && sent.route === 'upstream' ? 'upstream_probe' : sent.route,
        responseText: redactModelText(sent.text),
        ...(slot !== null ? { inputTokenCharge: slot.tokens } : {}),
      };
      if (undercount) {
        this.undercount = true;
        this.stopped = true;
        this.finish(res, exchange, sent.contentType, sent.text, charged);
        this.opts.onEstimateError?.(exchange);
        return;
      }
      const delay = sent.status === 429 ? perMinuteRetryDelayMs(sent.text) : null;
      if (delay !== null && retries > 0) {
        retries -= 1;
        this.record({ ...exchange, route: 'upstream_retried' });
        this.nextSlot = Math.max(this.nextSlot, this.now() + delay);
        slot = await this.pace(charge, abandoned);
        if (this.closed) {
          if (charged) this.reserved -= 1;
          return;
        }
        if (clientGone) {
          if (charged) this.reserved -= 1;
          this.recordAbandoned(base);
          return;
        }
        attemptStart = this.now();
        continue;
      }
      if (sent.route === 'upstream' && isUnavailable(sent.status, sent.text) && unavailable > 0) {
        unavailable -= 1;
        this.record({ ...exchange, route: 'upstream_retried' });
        slot = await this.pace(charge, abandoned);
        if (this.closed) {
          if (charged) this.reserved -= 1;
          return;
        }
        if (clientGone) {
          if (charged) this.reserved -= 1;
          this.recordAbandoned(base);
          return;
        }
        attemptStart = this.now();
        continue;
      }
      this.finish(res, exchange, sent.contentType, sent.text, charged);
      return;
    }
  }

  private async send(
    target: string,
    method: string,
    headers: Record<string, string>,
    raw: Buffer,
  ): Promise<{ status: number; text: string; contentType: string; route: ModelExchange['route'] }> {
    try {
      const upstream = await this.fetchImpl(target, {
        method,
        headers,
        body: raw.length > 0 && method !== 'GET' ? new Uint8Array(raw) : undefined,
      });
      return {
        status: upstream.status,
        contentType: upstream.headers.get('content-type') ?? 'application/json',
        text: await upstream.text(),
        route: 'upstream',
      };
    } catch (error) {
      return {
        status: 502,
        contentType: 'application/json',
        text: JSON.stringify({ error: { message: (error as Error).message } }),
        route: 'upstream_error',
      };
    }
  }

  private recordAbandoned(base: ExchangeBase): void {
    const at = this.now();
    this.record({
      ...base,
      startWallMs: at,
      endWallMs: at,
      status: 499,
      route: 'local_abandoned',
      responseText: JSON.stringify({
        error: {
          message:
            'ea-x9 harness: the client closed the request before it was sent; not sent upstream',
        },
      }),
    });
  }

  private answerOversize(
    res: http.ServerResponse,
    base: ExchangeBase,
    charge: number,
    perMinute: number,
  ): void {
    const text = JSON.stringify({
      error: {
        code: 413,
        status: 'INVALID_ARGUMENT',
        message: `ea-x10 harness: request estimated at ${charge} input tokens, over the ${perMinute} per-minute pacing limit; not sent upstream`,
      },
    });
    const at = this.now();
    this.record({
      ...base,
      startWallMs: at,
      endWallMs: at,
      status: 413,
      route: 'local_oversize',
      responseText: text,
    });
    res.writeHead(413, { 'content-type': 'application/json', connection: 'close' });
    res.end(text);
  }

  private answerBudgetSpent(res: http.ServerResponse, base: ExchangeBase): void {
    const text = JSON.stringify({
      error: {
        code: 429,
        status: 'RESOURCE_EXHAUSTED',
        message: `ea-x10 harness: episode budget spent (${this.spent.requests} requests, ${this.spent.tokens} tokens); not sent upstream`,
      },
    });
    const at = this.now();
    this.record({
      ...base,
      startWallMs: at,
      endWallMs: at,
      status: 429,
      route: 'local_budget',
      responseText: text,
    });
    if (!this.overBudget) {
      this.overBudget = true;
      this.opts.onBudgetExceeded?.();
    }
    res.writeHead(429, { 'content-type': 'application/json', connection: 'close' });
    res.end(text);
  }

  private finish(
    res: http.ServerResponse,
    exchange: ModelExchange,
    contentType: string,
    text: string,
    charged: boolean,
  ): void {
    const status = exchange.status;
    this.record(exchange);
    if (charged) this.reserved -= 1;
    if (exchange.route === 'upstream') {
      this.spent.requests += 1;
      this.spent.tokens += totalTokensOf(text);
    }
    if (status === 429) {
      this.stopped = true;
      this.opts.onRateLimited?.(exchange);
    }
    res.writeHead(status, { 'content-type': contentType, connection: 'close' });
    res.end(text);
  }
}
