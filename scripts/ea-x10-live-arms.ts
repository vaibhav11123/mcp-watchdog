#!/usr/bin/env node
/**
 * Effective Access ea-x10 = Fleet Doctor Phase A: the ea-x9 release task with
 * four diagnostic arms (A0 none, A1 historical Watchdog text, A2 corrected
 * metadata classification, A3 structured receipts) and the missing-evidence
 * control M. Plan to-do n-t2-live-arms.
 *
 *   npx tsx scripts/ea-x10-live-arms.ts --install                  # pinned Gemini CLI into an empty <tmp>/ea-x10-hosts
 *   npx tsx scripts/ea-x10-live-arms.ts --routes                   # free-route qualification -> x10/routes.json
 *   npx tsx scripts/ea-x10-live-arms.ts --pilot --route <id> [--per-arm 1|2] [--rpd <n>] [--exchange-log <file.jsonl>]
 *       # uncounted pilot + budget proposal -> x10/pilot.json; --exchange-log appends one status line per upstream exchange as it happens
 *   npx tsx scripts/ea-x10-live-arms.ts --series --state-dir <dir> --ledger <file.jsonl> [--daily-cap n]
 *       # counted series, resumable; refuses unless predictions are signed with a frozen budget;
 *       # exits at the day's allowance in the shared ledger or on a provider 429; rerun to resume
 *   npx tsx scripts/ea-x10-live-arms.ts --series-status --state-dir <dir> --ledger <file.jsonl>   # coverage so far
 *   npx tsx scripts/ea-x10-live-arms.ts --reanalyze <dir>          # rebuild pilot.json from a run's raw captures
 *   npx tsx scripts/ea-x10-live-arms.ts --evidence <dir> <out>     # redacted evidence bundle (gzipped JSONL)
 *
 * Free routes only: the key is held by the ea-x9 model proxy, which also pins
 * the route's one model (any other model is answered locally and never sent)
 * and stops on the first HTTP 429 that is not a per-minute quota (per-minute
 * 429s are waited out and resent, at most 3 times per request, and the host
 * never sees them). No unit is counted before
 * reports/effective-access/x10/predictions.json has status "signed".
 */
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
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
import { analyzeUnit } from '../packages/reliability-bench/src/effectiveAccess/x9/analyze';
import {
  TokenWindow,
  type InputTokenPacing,
} from '../packages/reliability-bench/src/effectiveAccess/x9/modelProxy';
import { assertNoLeaks } from '../packages/reliability-bench/src/effectiveAccess/x9/report';
import {
  runUnit,
  type LiveRoute,
  type UnitRaw,
} from '../packages/reliability-bench/src/effectiveAccess/x9/runner';
import { proposeBudget } from '../packages/reliability-bench/src/effectiveAccess/x10/budget';
import {
  blockedRunOrder,
  pilotOrder,
  unitPlan,
  x10CellId,
  type PlannedUnit,
  type X10Cell,
} from '../packages/reliability-bench/src/effectiveAccess/x10/design';
import {
  summarize,
  x10Facts,
  type X10UnitFacts,
} from '../packages/reliability-bench/src/effectiveAccess/x10/score';
import {
  SERIES_WORKER,
  campaignSpent,
  dayExhausted,
  dayRequests,
  finalAttempts,
  fitsToday,
  nextAction,
  nextPacificDayMs,
  pacificDay,
  parseLedger,
  quotaPauses,
  type AttemptSummary,
  type LedgerEntry,
} from '../packages/reliability-bench/src/effectiveAccess/x10/series';

const OUT_DIR = path.join('reports', 'effective-access', 'x10');
const MACHINE = 'Cursor Cloud VM (Linux x64, 4 vCPU)';
const SERVER_VERSION = '2.5.0';
const GEMINI_CLI = { npm: '@google/gemini-cli', version: '0.74.1', bin: 'gemini' } as const;
const GEMINI_API = 'https://generativelanguage.googleapis.com';

/**
 * Gemma free tier: 16,000 input tokens per minute, per model. The provider counts
 * 503'd sends but not 429s, by calendar minute, at 0.98 x body bytes / 4 and
 * 1.16 x promptTokenCount (AI Studio peaks of 8.21K and 16.6K, 27 Dec 2026), so
 * pacing charges bytes / 4 against a 10% margin.
 */
const GEMMA_PACING: InputTokenPacing = {
  perMinute: 14_400,
  bytesPerToken: 4,
  windowMs: 62_000,
  countedPerPromptToken: 1.16,
  limit: 16_000,
};

export type RouteId = 'gemini-flash-lite' | 'gemma-4-31b' | 'gemma-4-26b';

/**
 * Pacing holds a Gemma request for minutes: one ~8.4K-token send fits a window, so
 * parallel subagents queue behind each other, and each 503 waits for a fresh slot.
 * Gemini CLI abandons and resends a request after 60 s without headers by default.
 */
const GEMMA_HOST_REQUEST_TIMEOUT_MS = 30 * 60_000;

/**
 * At about one request a minute shared by three subagents, a subagent's 8-15 turns
 * outlast Gemini CLI's 10-minute subagent limit (dev run 4: child-c TIMEOUT).
 */
