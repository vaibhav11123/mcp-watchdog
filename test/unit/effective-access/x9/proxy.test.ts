import { afterEach, describe, expect, it } from 'vitest';
import {
  ModelProxy,
  redactModelText,
} from '../../../../packages/reliability-bench/src/effectiveAccess/x9/modelProxy';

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

  it('answers locally once the request budget is spent and never sends it upstream', async () => {
    const { fetchImpl, seen } = stubUpstream([200, 200, 200]);
    proxy = new ModelProxy({
      upstreamBase: 'https://provider.invalid',
      auth: 'x-goog-api-key',
      apiKey: KEY,
      minIntervalMs: 0,
      maxUpstreamRequests: 2,
      fetchImpl,
    });
    const base = await proxy.start();
    expect((await post(base, '/v1beta/models/m:generateContent')).status).toBe(200);
    expect(proxy.budgetExhausted).toBe(false);
    expect((await post(base, '/v1beta/models/m:generateContent')).status).toBe(200);
    expect((await post(base, '/v1beta/models/m:generateContent')).status).toBe(400);
    expect(seen).toHaveLength(2);
    expect(proxy.budgetExhausted).toBe(true);
    expect(proxy.rateLimited).toBe(false);
    expect(proxy.getExchanges().map((e) => e.route)).toEqual([
      'upstream',
      'upstream',
      'budget_stop',
    ]);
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
