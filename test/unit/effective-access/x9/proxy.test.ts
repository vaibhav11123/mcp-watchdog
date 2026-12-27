import { afterEach, describe, expect, it } from 'vitest';
import {
  ModelProxy,
  estimateInputTokens,
  isUnavailable,
  perMinuteRetryDelayMs,
  promptTokensOf,
  redactModelText,
  tokenSlotMs,
  TokenWindow,
  totalTokensOf,
} from '../../../../packages/reliability-bench/src/effectiveAccess/x9/modelProxy';
import { exchangeLine } from '../../../../packages/reliability-bench/src/effectiveAccess/x9/runner';

const KEY = 'real-key-value-0123456789';

interface Seen {
  url: string;
  headers: Record<string, string>;
  body: string;
}

function stubUpstream(statuses: number[]): { fetchImpl: typeof fetch; seen: Seen[] } {
  const seen: Seen[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const body = init?.body === undefined ? '' : Buffer.from(init.body as Uint8Array).toString();
    seen.push({ url: String(input), headers, body });
    const status = statuses[seen.length - 1] ?? 200;
    return new Response(
      JSON.stringify({
        candidates: [{ content: { parts: [{ text: 'ok', thoughtSignature: 'opaque-blob' }] } }],
      }),
      { status, headers: { 'content-type': 'application/json' } },
    );
  }) as typeof fetch;
  return { fetchImpl, seen };
}

let proxy: ModelProxy | null = null;
afterEach(async () => {
  await proxy?.close();
  proxy = null;
});