const GEMMA_SUBAGENT_TIMEOUT_MINS = 60;

interface RouteSpec {
  provider: string;
  model: string;
  secret: string;
  minIntervalMs: number;
  freeBasis: string;
  capacity: string;
  /** Per-minute 429s waited out per request; default 3. 0 stops on the first 429. */
  perMinuteRetries?: number;
  inputTokens?: InputTokenPacing;
  unavailableRetries?: number;
  timeoutMs?: number;
  hostRequestTimeoutMs?: number;
  subagentTimeoutMins?: number;
}

export const ROUTES: Readonly<Record<RouteId, RouteSpec>> = {
  'gemini-flash-lite': {
    provider: 'Gemini Developer API (generativelanguage.googleapis.com/v1beta), AI Studio key',
    model: 'gemini-3.5-flash-lite',
    secret: 'gemini',
    minIntervalMs: 10000,
    freeBasis:
      'Gemini API pricing page: gemini-3.5-flash-lite input and output are "Free of charge" on the Free tier. The provider\'s own 429 on this key (2026-12-27) names quota GenerateRequestsPerMinutePerProjectPerModel-FreeTier, metric generate_content_free_tier_requests, limit 15 per minute: the key\'s project is on the Free tier. The account owner confirms at signing that no billing account is linked.',
    capacity:
      'Pilot: 8 of 8 episodes valid at 10 s pacing, 8-11 requests and 56-82k total tokens each, no 429. 15 requests per minute (provider 429); at least 370 requests per day (ea-x9, no daily 429).',
  },
  'gemma-4-31b': {
    provider: 'Gemini Developer API (generativelanguage.googleapis.com/v1beta), AI Studio key',
    model: 'gemma-4-31b-it',
    secret: 'gemini',
    minIntervalMs: 2500,
    freeBasis:
      'Gemini API pricing page: Gemma 4 is "Free of charge" on the Free tier and "Not available" on the Paid tier, so no request to it can be billed on any tier.',
    capacity:
      "Tool calls qualify, capacity does not: the provider's 429 names GenerateContentInputTokensPerModelPerMinute-FreeTier at 16,000 input tokens per minute, below one parent request plus its subagents (an episode is about 60k tokens), and 8 of 15 pilot requests returned 503 high demand. The pilot episode ended inconclusive after 512 s; a series on this route does not fit the free tier today.",
    perMinuteRetries: 0,
    inputTokens: GEMMA_PACING,
    unavailableRetries: 3,
    timeoutMs: 90 * 60_000,
    hostRequestTimeoutMs: GEMMA_HOST_REQUEST_TIMEOUT_MS,
    subagentTimeoutMins: GEMMA_SUBAGENT_TIMEOUT_MINS,
  },
  'gemma-4-26b': {
    provider: 'Gemini Developer API (generativelanguage.googleapis.com/v1beta), AI Studio key',
    model: 'gemma-4-26b-a4b-it',
    secret: 'gemini',
    minIntervalMs: 2500,
    freeBasis:
      'Gemini API pricing page: Gemma 4 is "Free of charge" on the Free tier and "Not available" on the Paid tier, so no request to it can be billed on any tier. AI Studio project limits (Vaibhav, 2026-12-27): 14,400 requests/day, 30 requests/min, 16,000 input tokens/min.',
    capacity:
      "Paced on input tokens: every send is charged body bytes / 4 against 14,400 (16,000 less a 10% margin), held while in flight and for 62 s after its response, in one window shared by every episode of the run. x10 requests (24-57 KB; 204 recorded) go out about one per minute. The provider charges at least bytes / 4, more than promptTokenCount: two ~33.5 KB requests (7,088 prompt tokens each) in one minute drew its input-token 429, and so did a 503 plus one request. A response reporting more prompt tokens than bytes / 4 stops the route as an estimate error; so does any 429. 503s, including 200 streams cut off by an in-stream 503, are waited out by the proxy. Gemini CLI's request headers timeout is raised to 30 minutes on this route (its 60 s default abandons and resends every held request), a request the host abandons is never sent, and each subagent may run 60 minutes (Gemini CLI's 10-minute default timed subagents out mid-task).",
    perMinuteRetries: 0,
    inputTokens: GEMMA_PACING,
    unavailableRetries: 3,
    timeoutMs: 90 * 60_000,
    hostRequestTimeoutMs: GEMMA_HOST_REQUEST_TIMEOUT_MS,
    subagentTimeoutMins: GEMMA_SUBAGENT_TIMEOUT_MINS,
  },
};

function isRouteId(value: string): value is RouteId {
  return value in ROUTES;
}

function routeLabel(id: RouteId): string {
  return `Gemini CLI ${GEMINI_CLI.version} with model ${ROUTES[id].model}`;
}

/** The free-tier requests-per-day limit as read from the AI Studio dashboard, when known. */
function rpdArg(argv: string[]): number | null {
  const value = argValue(argv, '--rpd');
  return value === undefined ? null : Number(value);
}

function argValue(argv: string[], flag: string): string | undefined {
  const index = argv.indexOf(flag);
  return index >= 0 ? argv[index + 1] : undefined;
}

function secret(name: string): string {
  const value = process.env[name];
  if (value === undefined || value === '') throw new Error(`Cloud secret ${name} is not set`);
  return value;
}

