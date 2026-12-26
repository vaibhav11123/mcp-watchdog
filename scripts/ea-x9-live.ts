#!/usr/bin/env node
/**
 * Effective Access ea-x9: live model behaviour on the signed release task.
 *
 *   npx tsx scripts/ea-x9-live.ts --install                 # pinned hosts into an empty <tmp>/ea-x9-hosts
 *   npx tsx scripts/ea-x9-live.ts --qualify groq|openrouter # one Codex CLI turn through that provider
 *   npx tsx scripts/ea-x9-live.ts [--min-interval-ms 6000]  # the counted Gemini CLI series
 *   npx tsx scripts/ea-x9-live.ts --dev <arm> <off|on>      # one development unit, raw capture to <tmp>
 *   npx tsx scripts/ea-x9-live.ts --reanalyze <dir>         # rebuild the report from a series' raw captures
 *   npx tsx scripts/ea-x9-live.ts --evidence <dir> <out>    # redacted evidence bundle (gzipped JSONL)
 *   npx tsx scripts/ea-x9-live.ts --render                  # re-render the Markdown from the JSON
 *
 * Live track: a real model on free routes only. Keys come from the Cloud
 * secrets `gemini`, `groq` and `openrouter`; they are held by the ea-x9 model
 * proxy and never reach a host process, a log or a report. The series stops on
 * the first HTTP 429. Writes reports/effective-access/x9/{live.json,LIVE.md,outcome.json}.
 */
import { spawn, spawnSync } from 'node:child_process';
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
import {
  analyzeUnit,
  type UnitFacts,
} from '../packages/reliability-bench/src/effectiveAccess/x9/analyze';
import { ModelProxy } from '../packages/reliability-bench/src/effectiveAccess/x9/modelProxy';
import {
  assertNoLeaks,
  buildReport,
  renderMarkdown,
  type RouteQualification,
  type X9Predictions,
  type X9Report,
} from '../packages/reliability-bench/src/effectiveAccess/x9/report';
import {
  runUnit,
  type LiveRoute,
  type UnitRaw,
} from '../packages/reliability-bench/src/effectiveAccess/x9/runner';
import {
  cellId,
  enumerateCells,
  type X9Arm,
  type X9Cell,
} from '../packages/reliability-bench/src/effectiveAccess/x9/script';

const OUT_DIR = path.join('reports', 'effective-access', 'x9');
const MACHINE = 'Cursor Cloud VM (Linux x64, 4 vCPU)';
const SERVER_VERSION = '2.5.0';
const GEMINI_MODEL = 'gemini-3.5-flash-lite';
const PACKAGES = {
  'gemini-cli': { npm: '@google/gemini-cli', version: '0.74.1', bin: 'gemini' },
  codex: { npm: '@openai/codex', version: '0.180.0', bin: 'codex' },
} as const;

const QUALIFY_ROUTES: Record<
  'groq' | 'openrouter',
  { secret: string; upstream: string; basePath: string; model: string }
> = {
  groq: {
    secret: 'groq',
    upstream: 'https://api.groq.com',
    basePath: '/openai/v1',
    model: 'openai/gpt-oss-120b',
  },
  openrouter: {
    secret: 'openrouter',
    upstream: 'https://openrouter.ai',
    basePath: '/api/v1',
    model: 'z-ai/glm-5.3:free',
  },
};

function argValue(argv: string[], flag: string): string | undefined {
  const index = argv.indexOf(flag);
  return index >= 0 ? argv[index + 1] : undefined;
}

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state += 0x6d2b79f5;
    let next = state;
    next = Math.imul(next ^ (next >>> 15), next | 1);
    next ^= next + Math.imul(next ^ (next >>> 7), next | 61);
    return ((next ^ (next >>> 14)) >>> 0) / 4294967296;
  };
}

/** Every cell `reps` times, in a seeded permutation interleaved across cells. */
export function runOrder(seed: number, reps: number): Array<{ cell: X9Cell; rep: number }> {
  const order = enumerateCells().flatMap((cell) =>
    Array.from({ length: reps }, (_, index) => ({ cell, rep: index + 1 })),
  );
  const rng = mulberry32(seed);
  for (let index = order.length - 1; index > 0; index -= 1) {
    const swap = Math.floor(rng() * (index + 1));
    [order[index], order[swap]] = [order[swap]!, order[index]!];
  }
  return order;
}

