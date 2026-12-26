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
export const M024_GEMINI_MODEL = 'gemini-3.5-flash-lite';
export const M024_BANNED_OPENROUTER = ['openrouter/free', 'scaledown/toolcall:free'] as const;
/** Tried last: its shared upstream pool answers HTTP 429 under load. */
export const M024_LAST_OPENROUTER = 'z-ai/glm-5.3:free';
export const M024_OPENROUTER_MAX_ATTEMPTS = 3;

const PACKET_REL = 'reports/swarm-study/factory/live-routes.json';
const M017_REL = 'reports/swarm-study/pilot.json';
const P000_REL = 'reports/swarm-study/factory/executability.json';
const KEY_NAMES = [
  'GROQ_API_KEY',
  'OPENROUTER_API_KEY',
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
] as const;

const ROUTE_STATUSES = ['probed', 'no_secret', 'not_run'] as const;

export const M024_ROUTES = ['groq', 'openrouter', 'geminiApi', 'ollama'] as const;
export type M024Route = (typeof M024_ROUTES)[number];

const ROUTE_ALIASES: Record<string, M024Route> = {
  groq: 'groq',
  openrouter: 'openrouter',
  gemini: 'geminiApi',
  geminiapi: 'geminiApi',
  ollama: 'ollama',
};

const ROUTE_KEYS: Record<M024Route, readonly (typeof KEY_NAMES)[number][]> = {
  groq: ['GROQ_API_KEY'],
  openrouter: ['OPENROUTER_API_KEY'],
  geminiApi: ['GEMINI_API_KEY', 'GOOGLE_API_KEY'],
  ollama: [],
};

export function parseM024Routes(value: string): M024Route[] {
  const routes: M024Route[] = [];
  for (const part of value.split(',')) {
    const route = ROUTE_ALIASES[part.trim().toLowerCase()];
    if (route === undefined) {
      throw new Error(`unknown M024 route: ${part.trim()}`);
    }
    if (!routes.includes(route)) {
      routes.push(route);
    }
  }
  return routes;
}

interface ProbeOutcome {
  status: (typeof ROUTE_STATUSES)[number];
  keyPresent: boolean;
  model: string | null;
  httpStatus: number | null;
  outcome: string;
  redactedResponse: string | null;
  toolCallReturned?: boolean;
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
  out = out.replace(/gsk_[A-Za-z0-9]{8,}/g, '[redacted]');
  out = out.replace(/AIza[0-9A-Za-z_-]{20,}/g, '[redacted]');
  out = out.replace(/"user_id"\s*:\s*"[^"]*"/g, '"user_id":"[redacted]"');
  out = out.replace(/projects\/\d+/g, 'projects/[redacted]');
  out = out.replace(/"consumer"\s*:\s*"[^"]*"/g, '"consumer":"[redacted]"');
  out = out.replace(/"thoughtSignature"\s*:\s*"[^"]*"/g, '"thoughtSignature":"[redacted]"');
  return out.slice(0, 800);
}

function hasGeminiFunctionCall(json: unknown): boolean {
  if (!isRecord(json) || !Array.isArray(json.candidates)) {
    return false;
  }
  return json.candidates.some(
    (candidate) =>
      isRecord(candidate) &&
      isRecord(candidate.content) &&
      Array.isArray(candidate.content.parts) &&
      candidate.content.parts.some((part) => isRecord(part) && isRecord(part.functionCall)),
  );
}

function hasToolCall(json: unknown): boolean {
  if (hasGeminiFunctionCall(json)) {
    return true;
  }
  if (!isRecord(json) || !Array.isArray(json.choices)) {
    return false;
  }
  return json.choices.some(
    (choice) =>
      isRecord(choice) &&
      isRecord(choice.message) &&
      Array.isArray(choice.message.tool_calls) &&
      choice.message.tool_calls.length > 0,
  );
}