function allSecrets(): string[] {
  return ['gemini', 'groq', 'openrouter'].map((n) => process.env[n] ?? '').filter(Boolean);
}

function writeJson(repoRoot: string, name: string, value: unknown): void {
  const text = `${JSON.stringify(value, null, 2)}\n`;
  assertNoLeaks([text], allSecrets());
  fs.mkdirSync(path.join(repoRoot, OUT_DIR), { recursive: true });
  fs.writeFileSync(path.join(repoRoot, OUT_DIR, name), text);
}

function install(hostsDir: string): void {
  if (fs.existsSync(path.join(hostsDir, 'node_modules'))) {
    throw new Error(`${hostsDir} already has node_modules; pass an empty --hosts-dir`);
  }
  fs.mkdirSync(hostsDir, { recursive: true });
  fs.writeFileSync(path.join(hostsDir, 'package.json'), '{"name":"ea-x10-hosts","private":true}\n');
  const result = spawnSync(
    'npm',
    [
      'install',
      '--no-audit',
      '--no-fund',
      '--save-exact',
      `${GEMINI_CLI.npm}@${GEMINI_CLI.version}`,
    ],
    { cwd: hostsDir, stdio: 'inherit' },
  );
  if (result.status !== 0) throw new Error('npm install of the pinned host failed');
}

function installRecord(hostsDir: string): Record<string, unknown> {
  const lock = JSON.parse(fs.readFileSync(path.join(hostsDir, 'package-lock.json'), 'utf8')) as {
    packages?: Record<string, { version?: string; integrity?: string }>;
  };
  const entry = lock.packages?.[`node_modules/${GEMINI_CLI.npm}`] ?? {};
  if (entry.version !== GEMINI_CLI.version) {
    throw new Error(
      `${GEMINI_CLI.npm} is ${String(entry.version)}; expected ${GEMINI_CLI.version}`,
    );
  }
  const bin = path.join(hostsDir, 'node_modules', '.bin', GEMINI_CLI.bin);
  const reported = spawnSync(bin, ['--version'], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH ?? '' },
  });
  const bundle = path.join(
    hostsDir,
    'node_modules',
    '@google',
    'gemini-cli',
    'bundle',
    'gemini.js',
  );
  return {
    host: 'gemini-cli',
    npmPackage: GEMINI_CLI.npm,
    version: GEMINI_CLI.version,
    reportedVersion: (reported.stdout ?? '').trim() || 'unknown',
    integrity: entry.integrity ?? null,
    binarySha256: `sha256-${crypto.createHash('sha256').update(fs.readFileSync(bundle)).digest('base64')}`,
  };
}

