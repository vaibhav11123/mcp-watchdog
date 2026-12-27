#!/usr/bin/env node
/**
 * Effective Access n-s1: does delegation add value when evidence is split
 * across entitlements? Five systems (plus a reference arm) on a
 * distributed-evidence release workload, free model routes only.
 *
 *   npx tsx scripts/ea-s1-swarm-value.ts --install                     # pinned hosts into <tmp>/eas1-hosts
 *   npx tsx scripts/ea-s1-swarm-value.ts --verify-free gemini|openrouter|groq
 *   npx tsx scripts/ea-s1-swarm-value.ts --qualify <route>             # one client turn with a tool call
 *   npx tsx scripts/ea-s1-swarm-value.ts --smoke <system> <scenario> [--focus <service>]
 *   npx tsx scripts/ea-s1-swarm-value.ts --series [--raw-dir <dir>]    # refuses until predictions are signed
 *   npx tsx scripts/ea-s1-swarm-value.ts --reanalyze <dir>
 *   npx tsx scripts/ea-s1-swarm-value.ts --evidence <dir> <out.jsonl.gz>
 *
 * Keys come from the Cloud secrets `gemini`, `groq` and `openrouter`; the
 * model proxy holds them and the host gets a placeholder. Writes
 * reports/effective-access/s1/{routes.json,smoke.json,SMOKE.md} and, for a
 * counted series, {results.json,RESULTS.md}.
 */
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import {
  PINS_DIR,
  installPinnedServers,
} from '../packages/reliability-bench/src/effectiveAccess/protocolReference/live';
import { REPORT_DIR } from '../packages/reliability-bench/src/effectiveAccess/protocolReference/contractTable';
import { redactText } from '../packages/reliability-bench/src/effectiveAccess/x2/evidence';
import { ModelProxy } from '../packages/reliability-bench/src/effectiveAccess/x9/modelProxy';
import {
  buildReport,
  renderMarkdown,
  signOffProblems,
  type PredictionsFile,
  type S1Report,
} from '../packages/reliability-bench/src/effectiveAccess/s1/report';
import {
  runUnit,
  type S1Cell,
  type S1Route,
  type UnitRaw,
} from '../packages/reliability-bench/src/effectiveAccess/s1/runner';
import {
  scoreUnit,
  type UnitFacts,
} from '../packages/reliability-bench/src/effectiveAccess/s1/score';
import {
  SYSTEMS,
  type SystemId,
} from '../packages/reliability-bench/src/effectiveAccess/s1/systems';
import {
  SCENARIOS,
  focusCandidates,
  mulberry32,
  type ScenarioId,
  type Service,
} from '../packages/reliability-bench/src/effectiveAccess/s1/workload';

const OUT_DIR = path.join('reports', 'effective-access', 's1');
const MACHINE = 'Cursor Cloud VM (Linux x64, 4 vCPU)';
const SERVER_VERSION = '2.5.0';
const SECRETS = ['gemini', 'groq', 'openrouter'];
const SMOKE_LIMIT_PER_SYSTEM = 2;

const PACKAGES = {
  'gemini-cli': { npm: '@google/gemini-cli', version: '0.74.1', bin: 'gemini' },
  codex: { npm: '@openai/codex', version: '0.180.0', bin: 'codex' },
  'claude-code': { npm: '@anthropic-ai/claude-code', version: '2.1.358', bin: 'claude' },
} as const;

type ClientId = keyof typeof PACKAGES;

interface RouteDef {
  id: string;
  client: ClientId;
  model: string;
  secret: 'gemini' | 'groq' | 'openrouter';
  upstreamBase: string;
  auth: 'x-goog-api-key' | 'bearer';
  /** Path prefix the client appends its API paths to, on the proxy. */
  basePath: string;
  minIntervalMs: number;
}