/** One attempted request is `probed` whatever its HTTP status; 429 stops the route. */
function attemptedOutcome(input: {
  keyPresent: boolean;
  model: string;
  result: { status: number; body: string; json: unknown };
  okOutcome: string;
  toolCapable: boolean;
}): ProbeOutcome {
  const { status, body, json } = input.result;
  const ok = status >= 200 && status < 300;
  return {
    status: 'probed',
    keyPresent: input.keyPresent,
    model: input.model,
    httpStatus: status,
    outcome:
      status === 429
        ? 'stopped on HTTP 429'
        : ok
          ? input.okOutcome
          : `request failed with HTTP ${status}`,
    redactedResponse: redact(body),
    ...(input.toolCapable ? { toolCallReturned: ok && hasToolCall(json) } : {}),
  };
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

/** Catalog order, with the last-resort id moved to the end, capped at the attempt limit. */
export function openRouterFallbackOrder(ids: readonly string[]): string[] {
  const allowed = ids.filter(
    (id, index) => id.endsWith(':free') && !bannedOpenRouterId(id) && ids.indexOf(id) === index,
  );
  const ordered = [
    ...allowed.filter((id) => id !== M024_LAST_OPENROUTER),
    ...allowed.filter((id) => id === M024_LAST_OPENROUTER),
  ];
  return ordered.slice(0, M024_OPENROUTER_MAX_ATTEMPTS);
}

function toolCallBody(model: string): string {
  return JSON.stringify({
    model,
    max_tokens: 256,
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
  });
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
    body: toolCallBody(input.model),
  });
  return attemptedOutcome({
    keyPresent: true,
    model: input.model,
    result,
    okOutcome: 'one tool-capable request completed',
    toolCapable: true,
  });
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
      contents: [{ role: 'user', parts: [{ text: 'Call the ping tool with value ok.' }] }],
      tools: [
        {
          functionDeclarations: [
            {
              name: 'ping',
              description: 'Return the given value',
              parameters: {
                type: 'OBJECT',
                properties: { value: { type: 'STRING' } },
                required: ['value'],
              },
            },
          ],
        },
      ],
      generationConfig: { maxOutputTokens: 256 },
    }),
  });
  return attemptedOutcome({
    keyPresent: true,
    model: M024_GEMINI_MODEL,
    result,
    okOutcome: 'one tool-capable request completed',
    toolCapable: true,
  });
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
    body: toolCallBody(model),
  });
  return attemptedOutcome({
    keyPresent: false,
    model,
    result,
    okOutcome: 'one local tool-call probe completed',
    toolCapable: true,
  });
}

function memorySample(): { totalMiB: number; availableMiB: number } {
  const totalMiB = Math.round(os.totalmem() / (1024 * 1024));
  const availableMiB = Math.round(os.freemem() / (1024 * 1024));
  return { totalMiB, availableMiB };
}

async function runGroq(keyOk: boolean): Promise<ProbeOutcome> {
  if (!keyOk) {
    return {
      status: 'no_secret',
      keyPresent: false,
      model: M024_GROQ_MODEL,
      httpStatus: null,
      outcome: 'GROQ_API_KEY is absent',
      redactedResponse: null,
    };
  }
  return probeOpenAiCompat({
    url: 'https://api.groq.com/openai/v1/chat/completions',
    apiKey: process.env.GROQ_API_KEY ?? '',
    model: M024_GROQ_MODEL,
  });
}