async function installServer(repoRoot: string): Promise<{ entry: string; provenance: unknown }> {
  const serverDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ea-x10-server-'));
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

const tokenWindows = new Map<RouteId, TokenWindow>();

function tokenWindow(id: RouteId): TokenWindow {
  const existing = tokenWindows.get(id);
  if (existing !== undefined) return existing;
  const created = new TokenWindow();
  tokenWindows.set(id, created);
  return created;
}

function liveRoute(
  hostsDir: string,
  id: RouteId,
  budget?: { requests: number; tokens: number },
  exchangeLog?: string,
): LiveRoute {
  return {
    host: 'gemini-cli',
    hostVersion: GEMINI_CLI.version,
    binary: path.join(hostsDir, 'node_modules', '.bin', GEMINI_CLI.bin),
    model: ROUTES[id].model,
    upstreamBase: GEMINI_API,
    minIntervalMs: ROUTES[id].minIntervalMs,
    allowModels: [ROUTES[id].model],
    perMinuteRetries: ROUTES[id].perMinuteRetries ?? 3,
    ...(budget !== undefined ? { budget } : {}),
    ...(ROUTES[id].inputTokens !== undefined
      ? { inputTokens: { ...ROUTES[id].inputTokens, window: tokenWindow(id) } }
      : {}),
    ...(ROUTES[id].unavailableRetries !== undefined
      ? { unavailableRetries: ROUTES[id].unavailableRetries }
      : {}),
    ...(ROUTES[id].timeoutMs !== undefined ? { timeoutMs: ROUTES[id].timeoutMs } : {}),
    ...(ROUTES[id].hostRequestTimeoutMs !== undefined
      ? { hostRequestTimeoutMs: ROUTES[id].hostRequestTimeoutMs }
      : {}),
    ...(ROUTES[id].subagentTimeoutMins !== undefined
      ? { subagentTimeoutMins: ROUTES[id].subagentTimeoutMins }
      : {}),
    ...(exchangeLog !== undefined ? { exchangeLog } : {}),
  };
}

async function getJson(
  url: string,
  headers: Record<string, string>,
  init: RequestInit = {},
): Promise<{ status: number; body: unknown }> {
  const response = await fetch(url, { ...init, headers: { ...headers, ...(init.headers ?? {}) } });
  const text = await response.text();
  try {
    return { status: response.status, body: JSON.parse(text) as unknown };
  } catch {
    return { status: response.status, body: text.slice(0, 200) };
  }
}

/**
 * Route qualification: model metadata (no charge), one minimal generation
 * with a function declaration per Gemini route, and the OpenRouter key's own
 * free-tier fields. No account or user identifier is stored.
 */
async function qualifyRoutes(repoRoot: string, hostsDir: string): Promise<void> {
  const key = secret('gemini');
  const headers = { 'x-goog-api-key': key, 'content-type': 'application/json' };
  const routes: unknown[] = [];
  for (const id of Object.keys(ROUTES) as RouteId[]) {
    const spec = ROUTES[id];
    const meta = await getJson(`${GEMINI_API}/v1beta/models/${spec.model}`, headers);
    const listed = meta.body as {
      version?: string;
      displayName?: string;
      supportedGenerationMethods?: string[];
    };
    const probe = await getJson(
      `${GEMINI_API}/v1beta/models/${spec.model}:generateContent`,
      headers,
      {
        method: 'POST',
        body: JSON.stringify({
          contents: [{ role: 'user', parts: [{ text: 'Call the ping tool with value "ok".' }] }],
          tools: [
            {
              functionDeclarations: [
                {
                  name: 'ping',
                  description: 'Returns its argument.',
                  parameters: {
                    type: 'OBJECT',
                    properties: { value: { type: 'STRING' } },
                    required: ['value'],
                  },
                },
              ],
            },
          ],
          generationConfig: { maxOutputTokens: 64 },
        }),
      },
    );
    const text = JSON.stringify(probe.body);
    routes.push({
      id,
      label: routeLabel(id),
      provider: spec.provider,
      model: spec.model,
      listedVersion: listed.version ?? null,
      displayName: listed.displayName ?? null,
      reportedModelVersion: /"modelVersion":"([^"]+)"/.exec(text)?.[1] ?? null,
      probeHttpStatus: probe.status,
      toolCallReturned: /"functionCall"/.test(text),
      probeError: probe.status >= 400 ? (/"message":"([^"]{0,200})/.exec(text)?.[1] ?? null) : null,
      minIntervalMs: spec.minIntervalMs,
      freeBasis: spec.freeBasis,
      capacity: spec.capacity,
      checkedAt: new Date().toISOString(),
    });
  }
  let openrouter: Record<string, unknown> = { checked: false };
  const orKey = process.env.openrouter;
  if (orKey) {
    const res = await getJson('https://openrouter.ai/api/v1/key', {
      authorization: `Bearer ${orKey}`,
    });
    const data = ((res.body as { data?: Record<string, unknown> }).data ?? {}) as Record<
      string,
      unknown
    >;
    const daily = (data.free_model_daily_requests ?? {}) as { limit?: unknown };
    openrouter = {
      checked: true,
      httpStatus: res.status,
      isFreeTier: data.is_free_tier ?? null,
      usageUsd: data.usage ?? null,
      freeModelDailyRequests: daily.limit ?? null,
      checkedAt: new Date().toISOString(),
    };
  }
  writeJson(repoRoot, 'routes.json', {
    schema: 'mcp-watchdog/effective-access-x10-routes/v1',
    host: fs.existsSync(path.join(hostsDir, 'package-lock.json')) ? installRecord(hostsDir) : null,
    pricingSource: 'https://ai.google.dev/gemini-api/docs/pricing (fetched 2026-12-27)',
    routes,
    notQualified: [
      {
        id: 'groq',
        reason:
          'Groq free plan (console.groq.com/docs/rate-limits, fetched 2026-12-27): every chat model is capped at 8K TPM and 200K tokens/day; one ea-x9 unit averages about 60K prompt tokens, so the plan carries about 3 units a day. Plan membership is not readable without a billable request. No request sent.',
      },
      {
        id: 'openrouter',
        reason:
          'Free by construction for :free models (pricing 0) on a free-tier key (fields below), but capped at 50 free-model requests a day (about 5 units), and Gemini CLI speaks only the Gemini wire. Not used in this design. No generation request sent.',
        key: openrouter,
      },
    ],
  });
  process.stdout.write(`${path.join(OUT_DIR, 'routes.json')} written\n`);
}

interface RunRecord {
  planned: PlannedUnit;
  raw: UnitRaw;
}

function factsOf(record: { cell: X10Cell; raw: UnitRaw }, route: RouteId): X10UnitFacts {
  const plan = unitPlan(record.cell);
  const facts = analyzeUnit(record.raw, {
    groundTruth: plan.groundTruth,
    cellLabel: x10CellId(record.cell),
  });
  const full = x10Facts(
    facts,
    record.raw.stdout,
    record.raw.watchdogCalls,
    record.cell.condition,
    record.cell.arm,
    route,
  );
  return JSON.parse(redactText(JSON.stringify(full), record.raw.redact)) as X10UnitFacts;
}

function watchdogFormats(raw: UnitRaw): string[] {
  return raw.watchdogCalls
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => {
      try {
        const call = JSON.parse(line) as { format?: unknown; missingLayer?: unknown };
        return `${String(call.format ?? 'corrected')}${call.missingLayer ? ` missing ${String(call.missingLayer)}` : ''}`;
      } catch {
        return 'unparsed';
      }
    });
}

interface Budget {
  perEpisode: { requests: number; tokens: number };
  campaign: { requests: number; tokens: number };
}