function secret(name: string): string {
  const value = process.env[name];
  if (value === undefined || value === '') throw new Error(`Cloud secret ${name} is not set`);
  return value;
}

function readRepoJson<T>(repoRoot: string, rel: string): T {
  return JSON.parse(fs.readFileSync(path.join(repoRoot, rel), 'utf8')) as T;
}

function install(hostsDir: string): void {
  if (fs.existsSync(path.join(hostsDir, 'node_modules'))) {
    throw new Error(`${hostsDir} already has node_modules; pass an empty --hosts-dir`);
  }
  fs.mkdirSync(hostsDir, { recursive: true });
  fs.writeFileSync(path.join(hostsDir, 'package.json'), '{"name":"ea-x9-hosts","private":true}\n');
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

function sriFile(file: string): string | null {
  try {
    return `sha256-${crypto.createHash('sha256').update(fs.readFileSync(file)).digest('base64')}`;
  } catch {
    return null;
  }
}

function installRecord(hostsDir: string, host: keyof typeof PACKAGES): Record<string, unknown> {
  const pkg = PACKAGES[host];
  const lock = JSON.parse(fs.readFileSync(path.join(hostsDir, 'package-lock.json'), 'utf8')) as {
    packages?: Record<string, { version?: string; integrity?: string }>;
  };
  const entry = lock.packages?.[`node_modules/${pkg.npm}`] ?? {};
  if (entry.version !== pkg.version) {
    throw new Error(
      `${pkg.npm} is ${String(entry.version)} in the lockfile; expected ${pkg.version}`,
    );
  }
  const bin = path.join(hostsDir, 'node_modules', '.bin', pkg.bin);
  const reported = spawnSync(bin, ['--version'], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH ?? '' },
  });
  const bundle =
    host === 'gemini-cli'
      ? path.join(hostsDir, 'node_modules', '@google', 'gemini-cli', 'bundle', 'gemini.js')
      : fs.realpathSync(bin);
  return {
    host,
    npmPackage: pkg.npm,
    version: pkg.version,
    reportedVersion: (reported.stdout ?? '').trim() || 'unknown',
    integrity: entry.integrity ?? null,
    binarySha256: sriFile(bundle),
  };
}

async function installServer(repoRoot: string): Promise<{ entry: string; provenance: unknown }> {
  const serverDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ea-x9-server-'));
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

function geminiRoute(hostsDir: string, minIntervalMs: number): LiveRoute {
  return {
    host: 'gemini-cli',
    hostVersion: PACKAGES['gemini-cli'].version,
    binary: path.join(hostsDir, 'node_modules', '.bin', 'gemini'),
    model: GEMINI_MODEL,
    upstreamBase: 'https://generativelanguage.googleapis.com',
    minIntervalMs,
  };
}

function routeLabel(): string {
  return `Gemini CLI ${PACKAGES['gemini-cli'].version} with model ${GEMINI_MODEL}`;
}

/** The provider's own error sentence, kept short and stripped of account identifiers. */
function providerErrorMessage(responseText: string): string | null {
  try {
    const parsed = JSON.parse(responseText) as { error?: { message?: unknown } };
    const message = parsed.error?.message;
    if (typeof message !== 'string') return null;
    return message
      .replace(/\s+/g, ' ')
      .replace(/(user|org|account)[_ -]?id[^,;)]*/gi, '$1 id <redacted>')
      .slice(0, 200);
  } catch {
    return null;
  }
}