async function runOpenRouter(keyOk: boolean): Promise<Record<string, unknown>> {
  const catalogFetchedAt = new Date().toISOString();
  const catalog = await fetchJson('https://openrouter.ai/api/v1/models');
  const freeIds = toolCapableFreeIds(catalog.json);
  const fallbackOrder = openRouterFallbackOrder(freeIds);
  const catalogRecord = {
    catalogFetched: catalog.status === 200,
    catalogHttpStatus: catalog.status,
    catalogFetchedAt,
    catalogFetchedOn: catalogFetchedAt.slice(0, 10),
    toolCapableFreeIds: freeIds,
    maxAttempts: M024_OPENROUTER_MAX_ATTEMPTS,
    fallbackOrder,
  };
  if (!keyOk) {
    return {
      status: 'no_secret',
      keyPresent: false,
      model: fallbackOrder[0] ?? null,
      httpStatus: null,
      outcome: 'OPENROUTER_API_KEY is absent',
      redactedResponse: null,
      ...catalogRecord,
      attempts: [],
      answeredBy: null,
    };
  }
  if (fallbackOrder.length === 0) {
    return {
      status: 'not_run',
      keyPresent: true,
      model: null,
      httpStatus: null,
      outcome: 'catalog had no allowed tool-capable :free id',
      redactedResponse: null,
      ...catalogRecord,
      attempts: [],
      answeredBy: null,
    };
  }

  const attempts: Record<string, unknown>[] = [];
  let last: ProbeOutcome | null = null;
  for (const model of fallbackOrder) {
    last = await probeOpenAiCompat({
      url: 'https://openrouter.ai/api/v1/chat/completions',
      apiKey: process.env.OPENROUTER_API_KEY ?? '',
      model,
    });
    attempts.push({
      model,
      httpStatus: last.httpStatus,
      toolCallReturned: last.toolCallReturned === true,
      outcome: last.outcome,
      redactedResponse: last.redactedResponse,
    });
    if (last.httpStatus !== 429) {
      break;
    }
  }
  if (last === null) {
    throw new Error('OpenRouter fallback sent no request');
  }
  const ok = last.httpStatus !== null && last.httpStatus >= 200 && last.httpStatus < 300;
  const answeredBy = ok ? last.model : null;
  const outcome =
    answeredBy !== null
      ? `${answeredBy} answered on attempt ${attempts.length} of ${fallbackOrder.length}`
      : last.httpStatus === 429
        ? `every attempt stopped on HTTP 429 (${attempts.length} of ${fallbackOrder.length})`
        : `attempt ${attempts.length} failed with HTTP ${last.httpStatus}; no further attempts`;
  return { ...last, outcome, ...catalogRecord, attempts, answeredBy };
}

async function runGeminiApi(keys: Record<string, boolean>): Promise<Record<string, unknown>> {
  const keyName = keys.GEMINI_API_KEY
    ? 'GEMINI_API_KEY'
    : keys.GOOGLE_API_KEY
      ? 'GOOGLE_API_KEY'
      : null;
  if (keyName === null) {
    return {
      status: 'no_secret',
      keyPresent: false,
      model: M024_GEMINI_MODEL,
      httpStatus: null,
      outcome: 'GEMINI_API_KEY and GOOGLE_API_KEY are absent',
      redactedResponse: null,
      keyName: null,
    };
  }
  const probedAt = new Date().toISOString();
  const probed = await probeGemini(process.env[keyName] ?? '');
  return { ...probed, keyName, probedAt };
}

async function runOllama(repoRoot: string): Promise<Record<string, unknown>> {
  const p000 = requirePacket(repoRoot, P000_REL);
  const p000Ollama = isRecord(p000.ollama) ? p000.ollama : {};
  const tags = await ollamaTags();
  const loadedModel = tags[0] ?? null;
  const measured = {
    p000ModelLoad: typeof p000Ollama.modelLoad === 'string' ? p000Ollama.modelLoad : null,
    models: tags,
    memory: memorySample(),
    p000Reason: typeof p000Ollama.reason === 'string' ? p000Ollama.reason : null,
  };
  if (p000Ollama.modelLoad !== 'loaded') {
    return {
      status: 'not_run',
      keyPresent: false,
      model: null,
      httpStatus: null,
      outcome: 'P000 did not load a model',
      redactedResponse: null,
      ...measured,
    };
  }
  if (loadedModel === null) {
    return {
      status: 'not_run',
      keyPresent: false,
      model: null,
      httpStatus: null,
      outcome: 'no local Ollama model is loaded',
      redactedResponse: null,
      ...measured,
    };
  }
  const probed = await probeOllama(loadedModel);
  return { ...probed, ...measured };
}