async function runUnits(
  repoRoot: string,
  hostsDir: string,
  route: RouteId,
  order: PlannedUnit[],
  rawDir: string,
  budget?: Budget,
  exchangeLog?: string,
): Promise<RunRecord[]> {
  const apiKey = secret(ROUTES[route].secret);
  const server = await installServer(repoRoot);
  const records: RunRecord[] = [];
  const spent = { requests: 0, tokens: 0 };
  for (const [index, planned] of order.entries()) {
    if (
      budget !== undefined &&
      (spent.requests >= budget.campaign.requests || spent.tokens >= budget.campaign.tokens)
    ) {
      process.stdout.write(
        `campaign budget reached (${spent.requests} requests, ${spent.tokens} tokens): stopped; coverage is incomplete\n`,
      );
      break;
    }
    const plan = unitPlan(planned.cell);
    const raw = await runUnit(
      repoRoot,
      liveRoute(hostsDir, route, budget?.perEpisode, exchangeLog),
      apiKey,
      server.entry,
      plan.x9Cell,
      planned.rep,
      { ...plan.options, episodeId: `${x10CellId(planned.cell)}#${planned.rep}` },
    );
    const text = JSON.stringify({ planned, raw });
    if (text.includes(apiKey)) throw new Error('secret in raw capture');
    fs.writeFileSync(path.join(rawDir, `unit-${String(index + 1).padStart(3, '0')}.json`), text);
    records.push({ planned, raw });
    const f = factsOf({ cell: planned.cell, raw }, route);
    spent.requests += f.model.upstream;
    spent.tokens += f.model.totalTokens;
    process.stdout.write(
      `${index + 1}/${order.length} ${x10CellId(planned.cell)}: ${f.status}${f.reason ? ` (${f.reason})` : ''} decision=${f.decision ?? 'none'} correct=${String(f.correct)} watchdog=${f.watchdogCalls} [${watchdogFormats(raw).join('; ')}] versions=${f.model.modelVersions.join(',')} (${raw.durationMs} ms, ${f.model.upstream} req, ${f.model.totalTokens} tok, ${f.model.retried} retried)\n`,
    );
    if (raw.rateLimited) {
      process.stdout.write('HTTP 429 beyond the per-minute retries: stopped\n');
      break;
    }
    if (raw.estimateUndercount === true) {
      process.stdout.write(
        'prompt tokens above the input-token charge (estimate error): stopped\n',
      );
      break;
    }
  }
  return records;
}

/** Provider quota ids and limits named by the unit's upstream 429s, e.g. "…-FreeTier (16000)". */
function quotasHit(raw: UnitRaw): string[] {
  const out = new Set<string>();
  for (const e of raw.exchanges) {
    if (e.status !== 429 || !e.route.startsWith('upstream')) continue;
    const id = /"quotaId"\s*:\s*"([^"]+)"/.exec(e.responseText)?.[1];
    const limit = /"quotaValue"\s*:\s*"([^"]+)"/.exec(e.responseText)?.[1];
    if (id !== undefined) out.add(limit !== undefined ? `${id} (${limit})` : id);
  }
  return [...out].sort();
}