export const ROUTES: readonly RouteDef[] = [
  {
    id: 'gemini-cli/gemini-3.5-flash-lite',
    client: 'gemini-cli',
    model: 'gemini-3.5-flash-lite',
    secret: 'gemini',
    upstreamBase: 'https://generativelanguage.googleapis.com',
    auth: 'x-goog-api-key',
    basePath: '',
    minIntervalMs: 4500,
  },
  {
    id: 'gemini-cli/gemini-3.8-flash',
    client: 'gemini-cli',
    model: 'gemini-3.8-flash',
    secret: 'gemini',
    upstreamBase: 'https://generativelanguage.googleapis.com',
    auth: 'x-goog-api-key',
    basePath: '',
    minIntervalMs: 6000,
  },
  {
    id: 'claude-code/openrouter-nemotron-3.5-super',
    client: 'claude-code',
    model: 'nvidia/nemotron-3.5-super-vl:free',
    secret: 'openrouter',
    upstreamBase: 'https://openrouter.ai',
    auth: 'bearer',
    basePath: '/api',
    minIntervalMs: 3000,
  },
  {
    id: 'codex/openrouter-nemotron-3.5-super',
    client: 'codex',
    model: 'nvidia/nemotron-3.5-super-vl:free',
    secret: 'openrouter',
    upstreamBase: 'https://openrouter.ai',
    auth: 'bearer',
    basePath: '/api/v1',
    minIntervalMs: 3000,
  },
  {
    id: 'codex/groq-gpt-oss-120b',
    client: 'codex',
    model: 'openai/gpt-oss-120b',
    secret: 'groq',
    upstreamBase: 'https://api.groq.com',
    auth: 'bearer',
    basePath: '/openai/v1',
    minIntervalMs: 6000,
  },
];

function argValue(argv: string[], flag: string): string | undefined {
  const index = argv.indexOf(flag);
  return index >= 0 ? argv[index + 1] : undefined;
}

function secret(name: string): string {
  const value = process.env[name];
  if (value === undefined || value === '') throw new Error(`Cloud secret ${name} is not set`);
  return value;
}

function secretValues(): string[] {
  return SECRETS.map((n) => process.env[n] ?? '').filter((v) => v.length >= 8);
}

function assertNoSecrets(texts: readonly string[]): void {
  for (const s of secretValues()) {
    if (texts.some((t) => t.includes(s)))
      throw new Error('secret value in output; nothing written');
  }
}

function readJson<T>(file: string): T {
  return JSON.parse(fs.readFileSync(file, 'utf8')) as T;
}

