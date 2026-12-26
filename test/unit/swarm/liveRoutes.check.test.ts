import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { checkM024 } from '../../../packages/reliability-bench/src/swarm/liveRoutesM024';

const roots: string[] = [];

function writeJson(root: string, rel: string, value: unknown): void {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, JSON.stringify(value));
}

function route(status: string, keyPresent: boolean, httpStatus: number | null = null) {
  return { status, keyPresent, model: 'm', httpStatus, outcome: 'o', redactedResponse: null };
}

function attempt(model: string, httpStatus: number, toolCallReturned = false) {
  return { model, httpStatus, toolCallReturned, outcome: 'o', redactedResponse: '{}' };
}

function openrouterOf(packet: Record<string, unknown>): Record<string, unknown> {
  return packet.openrouter as Record<string, unknown>;
}

function basePacket(): Record<string, unknown> {
  return {
    workOrder: 'M024',
    machineId: 'cursor-cloud-agent-vm',
    generator: 'swarm-m024',
    label: 'live-route probe',
    replacesM017: false,
    keys: {
      GROQ_API_KEY: true,
      OPENROUTER_API_KEY: true,
      GEMINI_API_KEY: false,
      GOOGLE_API_KEY: false,
    },
    groq: route('probed', true, 200),
    openrouter: {
      ...route('probed', true, 200),
      model: 'b/two:free',
      catalogFetched: true,
      catalogHttpStatus: 200,
      catalogFetchedAt: '2026-12-26T08:16:47.504Z',
      catalogFetchedOn: '2026-12-26',
      toolCapableFreeIds: ['a/one:free', 'b/two:free', 'c/three:free', 'z-ai/glm-5.3:free'],
      maxAttempts: 3,
      fallbackOrder: ['a/one:free', 'b/two:free', 'c/three:free'],
      attempts: [attempt('a/one:free', 429), attempt('b/two:free', 200, true)],
      answeredBy: 'b/two:free',
    },
    geminiApi: route('no_secret', false),
    ollama: { ...route('not_run', false), p000ModelLoad: 'not_run' },
  };
}

function makeRoot(packet: Record<string, unknown>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'm024-'));
  roots.push(root);
  writeJson(root, 'reports/swarm-study/factory/live-routes.json', packet);
  writeJson(root, 'reports/swarm-study/pilot.json', { label: 'scripted-model pilot' });
  writeJson(root, 'reports/swarm-study/factory/executability.json', {
    ollama: { modelLoad: 'not_run' },
  });
  return root;
}

afterEach(() => {
  for (const root of roots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

describe('M024 live-route checker', () => {
  it('accepts probed routes, including a request that stopped on HTTP 429', () => {
    expect(() => checkM024(makeRoot(basePacket()))).not.toThrow();
  });

  it('fails when OpenRouter stores no catalog fetch date', () => {
    const packet = basePacket();
    const openrouter = packet.openrouter as Record<string, unknown>;
    delete openrouter.catalogFetchedAt;
    expect(() => checkM024(makeRoot(packet))).toThrow('missing OpenRouter catalog date');
  });

  it('fails when a present key is recorded as no_secret', () => {
    const packet = basePacket();
    packet.groq = route('no_secret', true);
    expect(() => checkM024(makeRoot(packet))).toThrow('present key recorded as no_secret');
  });

  it('fails on a status outside probed, no_secret, and not_run', () => {
    const packet = basePacket();
    packet.groq = route('rate_limited', true, 429);
    expect(() => checkM024(makeRoot(packet))).toThrow(/route status/);
  });

  it('fails when a probed route has no HTTP status', () => {
    const packet = basePacket();
    packet.groq = route('probed', true, null);
    expect(() => checkM024(makeRoot(packet))).toThrow('probed route has no HTTP status');
  });

  it('accepts three 429 attempts with no model answering', () => {
    const packet = basePacket();
    Object.assign(openrouterOf(packet), {
      model: 'c/three:free',
      httpStatus: 429,
      attempts: [
        attempt('a/one:free', 429),
        attempt('b/two:free', 429),
        attempt('c/three:free', 429),
      ],
      answeredBy: null,
    });
    expect(() => checkM024(makeRoot(packet))).not.toThrow();
  });

  it('fails on more than three OpenRouter attempts', () => {
    const packet = basePacket();
    Object.assign(openrouterOf(packet), {
      fallbackOrder: ['a/one:free', 'b/two:free', 'c/three:free', 'd/four:free'],
    });
    expect(() => checkM024(makeRoot(packet))).toThrow(/fallback order/);
    const attempts = basePacket();
    Object.assign(openrouterOf(attempts), {
      model: 'd/four:free',
      attempts: [
        attempt('a/one:free', 429),
        attempt('b/two:free', 429),
        attempt('c/three:free', 429),
        attempt('d/four:free', 200),
      ],
      answeredBy: 'd/four:free',
    });
    expect(() => checkM024(makeRoot(attempts))).toThrow('OpenRouter attempts must be 1 to 3');
  });

  it('fails when the same OpenRouter model is tried twice', () => {
    const packet = basePacket();
    Object.assign(openrouterOf(packet), {
      model: 'a/one:free',
      attempts: [attempt('a/one:free', 429), attempt('a/one:free', 200, true)],
      answeredBy: 'a/one:free',
    });
    expect(() => checkM024(makeRoot(packet))).toThrow('OpenRouter model retried');
  });

  it('fails when the fallback continued after a non-429 response', () => {
    const packet = basePacket();
    Object.assign(openrouterOf(packet), {
      attempts: [attempt('a/one:free', 500), attempt('b/two:free', 200, true)],
    });
    expect(() => checkM024(makeRoot(packet))).toThrow(
      'OpenRouter fallback continued after a non-429 response',
    );
  });

  it('fails when the fallback stopped on HTTP 429 with models left', () => {
    const packet = basePacket();
    Object.assign(openrouterOf(packet), {
      model: 'a/one:free',
      httpStatus: 429,
      attempts: [attempt('a/one:free', 429)],
      answeredBy: null,
    });
    expect(() => checkM024(makeRoot(packet))).toThrow('OpenRouter fallback stopped early');
  });

  it('fails when answeredBy does not name the model that returned 2xx', () => {
    const packet = basePacket();
    openrouterOf(packet).answeredBy = 'a/one:free';
    expect(() => checkM024(makeRoot(packet))).toThrow(/answeredBy/);
  });

  it('fails on a banned alias in the fallback order', () => {
    const packet = basePacket();
    openrouterOf(packet).fallbackOrder = ['openrouter/free', 'b/two:free', 'c/three:free'];
    expect(() => checkM024(makeRoot(packet))).toThrow(/banned OpenRouter alias/);
  });

  it('fails on an unredacted user_id in a stored body', () => {
    const packet = basePacket();
    const attempts = openrouterOf(packet).attempts as Record<string, unknown>[];
    attempts[0].redactedResponse = '{"user_id":"user_abc"}';
    expect(() => checkM024(makeRoot(packet))).toThrow('unredacted user_id');
  });
});