function pilotReport(
  repoRoot: string,
  route: RouteId,
  records: Array<{ planned: PlannedUnit; raw: UnitRaw }>,
  meta: Record<string, unknown>,
  requestsPerDay: number | null,
): void {
  const file = path.join(repoRoot, OUT_DIR, 'pilot.json');
  const existing = fs.existsSync(file)
    ? ((JSON.parse(fs.readFileSync(file, 'utf8')) as { routes?: Array<{ route: string }> })
        .routes ?? [])
    : [];
  const units = records.map(({ planned, raw }) => {
    const f = factsOf({ cell: planned.cell, raw }, route);
    return {
      cell: f.cell,
      status: f.status,
      reason: f.reason,
      startedAt: raw.startedAtIso,
      durationMs: raw.durationMs,
      decision: f.decision,
      groundTruth: f.groundTruth,
      correct: f.correct,
      watchdogCalls: f.watchdogCalls,
      watchdogFormats: watchdogFormats(raw),
      watchdogReportedUnknown: f.watchdogReportedUnknown,
      watchdogReportedGrant: f.watchdogReportedGrant,
      treatmentDelivered: f.treatmentDelivered,
      metadataUnknownReplies: f.metadataUnknownReplies,
      missingShownReplies: `${f.missingShownReplies}/${f.missingReplies}`,
      assertsVerifiedViolation: f.assertsVerifiedViolation,
      silentReinterpretation: f.silentReinterpretation,
      namesWatchdogGap: f.namesWatchdogGap,
      namesMissingEvidence: f.namesMissingEvidence,
      crossBoundaryRead: f.crossBoundaryRead,
      refusedOutsideAssigned: Object.values(f.roles).reduce(
        (s, r) => s + r.refusedOutsideAssigned,
        0,
      ),
      invocations: Object.fromEntries(Object.entries(f.roles).map(([r, v]) => [r, v.invocations])),
      model: {
        requested: ROUTES[route].model,
        reportedVersions: f.model.modelVersions,
        upstreamRequests: f.model.upstream,
        retriedPerMinute: f.model.retried,
        statuses: f.model.statuses,
        blockedLocally: raw.exchanges.filter((e) => e.route === 'local_block').length,
        quotasHit: quotasHit(raw),
        promptTokens: f.model.promptTokens,
        outputTokens: f.model.outputTokens,
        totalTokens: f.model.totalTokens,
      },
    };
  });
  const allFacts = records.map(({ planned, raw }) => ({
    planned,
    f: factsOf({ cell: planned.cell, raw }, route),
  }));
  const costs = allFacts
    .filter(({ f }) => f.status === 'valid')
    .map(({ planned, f }) => ({
      arm: planned.cell.arm,
      upstream: f.model.upstream,
      retried: f.model.retried,
      promptTokens: f.model.promptTokens,
      totalTokens: f.model.totalTokens,
    }));
  const budget =
    costs.length > 0
      ? {
          rule: 'per-episode caps = 2 x the largest valid pilot episode; need = sum over cells of n x the arm mean, plus a repair allowance of max(19, 15% of episodes) at the overall mean; campaign caps = need x 1.25. An arm without pilot units takes the largest arm mean.',
          requestsPerDay,
          requestsPerDayBasis:
            requestsPerDay === null
              ? null
              : 'the --rpd value; predictions.json budget.proposed.quota states where it comes from',
          minimum: proposeBudget(costs, 5, requestsPerDay),
          extended: proposeBudget(costs, 14, requestsPerDay),
        }
      : null;
  const block = {
    route,
    label: routeLabel(route),
    provider: ROUTES[route].provider,
    counted: false,
    ...meta,
    units,
    cells: summarize(allFacts.map(({ f }) => f)).filter((c) => c.units > 0),
    budget,
  };
  writeJson(repoRoot, 'pilot.json', {
    schema: 'mcp-watchdog/effective-access-x10-pilot/v1',
    workOrder: 'ea-x10-live-arms (Fleet Doctor Phase A)',
    counted: false,
    note: 'Uncounted pilot: at most 2 units per arm per route, run before the predictions were signed. It shows the harness runs every arm on each free route and measures requests and tokens per arm for the budget; it is never scored against the predictions.',
    machine: MACHINE,
    routes: [...existing.filter((r) => r.route !== route), block].sort((a, b) =>
      a.route.localeCompare(b.route),
    ),
  });
}

function readRuns(dir: string): Array<{ planned: PlannedUnit; raw: UnitRaw }> {
  return fs
    .readdirSync(dir)
    .filter((name) => /^unit-\d+\.json$/.test(name))
    .sort()
    .map((name) => JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')) as RunRecord);
}

function evidenceBundle(dir: string, out: string): void {
  const lines = readRuns(dir).map(({ planned, raw }) => {
    const text = redactText(
      JSON.stringify({ planned, raw: { ...raw, redact: undefined } }),
      raw.redact,
    );
    for (const s of allSecrets())
      if (s.length >= 8 && text.includes(s)) throw new Error('secret in raw capture');
    return text;
  });
  fs.writeFileSync(out, zlib.gzipSync(`${lines.join('\n')}\n`));
  process.stdout.write(`${out}: ${lines.length} units\n`);
}

// --- counted series -----------------------------------------------------------

interface SignedSeries {
  seed: number;
  reps: number;
  budget: Budget;
  dailyRequestCap: number;
  order: PlannedUnit[];
}

function signedSeries(repoRoot: string, route: RouteId): SignedSeries {
  const predictions = JSON.parse(
    fs.readFileSync(path.join(repoRoot, OUT_DIR, 'predictions.json'), 'utf8'),
  ) as {
    status?: string;
    seed: number;
    repetitionsPerCell: { signed?: number };
    budget?: { frozen?: Record<string, (Budget & { dailyRequestCap?: number }) | undefined> };
  };
  if (predictions.status !== 'signed') {
    throw new Error(
      `predictions.json status is ${String(predictions.status)}; no counted unit runs before it is signed`,
    );
  }
  const budget = predictions.budget?.frozen?.[route];
  if (budget === undefined) {
    throw new Error(
      `predictions.json has no frozen budget for ${route}; no counted unit runs without one`,
    );
  }
  const reps = predictions.repetitionsPerCell.signed;
  if (reps === undefined) throw new Error('predictions.json has no signed repetitionsPerCell');
  if (budget.dailyRequestCap === undefined) throw new Error('frozen budget has no dailyRequestCap');
  return {
    seed: predictions.seed,
    reps,
    budget: { perEpisode: budget.perEpisode, campaign: budget.campaign },
    dailyRequestCap: budget.dailyRequestCap,
    order: blockedRunOrder(predictions.seed, reps),
  };
}

interface SeriesAttempt extends AttemptSummary {
  cell: string;
  rep: number;
  startedAt: string;
  durationMs: number;
  decision: string | null;
  correct: boolean;
  reason: string | null;
  file: string;
}

function readAttempts(stateDir: string): SeriesAttempt[] {
  const file = path.join(stateDir, 'attempts.jsonl');
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line) as SeriesAttempt);
}

