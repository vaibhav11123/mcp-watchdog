import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  checkM024,
  openRouterFallbackOrder,
  parseM024Routes,
  runLiveRoutesM024,
} from '../../../packages/reliability-bench/src/swarm/liveRoutesM024';

const PACKET_REL = 'reports/swarm-study/factory/live-routes.json';
const roots: string[] = [];

function writeJson(root: string, rel: string, value: unknown): void {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, JSON.stringify(value));
}

function committedPacket(): Record<string, unknown> {
  return {
    workOrder: 'M024',
    machineId: 'cursor-cloud-agent-vm',
    generator: 'swarm-m024',
    label: 'live-route probe',
    replacesM017: false,
    recheckedOn: '2026-12-26',
    keys: {
      GROQ_API_KEY: true,
      OPENROUTER_API_KEY: true,
      GEMINI_API_KEY: false,
      GOOGLE_API_KEY: false,
    },
    limits: { groq: { rpm: 10 }, openrouter: { note: 'n' }, geminiApi: { note: 'old' } },
    groq: {
      status: 'probed',
      keyPresent: true,
      model: 'openai/gpt-oss-120b',
      httpStatus: 200,
      outcome: 'one tool-capable request completed',
      redactedResponse: '{"id":"g"}',
      toolCallReturned: true,
    },
    openrouter: {
      status: 'probed',
      keyPresent: true,
      model: 'z-ai/glm-5.3:free',
      httpStatus: 429,
      outcome: 'stopped on HTTP 429',
      redactedResponse: '{"user_id":"[redacted]"}',
      toolCallReturned: false,
      catalogFetched: true,
      catalogHttpStatus: 200,
      catalogFetchedAt: '2026-12-26T08:16:47.504Z',
      catalogFetchedOn: '2026-12-26',
      toolCapableFreeIds: ['z-ai/glm-5.3:free'],
      maxAttempts: 3,
      fallbackOrder: ['z-ai/glm-5.3:free'],
      attempts: [
        {
          model: 'z-ai/glm-5.3:free',
          httpStatus: 429,
          toolCallReturned: false,
          outcome: 'stopped on HTTP 429',
          redactedResponse: '{"user_id":"[redacted]"}',
        },
      ],
      answeredBy: null,
    },
    geminiApi: {
      status: 'no_secret',
      keyPresent: false,
      model: 'gemini-2.5-flash',
      httpStatus: null,
      outcome: 'absent',
      redactedResponse: null,
      keyName: null,
    },
    ollama: {
      status: 'not_run',
      keyPresent: false,
      model: null,
      httpStatus: null,
      outcome: 'P000 did not load a model',
      redactedResponse: null,
      p000ModelLoad: 'not_run',
    },
  };
}

function makeRoot(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'm024-filter-'));
  roots.push(root);
  writeJson(root, PACKET_REL, committedPacket());
  writeJson(root, 'reports/swarm-study/pilot.json', { label: 'scripted-model pilot' });
  writeJson(root, 'reports/swarm-study/factory/executability.json', {
    ollama: { modelLoad: 'not_run' },
  });
  return root;
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  for (const root of roots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

describe('M024 route filter', () => {
  it('parses route names and the gemini alias', () => {
    expect(parseM024Routes('gemini')).toEqual(['geminiApi']);
    expect(parseM024Routes('groq, OpenRouter,groq')).toEqual(['groq', 'openrouter']);
    expect(() => parseM024Routes('claude')).toThrow('unknown M024 route: claude');
  });

  it('reruns only the selected route and keeps the other records unchanged', async () => {
    vi.stubEnv('GEMINI_API_KEY', '');
    vi.stubEnv('GOOGLE_API_KEY', '');
    vi.stubEnv('GROQ_API_KEY', '');
    vi.stubEnv('OPENROUTER_API_KEY', '');
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    const root = makeRoot();
    const before = committedPacket();

    const packet = await runLiveRoutesM024(root, { routes: ['geminiApi'] });

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(packet.groq).toEqual(before.groq);
    expect(packet.openrouter).toEqual(before.openrouter);
    expect(packet.ollama).toEqual(before.ollama);
    expect(packet.keys).toEqual(before.keys);
    expect(packet.recheckedOn).toBe('2026-12-26');
    expect(packet.rerunRoutes).toEqual(['geminiApi']);
    expect((packet.limits as Record<string, unknown>).groq).toEqual({ rpm: 10 });
    const gemini = packet.geminiApi as Record<string, unknown>;
    expect(gemini.status).toBe('no_secret');
    expect(gemini.model).toBe('gemini-3.5-flash-lite');
    expect(() => checkM024(root)).not.toThrow();
  });

  it('records a Gemini function call and redacts project numbers', async () => {
    vi.stubEnv('GEMINI_API_KEY', 'test-gemini-value-123456');
    const fetchSpy = vi.fn(async () => ({
      status: 200,
      text: async () =>
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  {
                    functionCall: { name: 'ping', args: { value: 'ok' } },
                    thoughtSignature: 'opaque-signature-blob',
                  },
                ],
              },
            },
          ],
          note: 'projects/123456789',
        }),
    }));
    vi.stubGlobal('fetch', fetchSpy);
    const root = makeRoot();

    const packet = await runLiveRoutesM024(root, { routes: ['geminiApi'] });

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const gemini = packet.geminiApi as Record<string, unknown>;
    expect(gemini.status).toBe('probed');
    expect(gemini.keyPresent).toBe(true);
    expect(gemini.keyName).toBe('GEMINI_API_KEY');
    expect(gemini.httpStatus).toBe(200);
    expect(gemini.toolCallReturned).toBe(true);
    expect(gemini.redactedResponse).toContain('projects/[redacted]');
    expect(gemini.redactedResponse).not.toContain('opaque-signature-blob');
    expect(JSON.stringify(packet)).not.toContain('test-gemini-value-123456');
    expect((packet.keys as Record<string, boolean>).GROQ_API_KEY).toBe(true);
    expect(() => checkM024(root)).not.toThrow();
  });
});