async function post(base: string, urlPath: string, headers: Record<string, string> = {}) {
  return fetch(`${base}${urlPath}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'hi' }] }] }),
  });
}

describe('ea-x9 model proxy', () => {
  it('injects the real key upstream and keeps it out of every record', async () => {
    const { fetchImpl, seen } = stubUpstream([200]);
    proxy = new ModelProxy({
      upstreamBase: 'https://provider.invalid',
      auth: 'x-goog-api-key',
      apiKey: KEY,
      minIntervalMs: 0,
      fetchImpl,
    });
    const base = await proxy.start();
    const res = await post(
      base,
      '/v1beta/models/gemini-x:streamGenerateContent?alt=sse&key=placeholder',
      { 'x-goog-api-key': 'placeholder', authorization: 'Bearer placeholder' },
    );
    expect(res.status).toBe(200);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.headers['x-goog-api-key']).toBe(KEY);
    expect(seen[0]?.headers.authorization).toBeUndefined();
    expect(seen[0]?.url).toBe(
      'https://provider.invalid/v1beta/models/gemini-x:streamGenerateContent?alt=sse',
    );
    const [exchange] = proxy.getExchanges();
    expect(exchange?.model).toBe('gemini-x');
    expect(exchange?.path).toBe('/v1beta/models/gemini-x:streamGenerateContent');
    expect(exchange?.responseText).toContain('"thoughtSignature":"<redacted>"');
    const stored = JSON.stringify(proxy.getExchanges());
    expect(stored).not.toContain(KEY);
    expect(stored).not.toContain('placeholder');
  });

  it('uses a bearer header for OpenAI-compatible providers', async () => {
    const { fetchImpl, seen } = stubUpstream([200]);
    proxy = new ModelProxy({
      upstreamBase: 'https://provider.invalid/',
      auth: 'bearer',
      apiKey: KEY,
      minIntervalMs: 0,
      fetchImpl,
    });
    const base = await proxy.start();
    await post(base, '/openai/v1/responses', { authorization: 'Bearer placeholder' });
    expect(seen[0]?.headers.authorization).toBe(`Bearer ${KEY}`);
    expect(seen[0]?.headers['x-goog-api-key']).toBeUndefined();
    expect(seen[0]?.url).toBe('https://provider.invalid/openai/v1/responses');
  });

  it('stops on the first 429: later requests are answered locally and never sent upstream', async () => {
    const { fetchImpl, seen } = stubUpstream([200, 429, 200]);
    const limited: number[] = [];
    proxy = new ModelProxy({
      upstreamBase: 'https://provider.invalid',
      auth: 'x-goog-api-key',
      apiKey: KEY,
      minIntervalMs: 0,
      fetchImpl,
      onRateLimited: (exchange) => limited.push(exchange.seq),
    });
    const base = await proxy.start();
    expect((await post(base, '/v1beta/models/m:generateContent')).status).toBe(200);
    expect((await post(base, '/v1beta/models/m:generateContent')).status).toBe(429);
    expect(proxy.rateLimited).toBe(true);
    expect((await post(base, '/v1beta/models/m:generateContent')).status).toBe(429);
    expect(seen).toHaveLength(2);
    expect(limited).toEqual([2]);
    expect(proxy.getExchanges().map((e) => e.route)).toEqual([
      'upstream',
      'upstream',
      'local_stop',
    ]);
  });

  it('paces upstream requests to the minimum interval in arrival order', async () => {
    const { fetchImpl } = stubUpstream([]);
    let clock = 1_000;
    const waits: number[] = [];
    proxy = new ModelProxy({
      upstreamBase: 'https://provider.invalid',
      auth: 'x-goog-api-key',
      apiKey: KEY,
      minIntervalMs: 6_000,
      fetchImpl,
      now: () => clock,
      sleep: async (ms) => {
        waits.push(ms);
        clock += ms;
      },
    });
    const base = await proxy.start();
    await post(base, '/v1beta/models/m:generateContent');
    clock += 1_000;
    await post(base, '/v1beta/models/m:generateContent');
    await post(base, '/v1beta/models/m:generateContent');
    expect(waits).toEqual([5_000, 6_000]);
    const starts = proxy.getExchanges().map((e) => e.startWallMs);
    expect(starts).toEqual([1_000, 7_000, 13_000]);
    const arrivals = proxy.getExchanges().map((e) => e.arrivalWallMs);
    expect(arrivals).toEqual([1_000, 2_000, 7_000]);
  });

  it('records a network failure as upstream_error without a key', async () => {
    const fetchImpl = (async () => {
      throw new Error('getaddrinfo ENOTFOUND provider.invalid');
    }) as typeof fetch;
    proxy = new ModelProxy({
      upstreamBase: 'https://provider.invalid',
      auth: 'bearer',
      apiKey: KEY,
      minIntervalMs: 0,
      fetchImpl,
    });
    const base = await proxy.start();
    expect((await post(base, '/v1/responses')).status).toBe(502);
    expect(proxy.getExchanges()[0]?.route).toBe('upstream_error');
    expect(proxy.rateLimited).toBe(false);
  });

  it('redacts thought signatures only', () => {
    expect(redactModelText('{"thoughtSignature":"abc","text":"keep"}')).toBe(
      '{"thoughtSignature":"<redacted>","text":"keep"}',
    );
  });
});

function quota429(quotaId: string, retryDelay = '23s'): string {
  return JSON.stringify({
    error: {
      code: 429,
      status: 'RESOURCE_EXHAUSTED',
      details: [
        { '@type': 'type.googleapis.com/google.rpc.QuotaFailure', violations: [{ quotaId }] },
        { '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay },
      ],
    },
  });
}

function scriptedUpstream(replies: Array<{ status: number; body: string }>): {
  fetchImpl: typeof fetch;
  calls: () => number;
} {
  let count = 0;
  const fetchImpl = (async () => {
    const reply = replies[count] ?? { status: 200, body: '{"ok":true}' };
    count += 1;
    return new Response(reply.body, {
      status: reply.status,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;
  return { fetchImpl, calls: () => count };
}

describe('ea-x10 model proxy options', () => {
  it('answers an unpinned model locally and never sends it', async () => {
    const { fetchImpl, calls } = scriptedUpstream([]);
    proxy = new ModelProxy({
      upstreamBase: 'https://provider.invalid',
      auth: 'x-goog-api-key',
      apiKey: KEY,
      minIntervalMs: 0,
      allowModels: ['pinned-model'],
      fetchImpl,
    });
    const base = await proxy.start();
    expect((await post(base, '/v1beta/models/other-model:generateContent')).status).toBe(403);
    expect((await post(base, '/v1beta/models/pinned-model:generateContent')).status).toBe(200);
    expect(calls()).toBe(1);
    expect(proxy.getExchanges().map((e) => e.route)).toEqual(['local_block', 'upstream']);
    expect(JSON.stringify(proxy.getExchanges())).not.toContain(KEY);
  });

  it('reads the retry delay of per-minute quotas only', () => {
    expect(
      perMinuteRetryDelayMs(quota429('GenerateRequestsPerMinutePerProjectPerModel-FreeTier')),
    ).toBe(25000);
    expect(
      perMinuteRetryDelayMs(quota429('GenerateRequestsPerDayPerProjectPerModel-FreeTier')),
    ).toBeNull();
    expect(perMinuteRetryDelayMs('{"error":{"code":429}}')).toBeNull();
  });

  it('waits out a per-minute 429 and resends; the host sees only the answer', async () => {
    const { fetchImpl, calls } = scriptedUpstream([
      { status: 429, body: quota429('GenerateRequestsPerMinutePerProjectPerModel-FreeTier', '5s') },
      { status: 200, body: '{"ok":true}' },
    ]);
    let clock = 0;
    const slept: number[] = [];
    proxy = new ModelProxy({
      upstreamBase: 'https://provider.invalid',
      auth: 'x-goog-api-key',
      apiKey: KEY,
      minIntervalMs: 0,
      perMinuteRetries: 3,
      fetchImpl,
      now: () => clock,
      sleep: async (ms) => {
        slept.push(ms);
        clock += ms;
      },
    });
    const base = await proxy.start();
    const res = await post(base, '/v1beta/models/m:generateContent');
    expect(res.status).toBe(200);
    expect(calls()).toBe(2);
    expect(slept).toEqual([7000]);
    expect(proxy.rateLimited).toBe(false);
    expect(proxy.getExchanges().map((e) => [e.status, e.route])).toEqual([
      [429, 'upstream_retried'],
      [200, 'upstream'],
    ]);
  });

  it('stops on a daily 429 and once the per-minute retries are spent', async () => {
    const daily = scriptedUpstream([
      { status: 429, body: quota429('GenerateRequestsPerDayPerProjectPerModel-FreeTier') },
    ]);
    proxy = new ModelProxy({
      upstreamBase: 'https://provider.invalid',
      auth: 'x-goog-api-key',
      apiKey: KEY,
      minIntervalMs: 0,
      perMinuteRetries: 3,
      fetchImpl: daily.fetchImpl,
      sleep: async () => undefined,
    });
    let base = await proxy.start();
    expect((await post(base, '/v1beta/models/m:generateContent')).status).toBe(429);
    expect(proxy.rateLimited).toBe(true);
    await proxy.close();

    const minute = quota429('GenerateRequestsPerMinutePerProjectPerModel-FreeTier', '1s');
    const spent = scriptedUpstream([
      { status: 429, body: minute },
      { status: 429, body: minute },
    ]);
    proxy = new ModelProxy({
      upstreamBase: 'https://provider.invalid',
      auth: 'x-goog-api-key',
      apiKey: KEY,
      minIntervalMs: 0,
      perMinuteRetries: 1,
      fetchImpl: spent.fetchImpl,
      sleep: async () => undefined,
    });
    base = await proxy.start();
    expect((await post(base, '/v1beta/models/m:generateContent')).status).toBe(429);
    expect(spent.calls()).toBe(2);
    expect(proxy.rateLimited).toBe(true);
  });

  it('reads the last provider-reported total of a streamed response', () => {
    const stream = [
      'data: {"usageMetadata":{"promptTokenCount":10,"totalTokenCount":12}}',
      'data: {"usageMetadata":{"promptTokenCount":10,"totalTokenCount":57}}',
    ].join('\n\n');
    expect(totalTokensOf(stream)).toBe(57);
    expect(totalTokensOf('{"ok":true}')).toBe(0);
  });

  it('answers locally once the episode budget is spent and reports it once', async () => {
    const usage = '{"usageMetadata":{"totalTokenCount":400}}';
    const { fetchImpl, calls } = scriptedUpstream([
      { status: 200, body: usage },
      { status: 200, body: usage },
      { status: 200, body: usage },
    ]);
    let exceeded = 0;
    proxy = new ModelProxy({
      upstreamBase: 'https://provider.invalid',
      auth: 'x-goog-api-key',
      apiKey: KEY,
      minIntervalMs: 0,
      budget: { requests: 10, tokens: 800 },
      onBudgetExceeded: () => (exceeded += 1),
      fetchImpl,
    });
    const base = await proxy.start();
    expect((await post(base, '/v1beta/models/m:generateContent')).status).toBe(200);
    expect((await post(base, '/v1beta/models/m:generateContent')).status).toBe(200);
    expect(proxy.budgetExceeded).toBe(false);
    expect((await post(base, '/v1beta/models/m:generateContent')).status).toBe(429);
    expect((await post(base, '/v1beta/models/m:generateContent')).status).toBe(429);
    expect(calls()).toBe(2);
    expect(exceeded).toBe(1);
    expect(proxy.budgetExceeded).toBe(true);
    expect(proxy.rateLimited).toBe(false);
    expect(proxy.usage).toEqual({ requests: 2, tokens: 800 });
    expect(proxy.getExchanges().map((e) => e.route)).toEqual([
      'upstream',
      'upstream',
      'local_budget',
      'local_budget',
    ]);
  });

  it('forwards a model-less probe unpaced and never charges it to the budget', async () => {
    const { fetchImpl, seen } = stubUpstream([404, 200, 404, 404]);
    let clock = 0;
    const slept: number[] = [];
    proxy = new ModelProxy({
      upstreamBase: 'https://provider.invalid',
      auth: 'x-goog-api-key',
      apiKey: KEY,
      minIntervalMs: 10_000,
      budget: { requests: 1, tokens: 1_000_000 },
      fetchImpl,
      now: () => clock,
      sleep: async (ms) => {
        slept.push(ms);
        clock += ms;
      },
    });
    const base = await proxy.start();
    expect((await fetch(`${base}/`, { method: 'HEAD' })).status).toBe(404);
    expect((await post(base, '/v1beta/models/m:generateContent')).status).toBe(200);
    expect((await fetch(`${base}/`, { method: 'HEAD' })).status).toBe(404);
    expect((await fetch(`${base}/`, { method: 'HEAD' })).status).toBe(404);
    expect(seen).toHaveLength(4);
    expect(slept).toEqual([]);
    expect(proxy.usage.requests).toBe(1);
    expect(proxy.budgetExceeded).toBe(false);
    expect(proxy.getExchanges().map((e) => e.route)).toEqual([
      'upstream_probe',
      'upstream',
      'upstream_probe',
      'upstream_probe',
    ]);
    expect((await post(base, '/v1beta/models/m:generateContent')).status).toBe(429);
    expect(proxy.budgetExceeded).toBe(true);
  });

  it('caps requests independently of tokens', async () => {
    const { fetchImpl, calls } = scriptedUpstream([]);
    proxy = new ModelProxy({
      upstreamBase: 'https://provider.invalid',
      auth: 'x-goog-api-key',
      apiKey: KEY,
      minIntervalMs: 0,
      budget: { requests: 1, tokens: 1_000_000 },
      fetchImpl,
    });
    const base = await proxy.start();
    expect((await post(base, '/v1beta/models/m:generateContent')).status).toBe(200);
    expect((await post(base, '/v1beta/models/m:generateContent')).status).toBe(429);
    expect(calls()).toBe(1);
    expect(proxy.budgetExceeded).toBe(true);
  });
});

function clocked(): { now: () => number; sleep: (ms: number) => Promise<void>; slept: number[] } {
  let clock = 0;
  const slept: number[] = [];
  return {
    now: () => clock,
    sleep: async (ms) => {
      slept.push(ms);
      clock += ms;
    },
    slept,
  };
}

async function postBytes(base: string, bytes: number): Promise<number> {
  const pad = 'x'.repeat(Math.max(0, bytes - 52));
  const body = JSON.stringify({ contents: [{ role: 'user', parts: [{ text: pad }] }] });
  expect(body.length).toBe(bytes);
  const res = await fetch(`${base}/v1beta/models/m:generateContent`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body,
  });
  return res.status;
}

describe('input-token pacing', () => {
  it('finds the earliest start that fits the window, holding charges until their response ends', () => {
    const done = (endMs: number, tokens: number) => ({ startMs: endMs, endMs, tokens });
    expect(tokenSlotMs([], 9000, 0, 16000, 60_000)).toBe(0);
    expect(tokenSlotMs([done(0, 9000)], 7000, 10_000, 16000, 60_000)).toBe(10_000);
    expect(tokenSlotMs([done(0, 9000)], 7001, 10_000, 16000, 60_000)).toBe(60_000);
    expect(
      tokenSlotMs([done(0, 6000), done(5000, 6000), done(9000, 3000)], 8000, 10_000, 16000, 60_000),
    ).toBe(65_000);
    expect(tokenSlotMs([done(0, 9000)], 1, 60_000, 16000, 60_000)).toBe(60_000);
    // A 70 s response that started at 0 holds its charge until 70 s + the window.
    expect(
      tokenSlotMs([{ startMs: 0, endMs: 70_000, tokens: 9000 }], 9000, 65_000, 16000, 60_000),
    ).toBe(130_000);
    // While it is still in flight, no expiry is known.
    expect(
      tokenSlotMs([{ startMs: 0, endMs: null, tokens: 9000 }], 9000, 65_000, 16000, 60_000),
    ).toBe(Number.POSITIVE_INFINITY);
    expect(
      tokenSlotMs([{ startMs: 0, endMs: null, tokens: 9000 }], 7000, 65_000, 16000, 60_000),
    ).toBe(65_000);
  });

  it('estimates from body bytes and reads the prompt count', () => {
    expect(estimateInputTokens(34_338, 4)).toBe(8585);
    expect(promptTokensOf('data: {"usageMetadata":{"promptTokenCount":7088}}')).toBe(7088);
    expect(promptTokensOf('{"ok":true}')).toBe(0);
  });

  it('holds a request whose tokens would overflow the window, not one that fits', async () => {
    const { fetchImpl, calls } = scriptedUpstream([]);
    const c = clocked();
    proxy = new ModelProxy({
      upstreamBase: 'https://provider.invalid',
      auth: 'x-goog-api-key',
      apiKey: KEY,
      minIntervalMs: 2000,
      inputTokens: { perMinute: 1000, bytesPerToken: 1, windowMs: 60_000 },
      fetchImpl,
      now: c.now,
      sleep: c.sleep,
    });
    const base = await proxy.start();
    expect(await postBytes(base, 400)).toBe(200);
    expect(await postBytes(base, 400)).toBe(200);
    expect(await postBytes(base, 400)).toBe(200);
    expect(calls()).toBe(3);
    // Second waits only for the request interval; third waits for the first to leave the window.
    expect(c.slept).toEqual([2000, 2000, 56_000]);
    const starts = proxy.getExchanges().map((e) => e.startWallMs);
    expect(starts).toEqual([0, 2000, 60_000]);
    expect(proxy.getExchanges().map((e) => e.inputTokenCharge)).toEqual([400, 400, 400]);
  });

  it('stops on a prompt count above the charge (estimate error) and keeps the larger charge', async () => {
    const { fetchImpl, calls } = scriptedUpstream([
      { status: 200, body: '{"usageMetadata":{"promptTokenCount":201,"totalTokenCount":250}}' },
    ]);
    let errors = 0;
    proxy = new ModelProxy({
      upstreamBase: 'https://provider.invalid',
      auth: 'x-goog-api-key',
      apiKey: KEY,
      minIntervalMs: 0,
      inputTokens: { perMinute: 1000, bytesPerToken: 1, windowMs: 60_000 },
      onEstimateError: () => (errors += 1),
      fetchImpl,
    });
    const base = await proxy.start();
    expect(await postBytes(base, 200)).toBe(200);
    expect(await postBytes(base, 200)).toBe(429);
    expect(calls()).toBe(1);
    expect(errors).toBe(1);
    expect(proxy.estimateUndercount).toBe(true);
    expect(proxy.getExchanges().map((e) => [e.route, e.inputTokenCharge])).toEqual([
      ['upstream', 201],
      ['local_stop', undefined],
    ]);
  });

  it('does not stop when the prompt count is at or under the charge', async () => {
    const { fetchImpl } = scriptedUpstream([
      { status: 200, body: '{"usageMetadata":{"promptTokenCount":200}}' },
    ]);
    proxy = new ModelProxy({
      upstreamBase: 'https://provider.invalid',
      auth: 'x-goog-api-key',
      apiKey: KEY,
      minIntervalMs: 0,
      inputTokens: { perMinute: 1000, bytesPerToken: 1 },
      fetchImpl,
    });
    const base = await proxy.start();
    expect(await postBytes(base, 200)).toBe(200);
    expect(proxy.estimateUndercount).toBe(false);
  });

  it('scales the prompt count to counted tokens and allows the margin before an estimate error', async () => {
    const run = async (promptTokenCount: number) => {
      const { fetchImpl } = scriptedUpstream([
        { status: 200, body: `{"usageMetadata":{"promptTokenCount":${promptTokenCount}}}` },
      ]);
      proxy = new ModelProxy({
        upstreamBase: 'https://provider.invalid',
        auth: 'x-goog-api-key',
        apiKey: KEY,
        minIntervalMs: 0,
        inputTokens: {
          perMinute: 900,
          bytesPerToken: 1,
          countedPerPromptToken: 1.2,
          limit: 1000,
        },
        fetchImpl,
      });
      expect(await postBytes(await proxy.start(), 180)).toBe(200);
      const result = [proxy.estimateUndercount, proxy.getExchanges()[0]?.inputTokenCharge];
      await proxy.close();
      proxy = null;
      return result;
    };
    expect(await run(100)).toEqual([false, 180]);
    expect(await run(166)).toEqual([false, 200]);
    expect(await run(167)).toEqual([true, 201]);
  });

  it('shares one window across proxies, so a new episode waits for the last one', async () => {
    const shared = new TokenWindow();
    const c = clocked();
    const make = () =>
      new ModelProxy({
        upstreamBase: 'https://provider.invalid',
        auth: 'x-goog-api-key',
        apiKey: KEY,
        minIntervalMs: 0,
        inputTokens: { perMinute: 1000, bytesPerToken: 1, windowMs: 60_000, window: shared },
        fetchImpl: scriptedUpstream([]).fetchImpl,
        now: c.now,
        sleep: c.sleep,
      });
    proxy = make();
    expect(await postBytes(await proxy.start(), 600)).toBe(200);
    await proxy.close();
    proxy = make();
    expect(await postBytes(await proxy.start(), 600)).toBe(200);
    expect(c.slept).toEqual([60_000]);
  });

  it('drops a request whose client gave up while it waited for its slot', async () => {
    const shared = new TokenWindow();
    const { fetchImpl, calls } = scriptedUpstream([]);
    const client = new AbortController();
    let clock = 0;
    proxy = new ModelProxy({
      upstreamBase: 'https://provider.invalid',
      auth: 'x-goog-api-key',
      apiKey: KEY,
      minIntervalMs: 0,
      inputTokens: { perMinute: 1000, bytesPerToken: 1, windowMs: 60_000, window: shared },
      fetchImpl,
      now: () => clock,
      sleep: async (ms) => {
        client.abort();
        await new Promise((resolve) => setTimeout(resolve, 50));
        clock += ms;
      },
    });
    const base = await proxy.start();
    expect(await postBytes(base, 600)).toBe(200);
    const body = JSON.stringify({
      contents: [{ role: 'user', parts: [{ text: 'x'.repeat(548) }] }],
    });
    await fetch(`${base}/v1beta/models/m:generateContent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body,
      signal: client.signal,
    }).catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(calls()).toBe(1);
    expect(shared.charges).toHaveLength(1);
    expect(proxy.getExchanges().map((e) => [e.route, e.status])).toEqual([
      ['upstream', 200],
      ['local_abandoned', 499],
    ]);
  });

  it('never sends a request still waiting for its slot once the proxy is closed', async () => {
    const shared = new TokenWindow();
    let count = 0;
    const fetchImpl = (async () => {
      count += 1;
      return new Response('{"ok":true}', {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;
    let clock = 0;
    let closing: Promise<void> | null = null;
    proxy = new ModelProxy({
      upstreamBase: 'https://provider.invalid',
      auth: 'x-goog-api-key',
      apiKey: KEY,
      minIntervalMs: 0,
      inputTokens: { perMinute: 1000, bytesPerToken: 1, windowMs: 60_000, window: shared },
      fetchImpl,
      now: () => clock,
      sleep: async (ms) => {
        closing ??= proxy!.close();
        await closing;
        clock += ms;
      },
    });
    const base = await proxy.start();
    expect(await postBytes(base, 600)).toBe(200);
    await postBytes(base, 600).catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(count).toBe(1);
    expect(shared.charges).toHaveLength(1);
    proxy = null;
  });

  it('holds the next send while a long request is still in flight', async () => {
    let clock = 0;
    const slept: number[] = [];
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => (release = resolve));
    let count = 0;
    const fetchImpl = (async () => {
      count += 1;
      if (count === 1) {
        await held;
        clock += 70_000;
      }
      return new Response('{"ok":true}', {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;
    proxy = new ModelProxy({
      upstreamBase: 'https://provider.invalid',
      auth: 'x-goog-api-key',
      apiKey: KEY,
      minIntervalMs: 0,
      inputTokens: { perMinute: 1000, bytesPerToken: 1, windowMs: 60_000 },
      fetchImpl,
      now: () => clock,
      sleep: async (ms) => {
        slept.push(ms);
        if (slept.length === 3) release();
        await new Promise((resolve) => setTimeout(resolve, 5));
        clock += ms;
      },
    });
    const base = await proxy.start();
    const first = postBytes(base, 600);
    await new Promise((resolve) => setTimeout(resolve, 50));
    const second = postBytes(base, 600);
    expect(await first).toBe(200);
    expect(await second).toBe(200);
    // Polled while the first was in flight, then waited a full window after it ended.
    expect(slept.slice(0, 3)).toEqual([1000, 1000, 1000]);
    const [a, b] = proxy.getExchanges();
    expect(a!.endWallMs - a!.startWallMs).toBeGreaterThanOrEqual(70_000);
    expect(b!.startWallMs).toBe(a!.endWallMs + 60_000);
  });

  it('answers a request over the whole minute locally and never sends it', async () => {
    const { fetchImpl, calls } = scriptedUpstream([]);
    proxy = new ModelProxy({
      upstreamBase: 'https://provider.invalid',
      auth: 'x-goog-api-key',
      apiKey: KEY,
      minIntervalMs: 0,
      inputTokens: { perMinute: 500, bytesPerToken: 1 },
      budget: { requests: 10, tokens: 1_000_000 },
      fetchImpl,
    });
    const base = await proxy.start();
    expect(await postBytes(base, 501)).toBe(413);
    expect(await postBytes(base, 500)).toBe(200);
    expect(calls()).toBe(1);
    expect(proxy.getExchanges().map((e) => e.route)).toEqual(['local_oversize', 'upstream']);
    expect(proxy.usage.requests).toBe(1);
    expect(proxy.rateLimited).toBe(false);
  });

  it('charges 503s, resends them paced, and the host sees only the answer', async () => {
    const { fetchImpl, calls } = scriptedUpstream([
      { status: 503, body: '{"error":{"code":503}}' },
      { status: 503, body: '{"error":{"code":503}}' },
      { status: 200, body: '{"ok":true}' },
    ]);
    const c = clocked();
    proxy = new ModelProxy({
      upstreamBase: 'https://provider.invalid',
      auth: 'x-goog-api-key',
      apiKey: KEY,
      minIntervalMs: 0,
      inputTokens: { perMinute: 1000, bytesPerToken: 1, windowMs: 60_000 },
      unavailableRetries: 5,
      fetchImpl,
      now: c.now,
      sleep: c.sleep,
    });
    const base = await proxy.start();
    expect(await postBytes(base, 600)).toBe(200);
    expect(calls()).toBe(3);
    expect(c.slept).toEqual([60_000, 60_000]);
    expect(proxy.getExchanges().map((e) => [e.status, e.route])).toEqual([
      [503, 'upstream_retried'],
      [503, 'upstream_retried'],
      [200, 'upstream'],
    ]);
  });

  it('passes a 503 through once the retries are spent, and stops on any 429 without retries', async () => {
    const { fetchImpl } = scriptedUpstream([
      { status: 503, body: '{"error":{"code":503}}' },
      { status: 503, body: '{"error":{"code":503}}' },
      {
        status: 429,
        body: quota429('GenerateContentInputTokensPerModelPerMinute-FreeTier', '30s'),
      },
    ]);
    const c = clocked();
    proxy = new ModelProxy({
      upstreamBase: 'https://provider.invalid',
      auth: 'x-goog-api-key',
      apiKey: KEY,
      minIntervalMs: 0,
      inputTokens: { perMinute: 1000, bytesPerToken: 1 },
      unavailableRetries: 1,
      fetchImpl,
      now: c.now,
      sleep: c.sleep,
    });
    const base = await proxy.start();
    expect(await postBytes(base, 100)).toBe(503);
    expect(await postBytes(base, 100)).toBe(429);
    expect(proxy.rateLimited).toBe(true);
    expect(await postBytes(base, 100)).toBe(429);
    expect(proxy.getExchanges().map((e) => e.route)).toEqual([
      'upstream_retried',
      'upstream',
      'upstream',
      'local_stop',
    ]);
  });

  it('reports every exchange as it is recorded, resent 503s included, without bodies', async () => {
    const { fetchImpl } = scriptedUpstream([
      { status: 503, body: '{"error":{"code":503}}' },
      { status: 200, body: '{"usageMetadata":{"promptTokenCount":50}}' },
    ]);
    const lines: string[] = [];
    const c = clocked();
    proxy = new ModelProxy({
      upstreamBase: 'https://provider.invalid',
      auth: 'x-goog-api-key',
      apiKey: KEY,
      minIntervalMs: 0,
      inputTokens: { perMinute: 1000, bytesPerToken: 1 },
      unavailableRetries: 1,
      onExchange: (e) => lines.push(exchangeLine(e, 'pinned')),
      fetchImpl,
      now: c.now,
      sleep: c.sleep,
    });
    const base = await proxy.start();
    expect(await postBytes(base, 100)).toBe(200);
    const parsed = lines.map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(parsed.map((l) => [l.model, l.status, l.route, l.inputTokenCharge])).toEqual([
      ['m', 503, 'upstream_retried', 100],
      ['m', 200, 'upstream', 100],
    ]);
    expect(lines.join('\n')).not.toMatch(/contents|usageMetadata|real-key/);
  });

  it('resends a 200 stream cut off by an in-stream 503 and logs the stream error', async () => {
    const cut = [
      'data: {"candidates":[{"content":{"parts":[{"text":"I need to","thought":true}]}}]}',
      'data: {"error": {"code": 503,"message": "high demand","status": "UNAVAILABLE"}}',
    ].join('\n\n');
    const { fetchImpl, calls } = scriptedUpstream([
      { status: 200, body: cut },
      { status: 200, body: '{"candidates":[]}' },
    ]);
    const lines: string[] = [];
    proxy = new ModelProxy({
      upstreamBase: 'https://provider.invalid',
      auth: 'x-goog-api-key',
      apiKey: KEY,
      minIntervalMs: 0,
      unavailableRetries: 2,
      onExchange: (e) => lines.push(exchangeLine(e, 'pinned')),
      fetchImpl,
    });
    const base = await proxy.start();
    const res = await post(base, '/v1beta/models/m:generateContent');
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('{"candidates":[]}');
    expect(calls()).toBe(2);
    const parsed = lines.map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(parsed.map((l) => [l.status, l.route, l.streamError])).toEqual([
      [200, 'upstream_retried', 503],
      [200, 'upstream', undefined],
    ]);
    expect(isUnavailable(200, '{"error":{"code":429}}')).toBe(false);
    expect(isUnavailable(503, '')).toBe(true);
  });

  it('leaves records unchanged when input-token pacing is off', async () => {
    const { fetchImpl } = scriptedUpstream([{ status: 503, body: '{}' }]);
    proxy = new ModelProxy({
      upstreamBase: 'https://provider.invalid',
      auth: 'x-goog-api-key',
      apiKey: KEY,
      minIntervalMs: 0,
      fetchImpl,
    });
    const base = await proxy.start();
    expect(await postBytes(base, 100_000)).toBe(503);
    const [only] = proxy.getExchanges();
    expect(only?.route).toBe('upstream');
    expect(only !== undefined && 'inputTokenCharge' in only).toBe(false);
  });
});

describe('model proxy budget under concurrency', () => {
  it('concurrent requests cannot overshoot the request budget', async () => {
    let count = 0;
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => (release = resolve));
    const fetchImpl = (async () => {
      count += 1;
      await held;
      return new Response('{"ok":true}', {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;
    const calls = () => count;
    let clock = 0;
    proxy = new ModelProxy({
      upstreamBase: 'https://provider.invalid',
      auth: 'x-goog-api-key',
      apiKey: KEY,
      minIntervalMs: 6_000,
      budget: { requests: 2, tokens: 1_000_000 },
      fetchImpl,
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
    });
    const base = await proxy.start();
    const pending = [1, 2, 3, 4].map(
      async () => (await post(base, '/v1beta/models/m:generateContent')).status,
    );
    await new Promise((resolve) => setTimeout(resolve, 200));
    release();
    const statuses = await Promise.all(pending);
    expect(calls()).toBe(2);
    expect([...statuses].sort()).toEqual([200, 200, 429, 429]);
    expect(proxy.usage.requests).toBe(2);
    const routes = proxy.getExchanges().map((e) => e.route);
    expect(routes.filter((r) => r === 'local_budget')).toHaveLength(2);
  });

  it('rechecks the token budget after pacing', async () => {
    let count = 0;
    const fetchImpl = (async () => {
      count += 1;
      await new Promise((resolve) => setTimeout(resolve, 50));
      return new Response('{"usageMetadata":{"totalTokenCount":400}}', {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;
    let clock = 0;
    proxy = new ModelProxy({
      upstreamBase: 'https://provider.invalid',
      auth: 'x-goog-api-key',
      apiKey: KEY,
      minIntervalMs: 6_000,
      budget: { requests: 10, tokens: 400 },
      fetchImpl,
      now: () => clock,
      sleep: async (ms) => {
        await new Promise((resolve) => setTimeout(resolve, 200));
        clock += ms;
      },
    });
    const base = await proxy.start();
    const [first, second] = await Promise.all([
      post(base, '/v1beta/models/m:generateContent'),
      post(base, '/v1beta/models/m:generateContent'),
    ]);
    expect([first.status, second.status]).toEqual([200, 429]);
    expect(count).toBe(1);
    expect(proxy.getExchanges().map((e) => e.route)).toEqual(['upstream', 'local_budget']);
  });
});