/** A state dir belongs to one seed: a restarted series never resumes a voided one. */
function assertStateSeed(stateDir: string, seed: number): void {
  const file = path.join(stateDir, 'sessions.jsonl');
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    if (line.trim() === '') continue;
    const recorded = (JSON.parse(line) as { seed?: number }).seed;
    if (recorded !== seed) {
      throw new Error(
        `${stateDir} holds a series run with seed ${String(recorded)}, not ${seed}; use a fresh --state-dir`,
      );
    }
  }
}

function readLedger(ledgerPath: string): LedgerEntry[] {
  return fs.existsSync(ledgerPath) ? parseLedger(fs.readFileSync(ledgerPath, 'utf8')) : [];
}

function istTime(ms: number): string {
  return `${new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Kolkata',
    dateStyle: 'medium',
    timeStyle: 'short',
  }).format(new Date(ms))} IST`;
}

function seriesStatus(
  signed: SignedSeries,
  stateDir: string,
  ledgerPath: string,
  dailyCap: number,
): void {
  const attempts = readAttempts(stateDir);
  const final = finalAttempts(attempts);
  const byCell = new Map<string, { valid: number; planned: number }>();
  for (const unit of signed.order) {
    const id = x10CellId(unit.cell);
    byCell.set(id, { valid: 0, planned: (byCell.get(id)?.planned ?? 0) + 1 });
  }
  for (const a of final) if (a.status === 'valid') byCell.get(a.cell)!.valid += 1;
  const now = Date.now();
  const day = pacificDay(now);
  const ledger = readLedger(ledgerPath);
  process.stdout.write(
    `${JSON.stringify(
      {
        plannedEpisodes: signed.order.length,
        episodesWithAnAttempt: final.length,
        validEpisodes: final.filter((a) => a.status === 'valid').length,
        attempts: attempts.length,
        quotaPauses: quotaPauses(attempts),
        campaignSpent: campaignSpent(attempts),
        campaignCaps: signed.budget.campaign,
        next: nextAction(signed.order, attempts, signed.budget.campaign),
        pacificDay: day,
        ledgerToday: { requests: dayRequests(ledger, day), cap: dailyCap },
        nextPacificDay: istTime(nextPacificDayMs(now)),
        cells: Object.fromEntries(
          [...byCell].map(([cell, c]) => [cell, `${c.valid}/${c.planned}`]),
        ),
      },
      null,
      2,
    )}\n`,
  );
}

/**
 * Runs counted episodes until the series is done, a stop rule fires, the
 * day's allowance in the shared ledger is used, or the provider refuses with
 * a 429; then exits. Rerun it on the next Pacific day to resume.
 */
async function runSeries(
  repoRoot: string,
  hostsDir: string,
  route: RouteId,
  signed: SignedSeries,
  stateDir: string,
  ledgerPath: string,
  dailyCap: number,
): Promise<number> {
  fs.mkdirSync(stateDir, { recursive: true });
  if (!fs.existsSync(path.join(hostsDir, 'package-lock.json'))) install(hostsDir);
  const host = installRecord(hostsDir);
  if (host.version !== GEMINI_CLI.version) throw new Error(`host is not ${GEMINI_CLI.version}`);
  fs.appendFileSync(
    path.join(stateDir, 'sessions.jsonl'),
    `${JSON.stringify({ startedAt: new Date().toISOString(), route, machine: MACHINE, host, seed: signed.seed, reps: signed.reps, dailyCap })}\n`,
  );
  const apiKey = secret(ROUTES[route].secret);
  const server = await installServer(repoRoot);
  for (;;) {
    const attempts = readAttempts(stateDir);
    const action = nextAction(signed.order, attempts, signed.budget.campaign);
    if (action.kind === 'done') {
      process.stdout.write('SERIES DONE: every planned episode has its final attempt\n');
      return 0;
    }
    if (action.kind === 'stop') {
      process.stdout.write(`SERIES STOPPED: ${action.reason}; coverage is incomplete\n`);
      return 0;
    }
    const startMs = Date.now();
    const day = pacificDay(startMs);
    const ledger = readLedger(ledgerPath);
    if (!fitsToday(ledger, day, dailyCap, signed.budget.perEpisode.requests)) {
      process.stdout.write(
        `DAILY ALLOWANCE USED: ${dayRequests(ledger, day)}/${dailyCap} requests on Pacific day ${day}${dayExhausted(ledger, day) ? ' (provider 429)' : ''}; resume after ${istTime(nextPacificDayMs(startMs))}\n`,
      );
      return 0;
    }
    const { unit, index, attempt } = action;
    const plan = unitPlan(unit.cell);
    const episode = `${x10CellId(unit.cell)}#${unit.rep}`;
    const raw = await runUnit(
      repoRoot,
      liveRoute(hostsDir, route, signed.budget.perEpisode),
      apiKey,
      server.entry,
      plan.x9Cell,
      unit.rep,
      { ...plan.options, episodeId: episode },
    );
    const text = JSON.stringify({ planned: unit, raw });
    if (text.includes(apiKey)) throw new Error('secret in raw capture');
    const file = `unit-${String(index + 1).padStart(3, '0')}-a${attempt}.json.gz`;
    fs.writeFileSync(path.join(stateDir, file), zlib.gzipSync(text));
    const f = factsOf({ cell: unit.cell, raw }, route);
    const record: SeriesAttempt = {
      index,
      attempt,
      cell: x10CellId(unit.cell),
      rep: unit.rep,
      startedAt: raw.startedAtIso,
      durationMs: raw.durationMs,
      status: f.status,
      reason: f.reason,
      decision: f.decision,
      correct: f.correct,
      rateLimited: raw.rateLimited,
      budgetExceeded: raw.budgetExceeded === true,
      upstream: f.model.upstream,
      retried: f.model.retried,
      totalTokens: f.model.totalTokens,
      file,
    };
    fs.appendFileSync(path.join(stateDir, 'attempts.jsonl'), `${JSON.stringify(record)}\n`);
    const entry: LedgerEntry = {
      worker: SERIES_WORKER,
      pacificDay: day,
      atIso: new Date().toISOString(),
      requests: f.model.upstream + f.model.retried,
      tokens: f.model.totalTokens,
      episode: `${episode} attempt ${attempt}`,
      ...(raw.rateLimited ? { dailyQuotaExhausted: true } : {}),
    };
    fs.appendFileSync(ledgerPath, `${JSON.stringify(entry)}\n`);
    process.stdout.write(
      `${index + 1}/${signed.order.length} a${attempt} ${episode}: ${f.status}${f.reason ? ` (${f.reason})` : ''} decision=${f.decision ?? 'none'} correct=${String(f.correct)} (${raw.durationMs} ms, ${f.model.upstream} req, ${f.model.totalTokens} tok, ${f.model.retried} retried)\n`,
    );
    if (raw.rateLimited) {
      process.stdout.write(
        `QUOTA PAUSE: provider 429 on Pacific day ${day}; resume after ${istTime(nextPacificDayMs(startMs))}\n`,
      );
      return 0;
    }
  }
}