function response(status: number, body: unknown) {
  return { status, text: async () => JSON.stringify(body) };
}

const CATALOG = {
  data: [
    { id: 'z-ai/glm-5.3:free', supported_parameters: ['tools'] },
    { id: 'openrouter/free', supported_parameters: ['tools'] },
    { id: '~vendor/alias:free', supported_parameters: ['tools'] },
    { id: 'scaledown/toolcall:free', supported_parameters: ['tools'] },
    { id: 'a/one:free', supported_parameters: ['tools'] },
    { id: 'paid/model', supported_parameters: ['tools'] },
    { id: 'b/two:free', supported_parameters: ['tool_choice'] },
    { id: 'c/three:free', supported_parameters: ['tools'] },
    { id: 'd/four:free', supported_parameters: ['tools'] },
    { id: 'e/no-tools:free', supported_parameters: [] },
  ],
};

describe('M024 OpenRouter fallback', () => {
  it('orders allowed ids by catalog, puts glm-5.3 last, and caps at three', () => {
    expect(
      openRouterFallbackOrder(['z-ai/glm-5.3:free', 'openrouter/free', '~x/y:free', 'a/one:free']),
    ).toEqual(['a/one:free', 'z-ai/glm-5.3:free']);
    expect(
      openRouterFallbackOrder(['a/one:free', 'b/two:free', 'c/three:free', 'd/four:free']),
    ).toEqual(['a/one:free', 'b/two:free', 'c/three:free']);
  });

  it('moves on only after HTTP 429 and stops at the first other response', async () => {
    vi.stubEnv('OPENROUTER_API_KEY', 'test-openrouter-value-123456');
    const models: string[] = [];
    const fetchSpy = vi.fn(async (url: string, init?: { body?: string }) => {
      if (url.endsWith('/models')) {
        return response(200, CATALOG);
      }
      const model = (JSON.parse(init?.body ?? '{}') as { model: string }).model;
      models.push(model);
      return model === 'a/one:free'
        ? response(429, { error: { code: 429 }, user_id: 'user_abc' })
        : response(200, {
            choices: [{ message: { tool_calls: [{ function: { name: 'ping' } }] } }],
          });
    });
    vi.stubGlobal('fetch', fetchSpy);
    const root = makeRoot();

    const packet = await runLiveRoutesM024(root, { routes: ['openrouter'] });

    expect(models).toEqual(['a/one:free', 'b/two:free']);
    const openrouter = packet.openrouter as Record<string, unknown>;
    expect(openrouter.fallbackOrder).toEqual(['a/one:free', 'b/two:free', 'c/three:free']);
    expect(openrouter.answeredBy).toBe('b/two:free');
    expect(openrouter.model).toBe('b/two:free');
    expect(openrouter.httpStatus).toBe(200);
    expect(openrouter.toolCallReturned).toBe(true);
    const attempts = openrouter.attempts as Record<string, unknown>[];
    expect(attempts.map((a) => [a.model, a.httpStatus, a.toolCallReturned])).toEqual([
      ['a/one:free', 429, false],
      ['b/two:free', 200, true],
    ]);
    expect(attempts[0].redactedResponse).toContain('"user_id":"[redacted]"');
    expect(attempts[0].redactedResponse).not.toContain('user_abc');
    expect(packet.groq).toEqual(committedPacket().groq);
    expect(() => checkM024(root)).not.toThrow();
  });

  it('stops after three 429s and records no answering model', async () => {
    vi.stubEnv('OPENROUTER_API_KEY', 'test-openrouter-value-123456');
    const fetchSpy = vi.fn(async (url: string) =>
      url.endsWith('/models') ? response(200, CATALOG) : response(429, { error: { code: 429 } }),
    );
    vi.stubGlobal('fetch', fetchSpy);
    const root = makeRoot();

    const packet = await runLiveRoutesM024(root, { routes: ['openrouter'] });

    expect(fetchSpy).toHaveBeenCalledTimes(4);
    const openrouter = packet.openrouter as Record<string, unknown>;
    expect((openrouter.attempts as unknown[]).length).toBe(3);
    expect(openrouter.answeredBy).toBeNull();
    expect(openrouter.outcome).toMatch(/every attempt stopped on HTTP 429/);
    expect(() => checkM024(root)).not.toThrow();
  });
});
