/**
 * M024 live-route probe. Importable without the vscode module.
 * Tests Groq, OpenRouter, Gemini API, and Ollama when this VM can reach them.
 * Key presence is a boolean. Key values are never printed or stored.
 * Live results do not replace the M017 capture-server packet.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const M024_MACHINE_ID = 'cursor-cloud-agent-vm';
export const M024_GENERATOR = 'swarm-m024';
export const M024_LABEL = 'live-route probe';
export const M024_GROQ_MODEL = 'openai/gpt-oss-120b';
export const M024_GEMINI_MODEL = 'gemini-2.5-flash';
export const M024_BANNED_OPENROUTER = ['openrouter/free', 'scaledown/toolcall:free'] as const;
export const M024_PREFERRED_OPENROUTER = 'z-ai/glm-5.3:free';

const PACKET_REL = 'reports/swarm-study/factory/live-routes.json';
const M017_REL = 'reports/swarm-study/pilot.json';
const P000_REL = 'reports/swarm-study/factory/executability.json';
const KEY_NAMES = [
  'GROQ_API_KEY',
  'OPENROUTER_API_KEY',
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
] as const;

interface ProbeOutcome {
  status: 'probed' | 'no_secret' | 'not_run' | 'rate_limited' | 'error';
  keyPresent: boolean;
  model: string | null;
  httpStatus: number | null;
  outcome: string;
  redactedResponse: string | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function writeJson(abs: string, value: unknown): void {
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, `${JSON.stringify(value, null, 2)}\n`);
}

function requirePacket(repoRoot: string, rel: string): Record<string, unknown> {
  const abs = path.join(repoRoot, rel);
  if (!fs.existsSync(abs)) {
    throw new Error(`missing ${rel}`);
  }
  const parsed = JSON.parse(fs.readFileSync(abs, 'utf8')) as unknown;
  if (!isRecord(parsed)) {
    throw new Error(`${rel} must be an object`);
  }
  return parsed;
}

function keyPresent(name: (typeof KEY_NAMES)[number]): boolean {
  const value = process.env[name];
  return typeof value === 'string' && value.length > 0;
}

function secretValues(): string[] {
  return KEY_NAMES.map((name) => process.env[name]).filter(
    (value): value is string => typeof value === 'string' && value.length >= 8,
  );
}

function redact(text: string): string {
  let out = text;
  for (const secret of secretValues()) {
    out = out.split(secret).join('[redacted]');
  }
  out = out.replace(/Bearer\s+\S+/gi, 'Bearer [redacted]');
  out = out.replace(/sk-[A-Za-z0-9_-]{8,}/g, '[redacted]');
  return out.slice(0, 800);
}

function bannedOpenRouterId(id: string): boolean {
  return (
    id === 'openrouter/free' ||
    id === 'scaledown/toolcall:free' ||
    id.startsWith('~') ||
    id.includes('/~')
  );
}

async function fetchJson(
  url: string,
  init: RequestInit = {},
): Promise<{ status: number; body: string; json: unknown }> {
  const response = await fetch(url, init);
  const body = await response.text();
  let json: unknown = null;
  try {
    json = JSON.parse(body) as unknown;
  } catch {
    json = null;
  }
  return { status: response.status, body, json };
}

function toolCapableFreeIds(catalog: unknown): string[] {
  if (!isRecord(catalog) || !Array.isArray(catalog.data)) {
    return [];
  }
  const ids: string[] = [];
  for (const item of catalog.data) {
    if (!isRecord(item) || typeof item.id !== 'string') {
      continue;
    }
    if (!item.id.endsWith(':free') || bannedOpenRouterId(item.id)) {
      continue;
    }
    const params = Array.isArray(item.supported_parameters) ? item.supported_parameters : [];
    if (params.includes('tools') || params.includes('tool_choice')) {
      ids.push(item.id);
    }
  }
  return ids;
}

function pinOpenRouterId(ids: string[]): string | null {
  if (ids.includes(M024_PREFERRED_OPENROUTER)) {
    return M024_PREFERRED_OPENROUTER;
  }
  return ids[0] ?? null;
}

async function probeOpenAiCompat(input: {
  url: string;
  apiKey: string;
  model: string;
}): Promise<ProbeOutcome> {
  const result = await fetchJson(input.url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${input.apiKey}`,
    },
    body: JSON.stringify({
      model: input.model,
      max_tokens: 32,
      messages: [{ role: 'user', content: 'Call the ping tool with value ok.' }],
      tools: [
        {
          type: 'function',
          function: {
            name: 'ping',
            description: 'Return the given value',
            parameters: {
              type: 'object',
              properties: { value: { type: 'string' } },
              required: ['value'],
            },
          },
        },
      ],
    }),
  });
  if (result.status === 429) {
    return {
      status: 'rate_limited',
      keyPresent: true,
      model: input.model,
      httpStatus: 429,
      outcome: 'stopped on HTTP 429',
      redactedResponse: redact(result.body),
    };
  }
  return {
    status: result.status >= 200 && result.status < 300 ? 'probed' : 'error',
    keyPresent: true,
    model: input.model,
    httpStatus: result.status,
    outcome:
      result.status >= 200 && result.status < 300
        ? 'one tool-capable request completed'
        : `request failed with HTTP ${result.status}`,
    redactedResponse: redact(result.body),
  };
}

async function probeGemini(apiKey: string): Promise<ProbeOutcome> {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${M024_GEMINI_MODEL}:generateContent`;
  const result = await fetchJson(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-goog-api-key': apiKey,
    },
    body: JSON.stringify({
      contents: [{ role: 'user', parts: [{ text: 'Reply with the word ok.' }] }],
      generationConfig: { maxOutputTokens: 16 },
    }),
  });
  if (result.status === 429) {
    return {
      status: 'rate_limited',
      keyPresent: true,
      model: M024_GEMINI_MODEL,
      httpStatus: 429,
      outcome: 'stopped on HTTP 429',
      redactedResponse: redact(result.body),
    };
  }
  return {
    status: result.status >= 200 && result.status < 300 ? 'probed' : 'error',
    keyPresent: true,
    model: M024_GEMINI_MODEL,
    httpStatus: result.status,
    outcome:
      result.status >= 200 && result.status < 300
        ? 'one request completed'
        : `request failed with HTTP ${result.status}`,
    redactedResponse: redact(result.body),
  };
}

async function ollamaTags(): Promise<string[]> {
  try {
    const result = await fetchJson('http://127.0.0.1:11434/api/tags');
    if (!isRecord(result.json) || !Array.isArray(result.json.models)) {
      return [];
    }
    return result.json.models
      .filter(isRecord)
      .map((model) => model.name)
      .filter((name): name is string => typeof name === 'string');
  } catch {
    return [];
  }
}

async function probeOllama(model: string): Promise<ProbeOutcome> {
  const result = await fetchJson('http://127.0.0.1:11434/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model,
      max_tokens: 32,
      messages: [{ role: 'user', content: 'Call the ping tool with value ok.' }],
      tools: [
        {
          type: 'function',
          function: {
            name: 'ping',
            description: 'Return the given value',
            parameters: {
              type: 'object',
              properties: { value: { type: 'string' } },
              required: ['value'],
            },
          },
        },
      ],
    }),
  });
  if (result.status === 429) {
    return {
      status: 'rate_limited',
      keyPresent: false,
      model,
      httpStatus: 429,
      outcome: 'stopped on HTTP 429',
      redactedResponse: redact(result.body),
    };
  }
  return {
    status: result.status >= 200 && result.status < 300 ? 'probed' : 'error',
    keyPresent: false,
    model,
    httpStatus: result.status,
    outcome:
      result.status >= 200 && result.status < 300
        ? 'one local tool-call probe completed'
        : `local probe failed with HTTP ${result.status}`,
    redactedResponse: redact(result.body),
  };
}

function memorySample(): { totalMiB: number; availableMiB: number } {
  const totalMiB = Math.round(os.totalmem() / (1024 * 1024));
  const availableMiB = Math.round(os.freemem() / (1024 * 1024));
  return { totalMiB, availableMiB };
}

export async function runLiveRoutesM024(repoRoot: string): Promise<Record<string, unknown>> {
  const keys = {
    GROQ_API_KEY: keyPresent('GROQ_API_KEY'),
    OPENROUTER_API_KEY: keyPresent('OPENROUTER_API_KEY'),
    GEMINI_API_KEY: keyPresent('GEMINI_API_KEY'),
    GOOGLE_API_KEY: keyPresent('GOOGLE_API_KEY'),
  };

  const catalog = await fetchJson('https://openrouter.ai/api/v1/models');
  const freeIds = toolCapableFreeIds(catalog.json);
  const pinnedFreeId = pinOpenRouterId(freeIds);

  let groq: ProbeOutcome;
  if (!keys.GROQ_API_KEY) {
    groq = {
      status: 'no_secret',
      keyPresent: false,
      model: M024_GROQ_MODEL,
      httpStatus: null,
      outcome: 'GROQ_API_KEY is absent',
      redactedResponse: null,
    };
  } else {
    groq = await probeOpenAiCompat({
      url: 'https://api.groq.com/openai/v1/chat/completions',
      apiKey: process.env.GROQ_API_KEY ?? '',
      model: M024_GROQ_MODEL,
    });
  }

  let openrouter: ProbeOutcome & {
    catalogFetched: boolean;
    catalogHttpStatus: number;
    toolCapableFreeIds: string[];
    pinnedFreeId: string | null;
  };
  if (!keys.OPENROUTER_API_KEY) {
    openrouter = {
      status: 'no_secret',
      keyPresent: false,
      model: pinnedFreeId,
      httpStatus: null,
      outcome: 'OPENROUTER_API_KEY is absent',
      redactedResponse: null,
      catalogFetched: catalog.status === 200,
      catalogHttpStatus: catalog.status,
      toolCapableFreeIds: freeIds,
      pinnedFreeId,
    };
  } else if (pinnedFreeId === null) {
    openrouter = {
      status: 'not_run',
      keyPresent: true,
      model: null,
      httpStatus: null,
      outcome: 'catalog had no allowed tool-capable :free id',
      redactedResponse: null,
      catalogFetched: catalog.status === 200,
      catalogHttpStatus: catalog.status,
      toolCapableFreeIds: freeIds,
      pinnedFreeId,
    };
  } else {
    const probed = await probeOpenAiCompat({
      url: 'https://openrouter.ai/api/v1/chat/completions',
      apiKey: process.env.OPENROUTER_API_KEY ?? '',
      model: pinnedFreeId,
    });
    openrouter = {
      ...probed,
      catalogFetched: catalog.status === 200,
      catalogHttpStatus: catalog.status,
      toolCapableFreeIds: freeIds,
      pinnedFreeId,
    };
  }

  const geminiKeyName = keys.GEMINI_API_KEY
    ? 'GEMINI_API_KEY'
    : keys.GOOGLE_API_KEY
      ? 'GOOGLE_API_KEY'
      : null;
  let geminiApi: ProbeOutcome & { keyName: string | null };
  if (geminiKeyName === null) {
    geminiApi = {
      status: 'no_secret',
      keyPresent: false,
      model: M024_GEMINI_MODEL,
      httpStatus: null,
      outcome: 'GEMINI_API_KEY and GOOGLE_API_KEY are absent',
      redactedResponse: null,
      keyName: null,
    };
  } else {
    const probed = await probeGemini(process.env[geminiKeyName] ?? '');
    geminiApi = { ...probed, keyName: geminiKeyName };
  }

  const p000 = requirePacket(repoRoot, P000_REL);
  const p000Ollama = isRecord(p000.ollama) ? p000.ollama : {};
  const tags = await ollamaTags();
  const loadedModel = tags[0] ?? null;
  let ollama: ProbeOutcome & {
    p000ModelLoad: string | null;
    models: string[];
    memory: { totalMiB: number; availableMiB: number };
    p000Reason: string | null;
  };
  if (p000Ollama.modelLoad !== 'loaded') {
    ollama = {
      status: 'not_run',
      keyPresent: false,
      model: null,
      httpStatus: null,
      outcome: 'P000 did not load a model',
      redactedResponse: null,
      p000ModelLoad: typeof p000Ollama.modelLoad === 'string' ? p000Ollama.modelLoad : null,
      models: tags,
      memory: memorySample(),
      p000Reason: typeof p000Ollama.reason === 'string' ? p000Ollama.reason : null,
    };
  } else if (loadedModel === null) {
    ollama = {
      status: 'not_run',
      keyPresent: false,
      model: null,
      httpStatus: null,
      outcome: 'no local Ollama model is loaded',
      redactedResponse: null,
      p000ModelLoad: typeof p000Ollama.modelLoad === 'string' ? p000Ollama.modelLoad : null,
      models: tags,
      memory: memorySample(),
      p000Reason: typeof p000Ollama.reason === 'string' ? p000Ollama.reason : null,
    };
  } else {
    const probed = await probeOllama(loadedModel);
    ollama = {
      ...probed,
      p000ModelLoad: typeof p000Ollama.modelLoad === 'string' ? p000Ollama.modelLoad : null,
      models: tags,
      memory: memorySample(),
      p000Reason: typeof p000Ollama.reason === 'string' ? p000Ollama.reason : null,
    };
  }

  const packet = {
    workOrder: 'M024',
    machineId: M024_MACHINE_ID,
    generator: M024_GENERATOR,
    metricSource: 'generated',
    label: M024_LABEL,
    replacesM017: false,
    m017Packet: M017_REL,
    recheckedOn: '2026-12-26',
    spend: false,
    keys,
    limits: {
      groq: {
        source: 'https://console.groq.com/docs/rate-limits',
        model: M024_GROQ_MODEL,
        rpm: 10,
        rpd: 100,
        tpm: 8000,
        tpd: 200000,
        note: 'Published Free Plan limits rechecked on the run day. Organization limits can differ.',
      },
      openrouter: {
        source: 'https://openrouter.ai/docs/api/reference/limits',
        note: 'Free :free calls need OPENROUTER_API_KEY. Catalog listing does not. Stop on HTTP 429. Do not buy credits.',
      },
      geminiApi: {
        source: 'https://ai.google.dev/gemini-api/docs/rate-limits',
        redirectedTo: 'https://aistudio.google.com/docs/rate-limits',
        note: 'Official page rechecked on the run day. Model-specific free-tier RPM, TPM, and RPD vary by account and are viewed in AI Studio.',
      },
    },
    groq,
    openrouter,
    geminiApi,
    ollama,
    notes: [
      'Live results do not replace the required capture-server M017 packet.',
      'Key presence is stored as a boolean. Key values are not stored.',
    ],
  };
  writeJson(path.join(repoRoot, PACKET_REL), packet);
  return packet;
}

function routeRecord(packet: Record<string, unknown>, name: string): Record<string, unknown> {
  if (!isRecord(packet[name])) {
    throw new Error('missing route record');
  }
  return packet[name];
}

function packetText(packet: Record<string, unknown>): string {
  return JSON.stringify(packet);
}

export function checkM024(repoRoot: string): void {
  const packet = requirePacket(repoRoot, PACKET_REL);
  if (packet.machineId !== M024_MACHINE_ID || packet.generator !== M024_GENERATOR) {
    throw new Error('M024 packet is not a generated Cloud VM result');
  }
  if (packet.label === 'scripted-model pilot' || packet.replacesM017 === true) {
    throw new Error('live result labelled as the M017 packet');
  }
  if (packet.label !== M024_LABEL) {
    throw new Error('live result labelled as the M017 packet');
  }
  const m017 = requirePacket(repoRoot, M017_REL);
  if (m017.label !== 'scripted-model pilot') {
    throw new Error('live result labelled as the M017 packet');
  }

  if (!isRecord(packet.keys)) {
    throw new Error('key presence is missing');
  }
  for (const name of KEY_NAMES) {
    if (typeof packet.keys[name] !== 'boolean') {
      throw new Error('printed key');
    }
  }

  const text = packetText(packet);
  for (const secret of secretValues()) {
    if (text.includes(secret)) {
      throw new Error('printed key');
    }
  }
  if (/Bearer\s+(?!\[redacted\])\S+/i.test(text) || /sk-[A-Za-z0-9_-]{8,}/.test(text)) {
    throw new Error('printed key');
  }
  if (/"apiKey"\s*:|"authorization"\s*:|"GROQ_API_KEY"\s*:\s*"[^"]+"/i.test(text)) {
    throw new Error('printed key');
  }

  for (const name of ['groq', 'openrouter', 'geminiApi', 'ollama']) {
    const route = routeRecord(packet, name);
    if (typeof route.status !== 'string' || route.status.length === 0) {
      throw new Error('missing route record');
    }
    if (!('model' in route) || !('outcome' in route) || !('redactedResponse' in route)) {
      throw new Error('missing route record');
    }
    if (typeof route.keyPresent !== 'boolean') {
      throw new Error('missing route record');
    }
  }

  const groq = routeRecord(packet, 'groq');
  if (packet.keys.GROQ_API_KEY === false && groq.status !== 'no_secret') {
    throw new Error('missing route record');
  }
  const gemini = routeRecord(packet, 'geminiApi');
  if (
    packet.keys.GEMINI_API_KEY === false &&
    packet.keys.GOOGLE_API_KEY === false &&
    gemini.status !== 'no_secret'
  ) {
    throw new Error('missing route record');
  }

  const openrouter = routeRecord(packet, 'openrouter');
  if (packet.keys.OPENROUTER_API_KEY === false && openrouter.status !== 'no_secret') {
    throw new Error('missing route record');
  }
  if (openrouter.catalogFetched !== true) {
    throw new Error('missing route record');
  }
  const pinned = typeof openrouter.pinnedFreeId === 'string' ? openrouter.pinnedFreeId : '';
  if (pinned === '' || bannedOpenRouterId(pinned) || !pinned.endsWith(':free')) {
    throw new Error('banned OpenRouter alias');
  }
  if (typeof openrouter.model === 'string' && bannedOpenRouterId(openrouter.model)) {
    throw new Error('banned OpenRouter alias');
  }

  const ollama = routeRecord(packet, 'ollama');
  const p000 = requirePacket(repoRoot, P000_REL);
  const p000Ollama = isRecord(p000.ollama) ? p000.ollama : {};
  if (p000Ollama.modelLoad === 'not_run' && ollama.status !== 'not_run') {
    throw new Error('missing route record');
  }
  if (p000Ollama.modelLoad === 'not_run' && ollama.p000ModelLoad !== 'not_run') {
    throw new Error('missing route record');
  }
}