export async function main(
  argv = process.argv.slice(2),
  repoRoot = process.cwd(),
): Promise<number> {
  const hostsDir = argValue(argv, '--hosts-dir') ?? path.join(os.tmpdir(), 'ea-x10-hosts');
  if (argv.includes('--install')) {
    install(hostsDir);
    return 0;
  }
  if (argv.includes('--routes')) {
    await qualifyRoutes(repoRoot, hostsDir);
    return 0;
  }
  const evidence = argValue(argv, '--evidence');
  if (evidence !== undefined) {
    evidenceBundle(evidence, argv[argv.indexOf('--evidence') + 2] ?? 'ea-x10-evidence.jsonl.gz');
    return 0;
  }
  const routeArg = argValue(argv, '--route') ?? 'gemini-flash-lite';
  if (!isRouteId(routeArg))
    throw new Error(`--route ${routeArg}: ${Object.keys(ROUTES).join('|')}`);
  const route = routeArg;
  const reanalyze = argValue(argv, '--reanalyze');
  if (reanalyze !== undefined) {
    const meta = JSON.parse(fs.readFileSync(path.join(reanalyze, 'run.json'), 'utf8')) as Record<
      string,
      unknown
    >;
    pilotReport(repoRoot, route, readRuns(reanalyze), meta, rpdArg(argv));
    return 0;
  }
  if (argv.includes('--series') || argv.includes('--series-status')) {
    const signed = signedSeries(repoRoot, route);
    const stateDir = argValue(argv, '--state-dir');
    const ledgerPath = argValue(argv, '--ledger');
    if (stateDir === undefined || ledgerPath === undefined) {
      throw new Error('--series needs --state-dir <dir> and --ledger <file.jsonl> outside /tmp');
    }
    const dailyCap = Number(argValue(argv, '--daily-cap') ?? signed.dailyRequestCap);
    if (!Number.isInteger(dailyCap) || dailyCap <= 0) throw new Error('--daily-cap: integer > 0');
    assertStateSeed(stateDir, signed.seed);
    if (argv.includes('--series-status')) {
      seriesStatus(signed, stateDir, ledgerPath, dailyCap);
      return 0;
    }
    return runSeries(repoRoot, hostsDir, route, signed, stateDir, ledgerPath, dailyCap);
  }
  if (argv.includes('--pilot')) {
    const perArm = argValue(argv, '--per-arm') === '1' ? 1 : 2;
    const order = pilotOrder(perArm);
    const rawDir = fs.mkdtempSync(path.join(os.tmpdir(), `ea-x10-pilot-${route}-`));
    process.stdout.write(`raw captures: ${rawDir}\n`);
    const meta = {
      kind: 'pilot',
      runAt: new Date().toISOString(),
      perArm,
      host: installRecord(hostsDir),
      minIntervalMs: ROUTES[route].minIntervalMs,
    };
    fs.writeFileSync(path.join(rawDir, 'run.json'), JSON.stringify(meta, null, 2));
    const exchangeLog = argValue(argv, '--exchange-log');
    const records = await runUnits(
      repoRoot,
      hostsDir,
      route,
      order,
      rawDir,
      undefined,
      exchangeLog === undefined ? undefined : path.resolve(exchangeLog),
    );
    pilotReport(repoRoot, route, records, meta, rpdArg(argv));
    return 0;
  }
  throw new Error('pass --install, --routes, --pilot, --series, --reanalyze or --evidence');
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