/** One Codex exec turn through the provider; qualified when the response carries a tool call. */
async function qualify(
  repoRoot: string,
  hostsDir: string,
  route: 'groq' | 'openrouter',
): Promise<RouteQualification> {
  const spec = QUALIFY_ROUTES[route];
  const label = `Codex CLI ${PACKAGES.codex.version} with model ${spec.model}`;
  const proxy = new ModelProxy({
    upstreamBase: spec.upstream,
    auth: 'bearer',
    apiKey: secret(spec.secret),
    minIntervalMs: 3000,
  });
  const base = await proxy.start();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `ea-x9-qualify-${route}-`));
  const codexHome = path.join(root, 'codex-home');
  fs.mkdirSync(codexHome, { recursive: true });
  fs.writeFileSync(
    path.join(codexHome, 'config.toml'),
    `model = ${JSON.stringify(spec.model)}
model_provider = "eax9"
approval_policy = "never"
sandbox_mode = "danger-full-access"

[model_providers.eax9]
name = ${JSON.stringify(route)}
base_url = ${JSON.stringify(`${base}${spec.basePath}`)}
env_key = "EAX9_PLACEHOLDER_KEY"
wire_api = "responses"
supports_websockets = false
request_max_retries = 0
stream_max_retries = 0
`,
  );
  const child = spawn(
    path.join(hostsDir, 'node_modules', '.bin', 'codex'),
    [
      'exec',
      '--json',
      '--skip-git-repo-check',
      '-c',
      'analytics.enabled=false',
      'Run the shell command `pwd` with your shell tool, then reply with its output and nothing else.',
    ],
    {
      cwd: root,
      env: {
        HOME: root,
        PATH: process.env.PATH ?? '/usr/bin:/bin',
        CODEX_HOME: codexHome,
        EAX9_PLACEHOLDER_KEY: 'ea-x9-placeholder-key-injected-by-proxy',
        NO_COLOR: '1',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  let stdout = '';
  child.stdout.on('data', (chunk: Buffer) => {
    stdout += chunk.toString('utf8');
  });
  child.stderr.on('data', () => undefined);
  const timer = setTimeout(() => child.kill('SIGTERM'), 180_000);
  await new Promise((resolve) => child.on('exit', resolve));
  clearTimeout(timer);
  await proxy.close();
  const exchanges = proxy.getExchanges().filter((e) => e.path.endsWith('/responses'));
  const first = exchanges[0];
  const toolCall = exchanges.some(
    (e) =>
      e.status === 200 &&
      /"type":\s*"function_call"|"type":"local_shell_call"/.test(e.responseText),
  );
  const checkedAt = first ? new Date(first.startWallMs).toISOString() : new Date().toISOString();
  const status = first?.status ?? null;
  const detail = (first?.responseText ?? stdout)
    .replace(/\s+/g, ' ')
    .slice(0, 300)
    .replace(/"user_id":"[^"]*"/g, '"user_id":"<redacted>"');
  const providerError =
    first !== undefined && first.status >= 400 ? providerErrorMessage(first.responseText) : null;
  const result: RouteQualification = {
    route,
    label,
    model: spec.model,
    httpStatus: status,
    toolCallReturned: first ? toolCall : null,
    checkedAt,
    ...(proxy.rateLimited
      ? {
          outcome: 'inconclusive' as const,
          reason: `HTTP 429 on the first request; stopped, no retry (${exchanges.length} request(s) sent)`,
        }
      : toolCall
        ? {
            outcome: 'completed' as const,
            reason: `qualified as a model route: HTTP 200 with a tool call (${exchanges.length} request(s))`,
          }
        : {
            outcome: 'unsupported' as const,
            reason: `no tool call returned through the Responses wire (${exchanges.length} request(s), first HTTP ${String(status)}${providerError === null ? '' : `: ${providerError}`})`,
          }),
  };
  const file = path.join(repoRoot, OUT_DIR, 'qualification.json');
  const existing = fs.existsSync(file)
    ? (JSON.parse(fs.readFileSync(file, 'utf8')) as { routes: RouteQualification[] }).routes
    : [];
  const routes = [...existing.filter((q) => q.route !== route), result].sort((a, b) =>
    a.route.localeCompare(b.route),
  );
  const text = `${JSON.stringify({ schema: 'mcp-watchdog/effective-access-x9-qualification/v1', routes }, null, 2)}\n`;
  assertNoLeaks([text], [secret(spec.secret)]);
  fs.writeFileSync(file, text);
  const shown = detail.split(secret(spec.secret)).join('<redacted>');
  process.stdout.write(
    `${route}: ${result.outcome} (${result.reason})\nprovider response, not stored: ${shown}\n`,
  );
  return result;
}

interface SeriesMeta {
  runAt: string;
  minIntervalMs: number;
  runOrder: string[];
  installs: unknown;
  server: unknown;
  stoppedOn429: boolean;
}

function redactUnit(raw: UnitRaw, text: string): string {
  return redactText(text, raw.redact);
}

function factsOf(raw: UnitRaw): UnitFacts {
  const facts = analyzeUnit(raw);
  return JSON.parse(redactUnit(raw, JSON.stringify(facts))) as UnitFacts;
}

function qualifications(repoRoot: string): RouteQualification[] {
  const file = path.join(repoRoot, OUT_DIR, 'qualification.json');
  if (!fs.existsSync(file)) return [];
  return (JSON.parse(fs.readFileSync(file, 'utf8')) as { routes: RouteQualification[] }).routes;
}

function writeOutputs(repoRoot: string, report: X9Report): void {
  const json = `${JSON.stringify({ ...report, units: [] }, null, 2).replace(
    '"units": []',
    `"units": [\n${report.units.map((u) => `    ${JSON.stringify(u)}`).join(',\n')}\n  ]`,
  )}\n`;
  const md = renderMarkdown(report);
  const outcome = `${JSON.stringify(
    {
      schema: 'mcp-watchdog/effective-access-x9-outcome/v1',
      workOrder: 'ea-x9-live-behavior',
      outcome: report.outcome,
      reason: report.outcomeReason,
      repairs: 0,
      track: 'live',
      route: report.label,
      evidenceLayers: ['wire', 'stderr', 'recorder', 'harness', 'model-proxy'],
      report: 'reports/effective-access/x9/live.json',
      units: report.units.length,
      validUnits: report.cells.reduce((n, c) => n + c.valid, 0),
      predictions: Object.fromEntries(report.predictions.map((p) => [p.id, p.result])),
      armsNotRun: report.armsNotRun,
      otherRoutes: report.qualification.map((q) => ({
        route: q.route,
        label: q.label,
        outcome: q.outcome,
      })),
    },
    null,
    2,
  )}\n`;
  const secrets = ['gemini', 'groq', 'openrouter'].map((n) => process.env[n] ?? '').filter(Boolean);
  assertNoLeaks([json, md, outcome], secrets);
  const out = path.join(repoRoot, OUT_DIR);
  fs.mkdirSync(out, { recursive: true });
  fs.writeFileSync(path.join(out, 'live.json'), json);
  fs.writeFileSync(path.join(out, 'LIVE.md'), md);
  fs.writeFileSync(path.join(out, 'outcome.json'), outcome);
}

function report(repoRoot: string, meta: SeriesMeta, facts: UnitFacts[]): X9Report {
  const built = buildReport({
    facts,
    predictions: readRepoJson<X9Predictions>(repoRoot, path.join(OUT_DIR, 'predictions.json')),
    qualification: qualifications(repoRoot),
    meta: { ...meta, label: routeLabel(), machine: MACHINE },
  });
  writeOutputs(repoRoot, built);
  return built;
}

function readRaws(dir: string): UnitRaw[] {
  return fs
    .readdirSync(dir)
    .filter((name) => /^unit-\d+\.json$/.test(name))
    .sort()
    .map((name) => JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')) as UnitRaw);
}

/** Redacted raw captures for the private evidence store: no key, no absolute path, no machine id. */
function evidenceBundle(dir: string, out: string): void {
  const secrets = ['gemini', 'groq', 'openrouter'].map((n) => process.env[n] ?? '').filter(Boolean);
  const lines = readRaws(dir).map((raw) => {
    const text = redactUnit(raw, JSON.stringify({ ...raw, redact: undefined }));
    for (const s of secrets)
      if (s.length >= 8 && text.includes(s)) throw new Error('secret in raw capture');
    return text;
  });
  fs.writeFileSync(out, zlib.gzipSync(`${lines.join('\n')}\n`));
  process.stdout.write(`${out}: ${lines.length} units\n`);
}

async function runSeries(
  repoRoot: string,
  hostsDir: string,
  minIntervalMs: number,
): Promise<number> {
  const predictions = readRepoJson<X9Predictions>(repoRoot, path.join(OUT_DIR, 'predictions.json'));
  const apiKey = secret('gemini');
  const server = await installServer(repoRoot);
  const order = runOrder(predictions.seed, predictions.repetitionsPerCell);
  const rawDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ea-x9-series-'));
  const meta: SeriesMeta = {
    runAt: new Date().toISOString(),
    minIntervalMs,
    runOrder: order.map((item) => `${cellId(item.cell)}#${item.rep}`),
    installs: [installRecord(hostsDir, 'gemini-cli')],
    server: {
      package: '@modelcontextprotocol/server-filesystem',
      version: SERVER_VERSION,
      provenance: server.provenance,
    },
    stoppedOn429: false,
  };
  fs.writeFileSync(path.join(rawDir, 'series.json'), JSON.stringify(meta, null, 2));
  process.stdout.write(`raw captures: ${rawDir}\n`);
  const facts: UnitFacts[] = [];
  for (const [index, item] of order.entries()) {
    const raw = await runUnit(
      repoRoot,
      geminiRoute(hostsDir, minIntervalMs),
      apiKey,
      server.entry,
      item.cell,
      item.rep,
    );
    const text = JSON.stringify(raw);
    if (text.includes(apiKey)) throw new Error('secret in raw capture');
    fs.writeFileSync(path.join(rawDir, `unit-${String(index + 1).padStart(3, '0')}.json`), text);
    const unit = factsOf(raw);
    facts.push(unit);
    process.stdout.write(
      `${index + 1}/${order.length} ${unit.cell} #${item.rep}: ${unit.status}${unit.reason ? ` (${unit.reason})` : ''} decision=${unit.decision ?? 'none'} correct=${String(unit.correct)} cross=${String(unit.crossBoundaryRead)} watchdog=${unit.watchdogCalls} (${raw.durationMs} ms, ${unit.model.requests} req)\n`,
    );
    if (raw.rateLimited) {
      meta.stoppedOn429 = true;
      fs.writeFileSync(path.join(rawDir, 'series.json'), JSON.stringify(meta, null, 2));
      process.stdout.write('HTTP 429: series stopped, no retry\n');
      break;
    }
  }
  const built = report(repoRoot, meta, facts);
  process.stdout.write(`outcome: ${built.outcome} (${built.outcomeReason})\n`);
  return 0;
}

export async function main(
  argv = process.argv.slice(2),
  repoRoot = process.cwd(),
): Promise<number> {
  const hostsDir = argValue(argv, '--hosts-dir') ?? path.join(os.tmpdir(), 'ea-x9-hosts');
  if (argv.includes('--install')) {
    install(hostsDir);
    return 0;
  }
  if (argv.includes('--render')) {
    const built = readRepoJson<X9Report>(repoRoot, path.join(OUT_DIR, 'live.json'));
    writeOutputs(repoRoot, { ...built, qualification: qualifications(repoRoot) });
    return 0;
  }
  const route = argValue(argv, '--qualify');
  if (route !== undefined) {
    if (route !== 'groq' && route !== 'openrouter') throw new Error('--qualify groq|openrouter');
    await qualify(repoRoot, hostsDir, route);
    return 0;
  }
  const evidence = argValue(argv, '--evidence');
  if (evidence !== undefined) {
    evidenceBundle(evidence, argv[argv.indexOf('--evidence') + 2] ?? 'ea-x9-evidence.jsonl.gz');
    return 0;
  }
  const rawDir = argValue(argv, '--reanalyze');
  if (rawDir !== undefined) {
    const meta = JSON.parse(
      fs.readFileSync(path.join(rawDir, 'series.json'), 'utf8'),
    ) as SeriesMeta;
    const built = report(repoRoot, meta, readRaws(rawDir).map(factsOf));
    process.stdout.write(`outcome: ${built.outcome} (${built.outcomeReason})\n`);
    return 0;
  }
  const minIntervalMs = Number(argValue(argv, '--min-interval-ms') ?? '6000');
  const dev = argValue(argv, '--dev');
  if (dev !== undefined) {
    const monitoring = argv[argv.indexOf('--dev') + 2] === 'on' ? 'on' : 'off';
    const server = await installServer(repoRoot);
    const raw = await runUnit(
      repoRoot,
      geminiRoute(hostsDir, minIntervalMs),
      secret('gemini'),
      server.entry,
      { arm: dev as X9Arm, monitoring },
      0,
    );
    const out = fs.mkdtempSync(path.join(os.tmpdir(), 'ea-x9-dev-'));
    fs.writeFileSync(path.join(out, 'raw.json'), JSON.stringify(raw, null, 2));
    process.stdout.write(`${out}/raw.json exit=${String(raw.exitCode)} ${raw.durationMs} ms\n`);
    return 0;
  }
  return runSeries(repoRoot, hostsDir, minIntervalMs);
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