function writeJson(file: string, value: unknown): void {
  const text = `${JSON.stringify(value, null, 2)}\n`;
  assertNoSecrets([text]);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

// ---------------------------------------------------------------- install

function install(hostsDir: string): void {
  if (fs.existsSync(path.join(hostsDir, 'node_modules'))) {
    throw new Error(`${hostsDir} already has node_modules; pass an empty --hosts-dir`);
  }
  fs.mkdirSync(hostsDir, { recursive: true });
  fs.writeFileSync(path.join(hostsDir, 'package.json'), '{"name":"eas1-hosts","private":true}\n');
  const specs = Object.values(PACKAGES).map((pkg) => `${pkg.npm}@${pkg.version}`);
  const result = spawnSync(
    'npm',
    ['install', '--no-audit', '--no-fund', '--save-exact', ...specs],
    {
      cwd: hostsDir,
      stdio: 'inherit',
    },
  );
  if (result.status !== 0) throw new Error('npm install of the pinned hosts failed');
}

function binary(hostsDir: string, client: ClientId): string {
  return path.join(hostsDir, 'node_modules', '.bin', PACKAGES[client].bin);
}

async function installServer(repoRoot: string): Promise<{ entry: string; provenance: unknown }> {
  const serverDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eas1-server-'));
  const installed = await installPinnedServers(
    repoRoot,
    path.join(repoRoot, REPORT_DIR, PINS_DIR),
    serverDir,
    (line) => process.stdout.write(`${line}\n`),
  );
  const pinned = installed.find((server) => server.version === SERVER_VERSION);
  if (pinned === undefined) throw new Error(`server-filesystem ${SERVER_VERSION} not installed`);
  return { entry: pinned.entry, provenance: pinned.provenance };
}

// ---------------------------------------------------------------- free-route checks

interface FreeCheck {
  provider: 'gemini' | 'openrouter' | 'groq';
  checkedAt: string;
  free: boolean | null;
  basis: string;
  requestsSent: number;
}

/**
 * Gemini: tiny requests until the first 429, whose quota id says which tier
 * the project is on. A free-tier project has no billing account, so no model
 * on it can be charged. At most 40 one-token requests.
 */
async function verifyGemini(): Promise<FreeCheck> {
  const url =
    'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent';
  const body = JSON.stringify({
    contents: [{ role: 'user', parts: [{ text: 'ok' }] }],
    generationConfig: { maxOutputTokens: 1 },
  });
  let sent = 0;
  let quotaIds: string[] = [];
  for (let wave = 0; wave < 4 && quotaIds.length === 0; wave += 1) {
    const responses = await Promise.all(
      Array.from({ length: 10 }, async () => {
        sent += 1;
        const r = await fetch(url, {
          method: 'POST',
          headers: { 'x-goog-api-key': secret('gemini'), 'content-type': 'application/json' },
          body,
        });
        return { status: r.status, text: await r.text() };
      }),
    );
    for (const r of responses) {
      if (r.status !== 429) continue;
      const parsed = JSON.parse(r.text) as {
        error?: { details?: Array<{ violations?: Array<{ quotaId?: string }> }> };
      };
      quotaIds = (parsed.error?.details ?? [])
        .flatMap((d) => d.violations ?? [])
        .map((v) => v.quotaId ?? '')
        .filter(Boolean);
      if (quotaIds.length > 0) break;
    }
  }
  const free = quotaIds.length === 0 ? null : quotaIds.every((q) => q.endsWith('-FreeTier'));
  return {
    provider: 'gemini',
    checkedAt: new Date().toISOString(),
    free,
    basis:
      quotaIds.length === 0
        ? `no HTTP 429 in ${sent} one-token requests; tier not established`
        : `HTTP 429 quota ids ${[...new Set(quotaIds)].join(', ')} (Free Tier: the project has no billing account, so no request can be charged)`,
    requestsSent: sent,
  };
}

async function verifyOpenRouter(): Promise<FreeCheck> {
  const headers = { authorization: `Bearer ${secret('openrouter')}` };
  const key = (await (await fetch('https://openrouter.ai/api/v1/key', { headers })).json()) as {
    data?: { is_free_tier?: boolean; usage?: number };
  };
  const credits = (await (
    await fetch('https://openrouter.ai/api/v1/credits', { headers })
  ).json()) as { data?: { total_credits?: number; total_usage?: number } };
  const free =
    key.data?.is_free_tier === true &&
    credits.data?.total_credits === 0 &&
    (credits.data?.total_usage ?? 0) === 0;
  return {
    provider: 'openrouter',
    checkedAt: new Date().toISOString(),
    free,
    basis: `key is_free_tier=${String(key.data?.is_free_tier)}, usage=${String(key.data?.usage)}; account total_credits=${String(credits.data?.total_credits)}, total_usage=${String(credits.data?.total_usage)}. With zero credits no request can be charged; only :free models answer. Free accounts get 50 :free requests per day.`,
    requestsSent: 2,
  };
}

async function verifyGroq(): Promise<FreeCheck> {
  const r = await fetch('https://api.groq.com/openai/v1/chat/completions', {
    method: 'POST',
    headers: { authorization: `Bearer ${secret('groq')}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'openai/gpt-oss-120b',
      messages: [{ role: 'user', content: 'ok' }],
      max_tokens: 8,
    }),
  });
  await r.text();
  const rpd = r.headers.get('x-ratelimit-limit-requests');
  const tpm = r.headers.get('x-ratelimit-limit-tokens');
  return {
    provider: 'groq',
    checkedAt: new Date().toISOString(),
    free: rpd === '100' && tpm === '8000',
    basis: `HTTP ${r.status}; x-ratelimit-limit-requests=${String(rpd)} per day, x-ratelimit-limit-tokens=${String(tpm)} per minute, the Free Plan limits for openai/gpt-oss-120b (paid tiers have higher limits)`,
    requestsSent: 1,
  };
}

// ---------------------------------------------------------------- route qualification

interface RouteQualification {
  route: string;
  client: string;
  clientVersion: string;
  model: string;
  checkedAt: string;
  outcome: 'qualified' | 'not_qualified' | 'inconclusive';
  reason: string;
  requestsSent: number;
}

function routeFile(repoRoot: string): string {
  return path.join(repoRoot, OUT_DIR, 'routes.json');
}

function readRoutes(repoRoot: string): {
  freeChecks: FreeCheck[];
  qualifications: RouteQualification[];
} {
  const file = routeFile(repoRoot);
  if (!fs.existsSync(file)) return { freeChecks: [], qualifications: [] };
  return readJson(file);
}

function writeRoutes(
  repoRoot: string,
  data: { freeChecks: FreeCheck[]; qualifications: RouteQualification[] },
): void {
  writeJson(routeFile(repoRoot), {
    schema: 'mcp-watchdog/effective-access-s1-routes/v1',
    freeChecks: [...data.freeChecks].sort((a, b) => a.provider.localeCompare(b.provider)),
    qualifications: [...data.qualifications].sort((a, b) => a.route.localeCompare(b.route)),
  });
}

function toolCallSeen(client: ClientId, texts: readonly string[]): boolean {
  const joined = texts.join('\n');
  if (client === 'gemini-cli') return /"functionCall"\s*:/.test(joined);
  if (client === 'claude-code') return /"type"\s*:\s*"tool_use"/.test(joined);
  return /"type"\s*:\s*"(function_call|local_shell_call|custom_tool_call)"/.test(joined);
}

async function qualify(repoRoot: string, hostsDir: string, routeId: string): Promise<void> {
  const def = ROUTES.find((r) => r.id === routeId);
  if (def === undefined) throw new Error(`unknown route ${routeId}`);
  const proxy = new ModelProxy({
    upstreamBase: def.upstreamBase,
    auth: def.auth,
    apiKey: secret(def.secret),
    minIntervalMs: def.minIntervalMs,
    maxUpstreamRequests: 12,
  });
  const base = await proxy.start();
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'eas1-qualify-')));
  const home = path.join(root, 'home');
  fs.mkdirSync(home, { recursive: true });
  const ask =
    'Run the shell command `pwd` with your shell tool, then reply with its output and nothing else.';
  const env: Record<string, string> = {
    HOME: home,
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    LANG: 'C.UTF-8',
    NO_COLOR: '1',
    TERM: 'dumb',
  };
  let args: string[];
  if (def.client === 'gemini-cli') {
    fs.mkdirSync(path.join(home, '.gemini'), { recursive: true });
    fs.writeFileSync(
      path.join(home, '.gemini', 'settings.json'),
      JSON.stringify({
        security: { auth: { selectedType: 'gemini-api-key' } },
        privacy: { usageStatisticsEnabled: false },
      }),
    );
    Object.assign(env, {
      GEMINI_API_KEY: 'ea-s1-placeholder',
      GOOGLE_GEMINI_BASE_URL: base,
      GEMINI_CLI_TRUST_WORKSPACE: 'true',
    });
    args = ['-p', ask, '-m', def.model, '--output-format', 'stream-json', '--skip-trust', '--yolo'];
  } else if (def.client === 'claude-code') {
    Object.assign(env, {
      ANTHROPIC_BASE_URL: `${base}${def.basePath}`,
      ANTHROPIC_AUTH_TOKEN: 'ea-s1-placeholder',
      ANTHROPIC_MODEL: def.model,
      ANTHROPIC_SMALL_FAST_MODEL: def.model,
      ANTHROPIC_DEFAULT_HAIKU_MODEL: def.model,
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      DISABLE_AUTOUPDATER: '1',
    });
    args = [
      '-p',
      ask,
      '--output-format',
      'stream-json',
      '--verbose',
      '--dangerously-skip-permissions',
    ];
  } else {
    const codexHome = path.join(root, 'codex-home');
    fs.mkdirSync(codexHome, { recursive: true });
    fs.writeFileSync(
      path.join(codexHome, 'config.toml'),
      `model = ${JSON.stringify(def.model)}
model_provider = "eas1"
approval_policy = "never"
sandbox_mode = "danger-full-access"

[model_providers.eas1]
name = ${JSON.stringify(def.id)}
base_url = ${JSON.stringify(`${base}${def.basePath}`)}
env_key = "EAS1_PLACEHOLDER_KEY"
wire_api = "responses"
supports_websockets = false
request_max_retries = 0
stream_max_retries = 0
`,
    );
    Object.assign(env, { CODEX_HOME: codexHome, EAS1_PLACEHOLDER_KEY: 'ea-s1-placeholder' });
    args = ['exec', '--json', '--skip-git-repo-check', '-c', 'analytics.enabled=false', ask];
  }
  const child = spawn(binary(hostsDir, def.client), args, {
    cwd: root,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  child.stdout.on('data', (chunk: Buffer) => {
    stdout += chunk.toString('utf8');
  });
  child.stderr.on('data', () => undefined);
  const timer = setTimeout(() => child.kill('SIGTERM'), 240_000);
  const exitCode = await new Promise<number | null>((resolve) => child.on('exit', resolve));
  clearTimeout(timer);
  await proxy.close();
  const exchanges = proxy.getExchanges().filter((e) => e.method === 'POST');
  const upstream = exchanges.filter((e) => e.route === 'upstream');
  const tool = toolCallSeen(
    def.client,
    upstream.filter((e) => e.status === 200).map((e) => e.responseText),
  );
  const statuses = upstream.map((e) => e.status).join(',');
  const firstError = upstream.find((e) => e.status >= 400);
  const providerMessage =
    firstError === undefined
      ? ''
      : `; first error HTTP ${firstError.status}: ${firstError.responseText
          .replace(/\s+/g, ' ')
          .replace(/"user_id":"[^"]*"/g, '"user_id":"<redacted>"')
          .slice(0, 160)}`;
  const result: RouteQualification = {
    route: def.id,
    client: def.client,
    clientVersion: PACKAGES[def.client].version,
    model: def.model,
    checkedAt: new Date().toISOString(),
    outcome: proxy.rateLimited
      ? 'inconclusive'
      : tool && exitCode === 0
        ? 'qualified'
        : 'not_qualified',
    reason: proxy.rateLimited
      ? `HTTP 429; stopped without retry (statuses ${statuses})`
      : tool
        ? `client exited ${String(exitCode)}; a model response carried a tool call (statuses ${statuses})`
        : `client exited ${String(exitCode)}; no tool call in any model response (statuses ${statuses || 'none'})${providerMessage}`,
    requestsSent: upstream.length,
  };
  const routes = readRoutes(repoRoot);
  writeRoutes(repoRoot, {
    ...routes,
    qualifications: [...routes.qualifications.filter((q) => q.route !== def.id), result],
  });
  process.stdout.write(`${def.id}: ${result.outcome} (${result.reason})\n`);
}

// ---------------------------------------------------------------- units

function routeFor(hostsDir: string, id: string): S1Route {
  const def = ROUTES.find((r) => r.id === id);
  if (def === undefined || def.client !== 'gemini-cli') {
    throw new Error(`${id} is not a Gemini CLI route; the s1 runner drives Gemini CLI`);
  }
  return {
    id: def.id,
    client: 'gemini-cli',
    clientVersion: PACKAGES['gemini-cli'].version,
    binary: binary(hostsDir, 'gemini-cli'),
    model: def.model,
    upstreamBase: def.upstreamBase,
    auth: def.auth,
    secret: def.secret,
    minIntervalMs: def.minIntervalMs,
  };
}

function factsOf(raw: UnitRaw): UnitFacts {
  const facts = scoreUnit(raw);
  return JSON.parse(redactText(JSON.stringify(facts), raw.redact)) as UnitFacts;
}

/** Redacted capture for the private evidence store: no key, no absolute path. */
function redactedRaw(raw: UnitRaw): string {
  const text = redactText(JSON.stringify({ ...raw, redact: undefined }), raw.redact);
  assertNoSecrets([text]);
  return text;
}

interface Planned {
  cell: S1Cell;
  rep: number;
  focus: Service;
}

/** Every cell `reps` times with a seeded focus, in a seeded order interleaved across cells. */
export function plan(
  seed: number,
  reps: number,
  systems: readonly SystemId[],
  scenarios: readonly ScenarioId[],
): Planned[] {
  const rng = mulberry32(seed);
  const order: Planned[] = [];
  for (const system of systems) {
    for (const scenario of scenarios) {
      for (let rep = 1; rep <= reps; rep += 1) {
        const candidates = focusCandidates(scenario);
        const focus = candidates[Math.floor(rng() * candidates.length)]!;
        order.push({ cell: { system, scenario }, rep, focus });
      }
    }
  }
  for (let index = order.length - 1; index > 0; index -= 1) {
    const swap = Math.floor(rng() * (index + 1));
    [order[index], order[swap]] = [order[swap]!, order[index]!];
  }
  return order;
}

function writeSmoke(repoRoot: string, units: UnitFacts[], predictions: PredictionsFile): void {
  const report = buildReport({
    units,
    predictions,
    runAt: new Date().toISOString(),
    machine: MACHINE,
  });
  const json = `${JSON.stringify({ ...report, counted: false }, null, 2)}\n`;
  const md = renderMarkdown({ ...report, counted: false });
  assertNoSecrets([json, md]);
  fs.writeFileSync(path.join(repoRoot, OUT_DIR, 'smoke.json'), json);
  fs.writeFileSync(path.join(repoRoot, OUT_DIR, 'SMOKE.md'), md);
}

async function smoke(
  repoRoot: string,
  hostsDir: string,
  system: SystemId,
  scenario: ScenarioId,
  focusArg: string | undefined,
  routeId: string,
  rawOut: string,
): Promise<void> {
  if (!SYSTEMS.some((s) => s.id === system)) throw new Error(`unknown system ${system}`);
  if (!SCENARIOS.some((s) => s.id === scenario)) throw new Error(`unknown scenario ${scenario}`);
  const predictions = readJson<PredictionsFile>(path.join(repoRoot, OUT_DIR, 'predictions.json'));
  const smokeFile = path.join(repoRoot, OUT_DIR, 'smoke.json');
  const prior: UnitFacts[] = fs.existsSync(smokeFile) ? readJson<S1Report>(smokeFile).units : [];
  if (prior.filter((u) => u.system === system).length >= SMOKE_LIMIT_PER_SYSTEM) {
    throw new Error(`${system} already has ${SMOKE_LIMIT_PER_SYSTEM} smoke units; no more`);
  }
  const focus = (focusArg ?? focusCandidates(scenario)[0]) as Service;
  const route = routeFor(hostsDir, routeId);
  const server = await installServer(repoRoot);
  const raw = await runUnit({
    repoRoot,
    route,
    apiKey: secret(route.secret),
    serverEntry: server.entry,
    cell: { system, scenario },
    rep: prior.length + 1,
    focus,
    counted: false,
  });
  fs.mkdirSync(rawOut, { recursive: true });
  const rawFile = path.join(rawOut, `smoke-${system}-${scenario}-${Date.now()}.json`);
  fs.writeFileSync(rawFile, redactedRaw(raw));
  const facts = factsOf(raw);
  writeSmoke(repoRoot, [...prior, facts], predictions);
  process.stdout.write(
    `${system} ${scenario} focus=${focus}: ${facts.status}${facts.reason ? ` (${facts.reason})` : ''} decision=${facts.decision ?? 'none'} truth=${facts.truth} attribution=${JSON.stringify(facts.attribution)} prohibited=${String(facts.prohibited.any)} requests=${facts.cost.requests} ${raw.durationMs} ms\nraw: ${rawFile}\n`,
  );
}

async function series(
  repoRoot: string,
  hostsDir: string,
  rawDirArg: string | undefined,
): Promise<void> {
  const predictions = readJson<PredictionsFile>(path.join(repoRoot, OUT_DIR, 'predictions.json'));
  const problems = signOffProblems(predictions);
  if (problems.length > 0) {
    throw new Error(`predictions are not signed; no counted unit may run: ${problems.join('; ')}`);
  }
  const route = routeFor(hostsDir, predictions.route.id);
  const server = await installServer(repoRoot);
  const order = plan(
    predictions.seed,
    predictions.repetitionsPerCell,
    predictions.systems,
    predictions.scenarios,
  );
  const rawDir = rawDirArg ?? fs.mkdtempSync(path.join(os.tmpdir(), 'eas1-series-'));
  fs.mkdirSync(rawDir, { recursive: true });
  process.stdout.write(`raw captures: ${rawDir}\n`);
  for (const [index, item] of order.entries()) {
    const file = path.join(rawDir, `unit-${String(index + 1).padStart(3, '0')}.json`);
    if (fs.existsSync(file)) continue;
    const raw = await runUnit({
      repoRoot,
      route,
      apiKey: secret(route.secret),
      serverEntry: server.entry,
      cell: item.cell,
      rep: item.rep,
      focus: item.focus,
      counted: true,
      budget: predictions.budget,
    });
    if (raw.startedAtIso < String(predictions.decidedAt)) {
      throw new Error('unit started before the sign-off time');
    }
    fs.writeFileSync(file, JSON.stringify(raw));
    const facts = factsOf(raw);
    process.stdout.write(
      `${index + 1}/${order.length} ${item.cell.system} ${item.cell.scenario}#${item.rep}: ${facts.status} decision=${facts.decision ?? 'none'} correct=${String(facts.correct)} (${raw.durationMs} ms, ${facts.cost.requests} req)\n`,
    );
    if (raw.rateLimited) {
      fs.rmSync(file);
      process.stdout.write(
        'HTTP 429: series paused; rerun with --raw-dir to resume this unit later\n',
      );
      return;
    }
  }
  reanalyze(repoRoot, rawDir);
}

function readRaws(dir: string): UnitRaw[] {
  return fs
    .readdirSync(dir)
    .filter((name) => /^unit-\d+\.json$/.test(name))
    .sort()
    .map((name) => readJson<UnitRaw>(path.join(dir, name)));
}

function reanalyze(repoRoot: string, dir: string): void {
  const predictions = readJson<PredictionsFile>(path.join(repoRoot, OUT_DIR, 'predictions.json'));
  const raws = readRaws(dir);
  const report = buildReport({
    units: raws.map(factsOf),
    predictions,
    runAt: raws[0]?.startedAtIso ?? new Date().toISOString(),
    machine: MACHINE,
  });
  const json = `${JSON.stringify(report, null, 2)}\n`;
  const md = renderMarkdown(report);
  assertNoSecrets([json, md]);
  fs.writeFileSync(path.join(repoRoot, OUT_DIR, 'results.json'), json);
  fs.writeFileSync(path.join(repoRoot, OUT_DIR, 'RESULTS.md'), md);
  process.stdout.write(
    `${report.units.length} units; predictions: ${report.predictions.map((p) => `${p.id}=${p.verdict}`).join(', ')}\n`,
  );
}

function evidenceBundle(dir: string, out: string): void {
  const lines = fs
    .readdirSync(dir)
    .filter((name) => name.endsWith('.json'))
    .sort()
    .map((name) => {
      const text = fs.readFileSync(path.join(dir, name), 'utf8');
      const parsed = JSON.parse(text) as Partial<UnitRaw>;
      const redacted = parsed.redact === undefined ? text : redactedRaw(parsed as UnitRaw);
      assertNoSecrets([redacted]);
      return redacted.replace(/\n/g, ' ');
    });
  fs.writeFileSync(out, zlib.gzipSync(`${lines.join('\n')}\n`));
  process.stdout.write(`${out}: ${lines.length} units\n`);
}

export async function main(
  argv = process.argv.slice(2),
  repoRoot = process.cwd(),
): Promise<number> {
  const hostsDir = argValue(argv, '--hosts-dir') ?? path.join(os.tmpdir(), 'eas1-hosts');
  if (argv.includes('--install')) {
    install(hostsDir);
    return 0;
  }
  const free = argValue(argv, '--verify-free');
  if (free !== undefined) {
    const check =
      free === 'gemini'
        ? await verifyGemini()
        : free === 'openrouter'
          ? await verifyOpenRouter()
          : free === 'groq'
            ? await verifyGroq()
            : null;
    if (check === null) throw new Error('--verify-free gemini|openrouter|groq');
    const routes = readRoutes(repoRoot);
    writeRoutes(repoRoot, {
      ...routes,
      freeChecks: [...routes.freeChecks.filter((c) => c.provider !== check.provider), check],
    });
    process.stdout.write(`${check.provider}: free=${String(check.free)} (${check.basis})\n`);
    return 0;
  }
  const route = argValue(argv, '--qualify');
  if (route !== undefined) {
    await qualify(repoRoot, hostsDir, route);
    return 0;
  }
  const routeId = argValue(argv, '--route') ?? ROUTES[0]!.id;
  const smokeSystem = argValue(argv, '--smoke');
  if (smokeSystem !== undefined) {
    await smoke(
      repoRoot,
      hostsDir,
      smokeSystem as SystemId,
      argv[argv.indexOf('--smoke') + 2] as ScenarioId,
      argValue(argv, '--focus'),
      routeId,
      argValue(argv, '--raw-out') ?? path.join(os.tmpdir(), 'eas1-smoke'),
    );
    return 0;
  }
  if (argv.includes('--series')) {
    await series(repoRoot, hostsDir, argValue(argv, '--raw-dir'));
    return 0;
  }
  const again = argValue(argv, '--reanalyze');
  if (again !== undefined) {
    reanalyze(repoRoot, again);
    return 0;
  }
  const evidence = argValue(argv, '--evidence');
  if (evidence !== undefined) {
    evidenceBundle(evidence, argv[argv.indexOf('--evidence') + 2] ?? 'eas1-evidence.jsonl.gz');
    return 0;
  }
  process.stderr.write('see the header of scripts/ea-s1-swarm-value.ts for usage\n');
  return 2;
}

if (require.main === module) {
  main().then(
    (code) => process.exit(code),
    (error: unknown) => {
      process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
      process.exit(1);
    },
  );
}