const LIMITS: Record<M024Route, Record<string, unknown> | null> = {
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
    note: 'Free :free calls need OPENROUTER_API_KEY. Catalog listing does not. Up to 3 allowed :free ids, one request each; move on only after HTTP 429. Do not buy credits.',
  },
  geminiApi: {
    source: 'https://ai.google.dev/gemini-api/docs/rate-limits',
    redirectedTo: 'https://aistudio.google.com/docs/rate-limits',
    pricing: 'https://ai.google.dev/gemini-api/docs/pricing',
    model: M024_GEMINI_MODEL,
    note: 'Official pages rechecked on the run day. The pinned model is free of charge on the Free tier. 2.5 models are limited to accounts that already used them. Model-specific free-tier RPM, TPM, and RPD vary by account and are viewed in AI Studio.',
  },
  ollama: null,
};

export interface M024RunOptions {
  /** Routes to rerun. Unlisted routes keep their records from the committed packet. */
  routes?: readonly M024Route[];
}

export async function runLiveRoutesM024(
  repoRoot: string,
  options: M024RunOptions = {},
): Promise<Record<string, unknown>> {
  const selected = new Set<M024Route>(options.routes ?? M024_ROUTES);
  const partial = selected.size < M024_ROUTES.length;
  const prior = partial ? requirePacket(repoRoot, PACKET_REL) : {};
  const priorKeys = isRecord(prior.keys) ? prior.keys : {};
  const priorLimits = isRecord(prior.limits) ? prior.limits : {};
  const priorRerun = Array.isArray(prior.rerunRoutes) ? prior.rerunRoutes : [];
  const rerunRoutes = M024_ROUTES.filter(
    (route) => selected.has(route) || priorRerun.includes(route),
  );

  const carried = (route: M024Route): Record<string, unknown> => {
    const record = prior[route];
    if (!isRecord(record)) {
      throw new Error(`cannot keep ${route}: committed packet has no record`);
    }
    return record;
  };

  const keys: Record<string, boolean> = {};
  for (const route of M024_ROUTES) {
    for (const name of ROUTE_KEYS[route]) {
      if (selected.has(route)) {
        keys[name] = keyPresent(name);
      } else if (typeof priorKeys[name] === 'boolean') {
        keys[name] = priorKeys[name];
      } else {
        throw new Error(`cannot keep ${route}: committed packet has no ${name} boolean`);
      }
    }
  }

  const groq = selected.has('groq') ? await runGroq(keys.GROQ_API_KEY) : carried('groq');
  const openrouter = selected.has('openrouter')
    ? await runOpenRouter(keys.OPENROUTER_API_KEY)
    : carried('openrouter');
  const geminiApi = selected.has('geminiApi') ? await runGeminiApi(keys) : carried('geminiApi');
  const ollama = selected.has('ollama') ? await runOllama(repoRoot) : carried('ollama');

  const limits: Record<string, unknown> = {};
  for (const route of M024_ROUTES) {
    const fresh = LIMITS[route];
    if (fresh === null) {
      continue;
    }
    limits[route] =
      selected.has(route) || !isRecord(priorLimits[route]) ? fresh : priorLimits[route];
  }

  const recheckedOn =
    typeof openrouter.catalogFetchedOn === 'string'
      ? openrouter.catalogFetchedOn
      : new Date().toISOString().slice(0, 10);

  const packet = {
    workOrder: 'M024',
    machineId: M024_MACHINE_ID,
    generator: M024_GENERATOR,
    metricSource: 'generated',
    label: M024_LABEL,
    replacesM017: false,
    m017Packet: M017_REL,
    recheckedOn,
    spend: false,
    keys,
    limits,
    ...(partial ? { rerunRoutes } : {}),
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

function checkOpenRouterAttempts(openrouter: Record<string, unknown>): void {
  const order = openrouter.fallbackOrder;
  if (
    !Array.isArray(order) ||
    order.length > M024_OPENROUTER_MAX_ATTEMPTS ||
    order.some((id) => typeof id !== 'string' || bannedOpenRouterId(id) || !id.endsWith(':free')) ||
    new Set(order).size !== order.length
  ) {
    throw new Error('banned OpenRouter alias or bad fallback order');
  }
  const attempts = openrouter.attempts;
  if (!Array.isArray(attempts)) {
    throw new Error('missing OpenRouter attempts');
  }
  if (openrouter.status !== 'probed') {
    if (attempts.length !== 0 || openrouter.answeredBy !== null) {
      throw new Error('unprobed OpenRouter route records attempts');
    }
    return;
  }
  if (attempts.length === 0 || attempts.length > M024_OPENROUTER_MAX_ATTEMPTS) {
    throw new Error('OpenRouter attempts must be 1 to 3');
  }
  const seen = new Set<string>();
  attempts.forEach((attempt, index) => {
    if (
      !isRecord(attempt) ||
      typeof attempt.model !== 'string' ||
      typeof attempt.httpStatus !== 'number' ||
      typeof attempt.toolCallReturned !== 'boolean' ||
      !('redactedResponse' in attempt)
    ) {
      throw new Error('OpenRouter attempt is incomplete');
    }
    if (seen.has(attempt.model)) {
      throw new Error('OpenRouter model retried');
    }
    seen.add(attempt.model);
    if (attempt.model !== order[index]) {
      throw new Error('OpenRouter attempt is out of fallback order');
    }
    if (index < attempts.length - 1 && attempt.httpStatus !== 429) {
      throw new Error('OpenRouter fallback continued after a non-429 response');
    }
  });
  const last = attempts[attempts.length - 1] as Record<string, unknown>;
  if (last.httpStatus === 429 && attempts.length < order.length) {
    throw new Error('OpenRouter fallback stopped early on HTTP 429');
  }
  if (openrouter.model !== last.model || openrouter.httpStatus !== last.httpStatus) {
    throw new Error('OpenRouter route does not match its last attempt');
  }
  const lastOk =
    typeof last.httpStatus === 'number' && last.httpStatus >= 200 && last.httpStatus < 300;
  if (openrouter.answeredBy !== (lastOk ? last.model : null)) {
    throw new Error('OpenRouter answeredBy does not match the attempts');
  }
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
  if (
    /Bearer\s+(?!\[redacted\])\S+/i.test(text) ||
    /sk-[A-Za-z0-9_-]{8,}/.test(text) ||
    /gsk_[A-Za-z0-9]{8,}/.test(text) ||
    /AIza[0-9A-Za-z_-]{20,}/.test(text)
  ) {
    throw new Error('printed key');
  }
  if (
    /"apiKey"\s*:|"authorization"\s*:|"x-goog-api-key"\s*:|"GROQ_API_KEY"\s*:\s*"[^"]+"/i.test(text)
  ) {
    throw new Error('printed key');
  }
  if (/"user_id"\s*:\s*"(?!\[redacted\]")/.test(text.replace(/\\"/g, '"'))) {
    throw new Error('unredacted user_id');
  }
  if (
    'rerunRoutes' in packet &&
    (!Array.isArray(packet.rerunRoutes) ||
      packet.rerunRoutes.some((route) => !(M024_ROUTES as readonly unknown[]).includes(route)))
  ) {
    throw new Error('rerunRoutes names an unknown route');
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
    if (!(ROUTE_STATUSES as readonly string[]).includes(route.status)) {
      throw new Error('route status is not probed, no_secret, or not_run');
    }
    if (route.status === 'no_secret' && route.keyPresent) {
      throw new Error('present key recorded as no_secret');
    }
    if (route.status === 'probed' && typeof route.httpStatus !== 'number') {
      throw new Error('probed route has no HTTP status');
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
  if (
    typeof openrouter.catalogFetchedAt !== 'string' ||
    Number.isNaN(Date.parse(openrouter.catalogFetchedAt)) ||
    openrouter.catalogFetchedOn !== openrouter.catalogFetchedAt.slice(0, 10)
  ) {
    throw new Error('missing OpenRouter catalog date');
  }
  if (typeof openrouter.model === 'string' && bannedOpenRouterId(openrouter.model)) {
    throw new Error('banned OpenRouter alias');
  }
  checkOpenRouterAttempts(openrouter);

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
